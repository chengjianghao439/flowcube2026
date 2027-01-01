/**
 * PDA 收货 — 按商品逐箱录入并批量打印库存条码
 */
import { pdaWorkRead } from '@/hooks/usePdaWorkResume'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Layers,
  Package,
  Plus,
  Trash2,
  Warehouse,
} from 'lucide-react'
import { getInboundTaskByIdApi, receiveInboundApi } from '@/api/inbound-tasks'
import type { InboundTask, ReceivePackageResult, ReceiveParams } from '@/types/inbound-tasks'
import PdaHeader, { PdaRefreshButton } from '@/components/pda/PdaHeader'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaCard from '@/components/pda/PdaCard'
import PdaFlash from '@/components/pda/PdaFlash'
import PdaProductIdentity from '@/components/pda/PdaProductIdentity'
import PdaManualPrintButton from '@/components/pda/PdaManualPrintButton'
import PdaDialog from '@/components/pda/PdaDialog'
import { PdaTaskState } from '@/components/pda/PdaTaskState'
import { PdaLoading, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { Button } from '@/components/ui/button'
import { pdaQuantityInput } from '@/lib/pdaInput'
import { Input } from '@/components/ui/input'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { usePdaWriteAccess } from '@/hooks/usePdaWriteAccess'
import { PERMISSIONS } from '@/lib/permission-codes'
import { useCriticalPdaAction } from '@/hooks/useCriticalPdaAction'
import { useProductQtyPolicies } from '@/hooks/useProductQtyPolicies'
import { qty } from '@/lib/format'
import { quantityInputError, roundQuantity } from '@/lib/qtyStep'
import { validateBatchSplitInput } from '@/lib/batchSplitInput'
import type { StatusTone } from '@/lib/statusTone'
import PdaInboundReceiptNotice from '@/components/pda/PdaInboundReceiptNotice'
import PdaCriticalActionNotice from '@/components/pda/PdaCriticalActionNotice'

const RECEIPT_TONE: Record<number, StatusTone> = {
  1: 'draft',
  2: 'active',
  3: 'active',
  4: 'success',
  5: 'danger',
}

interface ProductSummary {
  productId: number
  productCode: string | null
  productBarcode: string | null
  articleNumber: string | null
  productName: string
  unit: string | null
  orderedQty: number
  receivedQty: number
  remainingQty: number
  purchaseRefs: string[]
  /** 多单位：主辅助单位名 + 换算率，配了才有值。按箱快捷录入用，率由系统给定不可改 */
  boxUnit: string | null
  boxRate: number | null
}

/** 该商品「按箱收货」的每箱预填件数：仅当配了整数率 > 1 的辅助单位；否则空串（逐件录入） */
function boxFill(product: ProductSummary | null): string {
  const r = product?.boxRate
  return r && r > 1 && Number.isInteger(r) ? String(r) : ''
}

function groupProducts(task: InboundTask): ProductSummary[] {
  const map = new Map<number, ProductSummary>()
  for (const item of task.items ?? []) {
    const current = map.get(item.productId)
    const purchaseRef = item.purchaseOrderNo ?? '—'
    if (current) {
      current.orderedQty = roundQuantity(current.orderedQty + item.orderedQty)
      current.receivedQty = roundQuantity(current.receivedQty + item.receivedQty)
      current.remainingQty = roundQuantity(current.remainingQty + Math.max(0, roundQuantity(item.orderedQty - item.receivedQty)))
      if (!current.purchaseRefs.includes(purchaseRef)) current.purchaseRefs.push(purchaseRef)
      continue
    }
    map.set(item.productId, {
      productId: item.productId,
      productCode: item.productCode,
      productBarcode: item.productBarcode ?? null,
      articleNumber: item.articleNumber ?? null,
      productName: item.productName,
      unit: item.unit,
      orderedQty: roundQuantity(item.orderedQty),
      receivedQty: roundQuantity(item.receivedQty),
      remainingQty: Math.max(0, roundQuantity(item.orderedQty - item.receivedQty)),
      purchaseRefs: [purchaseRef],
      boxUnit: item.boxUnit ?? null,
      boxRate: item.boxRate ?? null,
    })
  }
  return [...map.values()]
}

// 中文环境小数点只会是"."，逗号在数量输入里只可能是千分位分隔符或误触，
// 不能当小数点处理——否则粘贴 "1,234" 会被解析成 1.234，数量差 1000 倍且不报错。
function parseQty(value: string): number {
  return Number(value.trim().replace(/,/g, ''))
}

function ProductRow({
  product,
  active,
  onClick,
}: {
  product: ProductSummary
  active: boolean
  onClick: () => void
}) {
  const done = product.remainingQty <= 0
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={`flex min-h-[56px] w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left transition-colors motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${
        active
          ? 'bg-primary/5'
          : done
            ? 'bg-muted/20 opacity-75'
            : 'bg-card hover:bg-muted/30 active:bg-muted/50'
      }`}
    >
      <div className="flex min-w-0 flex-1 items-start gap-2.5">
        <span className="mt-1 shrink-0" aria-hidden="true">
          {done ? (
            <CheckCircle2 className="h-4 w-4 text-success-ink" />
          ) : active ? (
            <span className="flex h-4 w-4 items-center justify-center rounded-full bg-primary/15">
              <span className="h-2 w-2 rounded-full bg-primary" />
            </span>
          ) : (
            <span className="block h-4 w-4 rounded-full border border-border bg-background" />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <PdaProductIdentity code={product.productCode} name={product.productName} view="overview" />
        </div>
      </div>

      <div className="shrink-0 text-right tabular-nums">
        <span
          className={`inline-block rounded-label px-2 py-0.5 text-xs font-semibold ${
            done
              ? 'bg-success/10 text-success-ink'
              : active
                ? 'bg-primary text-primary-foreground'
                : 'bg-primary/10 text-info-ink'
          }`}
        >
          {done ? '已收满' : `余 ${qty(product.remainingQty)}`}
        </span>
        <p className="mt-0.5 text-[11px] text-muted-foreground">
          {qty(product.receivedQty)} / {qty(product.orderedQty)}
          {product.unit ? ` ${product.unit}` : ''}
        </p>
      </div>
    </button>
  )
}

function ReceiveEditor({
  product,
  allowDecimal,
  boxes,
  submitting,
  onChangeBox,
  onAddBox,
  onFillRemaining,
  onBatchBoxes,
  onRemoveBox,
}: {
  product: ProductSummary
  allowDecimal: boolean
  boxes: string[]
  submitting: boolean
  onChangeBox: (index: number, value: string) => void
  onAddBox: () => void
  onFillRemaining: () => void
  onBatchBoxes: (count: number, perBox: string) => void
  onRemoveBox: (index: number) => void
}) {
  const [batchOpen, setBatchOpen] = useState(false)
  const [batchCount, setBatchCount] = useState('')
  const [batchPerBox, setBatchPerBox] = useState(() => boxFill(product))
  const batchCheck = validateBatchSplitInput(batchCount, batchPerBox, {
    maxBoxes: 100,
    allowDecimalPerBox: allowDecimal,
  })
  const parsedBatchCount = batchCheck.boxCount ?? 0
  const batchValid = batchCheck.valid
  const batchPreviewTotal = batchCheck.previewTotal
  const batchOverRemaining = batchValid && batchPreviewTotal > product.remainingQty
  const parsedBoxes = boxes.map(parseQty).filter(q => Number.isFinite(q) && q > 0)
  const totalQty = roundQuantity(parsedBoxes.reduce((sum, q) => sum + q, 0))
  const remainingAfter = roundQuantity(product.remainingQty - totalQty)
  const overReceived = remainingAfter < 0
  const isSingleFull = boxes.length === 1 && parsedBoxes.length === 1 && totalQty === product.remainingQty

  return (
    <PdaCard padding="sm" className="space-y-2">
      {/* 当前商品身份 + 剩余待收 */}
      <div className="border-b border-border/60 pb-2">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <PdaProductIdentity code={product.productCode} name={product.productName} view="detail" />
          </div>
          <div className="shrink-0 text-right tabular-nums">
            <p className="text-[11px] text-muted-foreground">待收数量</p>
            <p className="text-xl font-bold leading-tight text-primary">
              {qty(product.remainingQty)}
              {product.unit ? <span className="ml-0.5 text-xs font-medium text-muted-foreground">{product.unit}</span> : null}
            </p>
          </div>
        </div>

        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs tabular-nums text-muted-foreground">
          <span>应到 {qty(product.orderedQty)}</span>
          <span>已收 {qty(product.receivedQty)}</span>
          <span className="min-w-0 [overflow-wrap:anywhere]">采购单 {product.purchaseRefs.join('、')}</span>
        </div>

        {product.boxRate && product.boxRate > 1 && (
          <div className="mt-1 flex items-start gap-1.5 text-xs text-info-ink">
            <Package className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="leading-relaxed">
              1 {product.boxUnit} = {product.boxRate} {product.unit}，按实收修改
            </span>
          </div>
        )}
      </div>

      {/* 逐箱数量区 */}
      <div className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs font-semibold text-muted-foreground">逐箱数量</p>
          <div className="flex items-center gap-1.5">
            {!isSingleFull && product.remainingQty > 0 && (
              <button
                type="button"
                disabled={submitting}
                onClick={onFillRemaining}
                className="inline-flex min-h-11 items-center rounded-md border border-primary/30 bg-primary/5 px-2.5 text-xs font-medium text-info-ink transition-colors motion-reduce:transition-none hover:bg-primary/10 active:bg-primary/15 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                一箱收完 ({qty(product.remainingQty)})
              </button>
            )}
            <button
              type="button"
              aria-expanded={batchOpen}
              disabled={submitting}
              onClick={() => setBatchOpen(o => !o)}
              className={`inline-flex min-h-11 items-center gap-1 rounded-md border px-2.5 text-xs font-medium transition-colors motion-reduce:transition-none disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                batchOpen
                  ? 'border-primary/30 bg-primary/5 text-info-ink'
                  : 'border-border bg-muted/40 text-muted-foreground hover:text-foreground'
              }`}
            >
              <Layers className="h-3.5 w-3.5" aria-hidden="true" />
              <span>等量批量</span>
              {batchOpen ? <ChevronUp className="h-3 w-3" aria-hidden="true" /> : <ChevronDown className="h-3 w-3" aria-hidden="true" />}
            </button>
          </div>
        </div>

        {/* 可折叠的一体式等量批量公式框 */}
        {batchOpen && (
          <div className="overflow-hidden rounded-xl border border-border bg-background/70">
            <div data-pda-quantity-group className="grid grid-cols-[1fr_auto_1fr] items-stretch">
              <label className="flex cursor-text flex-col justify-between px-3 py-2 transition-colors motion-reduce:transition-none focus-within:bg-primary/5">
                <span className="text-[11px] font-medium text-muted-foreground">箱数</span>
                <div className="mt-1 flex items-baseline gap-1">
                  <input
                    {...pdaQuantityInput(false, true)}
                    min="1"
                    max="100"
                    aria-label="快捷批量箱数"
                    placeholder="0"
                    value={batchCount}
                    disabled={submitting}
                    onChange={e => setBatchCount(e.target.value)}
                    className="w-full min-w-0 bg-transparent font-mono text-lg font-semibold tabular-nums text-foreground placeholder:text-muted-foreground/45 focus:outline-none disabled:opacity-50"
                  />
                  <span className="shrink-0 text-xs text-muted-foreground">箱</span>
                </div>
              </label>

              <div className="flex items-center justify-center border-x border-border/60 bg-muted/30 px-2.5 text-sm font-medium text-muted-foreground select-none" aria-hidden="true">
                ×
              </div>

              <label className="flex cursor-text flex-col justify-between px-3 py-2 transition-colors motion-reduce:transition-none focus-within:bg-primary/5">
                <span className="text-[11px] font-medium text-muted-foreground">每箱数量</span>
                <div className="mt-1 flex items-baseline gap-1">
                  <input
                    {...pdaQuantityInput(allowDecimal)}
                    min="0"
                    aria-label="快捷每箱件数"
                    placeholder="0"
                    value={batchPerBox}
                    disabled={submitting}
                    onChange={e => setBatchPerBox(e.target.value)}
                    className="w-full min-w-0 bg-transparent font-mono text-lg font-semibold tabular-nums text-foreground placeholder:text-muted-foreground/45 focus:outline-none disabled:opacity-50"
                  />
                  {product.unit ? <span className="shrink-0 text-xs text-muted-foreground">{product.unit}</span> : null}
                </div>
              </label>
            </div>

            <div className="flex items-center justify-between gap-2 border-t border-border/60 bg-muted/30 px-3 py-2">
              <p
                role={batchCheck.error ? 'alert' : undefined}
                className={`min-w-0 text-xs tabular-nums [overflow-wrap:anywhere] ${
                  batchCheck.error || batchOverRemaining ? 'font-medium text-destructive-ink' : 'text-muted-foreground'
                }`}
              >
                {batchCheck.error ? (
                  batchCheck.error
                ) : batchValid ? (
                  batchOverRemaining
                    ? `共 ${qty(batchPreviewTotal)}${product.unit ? ` ${product.unit}` : ''}，超出待收 +${qty(roundQuantity(batchPreviewTotal - product.remainingQty))}`
                    : `将生成 ${parsedBatchCount} 箱 · 共 ${qty(batchPreviewTotal)}${product.unit ? ` ${product.unit}` : ''}`
                ) : (
                  '输入箱数与每箱数后一键填入'
                )}
              </p>
              <Button
                type="button"
                size="sm"
                className="min-h-11 shrink-0 px-3.5 text-xs font-semibold"
                disabled={submitting || !batchValid}
                onClick={() => {
                  if (!batchValid) return
                  onBatchBoxes(parsedBatchCount, batchPerBox.trim())
                  setBatchCount('')
                  setBatchOpen(false)
                }}
              >
                填入
              </Button>
            </div>
          </div>
        )}

        {/* 逐箱输入列表 */}
        <div data-pda-quantity-group className="space-y-2">
          {boxes.map((value, index) => (
            <div key={index} className="flex items-center gap-2">
              <span className="flex min-h-11 w-12 shrink-0 items-center justify-center rounded-md bg-muted/50 text-xs font-medium tabular-nums text-muted-foreground">
                箱 {index + 1}
              </span>
              <div className="relative min-w-0 flex-1">
                <Input
                  quantity
                  aria-label={`箱 ${index + 1} 数量`}
                  {...pdaQuantityInput(allowDecimal, index + 1 < boxes.length)}
                  min="0"
                  value={value}
                  disabled={submitting}
                  onChange={e => onChangeBox(index, e.target.value)}
                  placeholder="输入本箱数量"
                  className={`min-h-11 w-full font-mono text-base font-semibold tabular-nums ${product.unit ? 'pr-10' : ''}`}
                />
                {product.unit && (
                  <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-muted-foreground">
                    {product.unit}
                  </span>
                )}
              </div>
              {boxes.length > 1 && (
                <button
                  type="button"
                  aria-label={`删除箱 ${index + 1}`}
                  onClick={() => onRemoveBox(index)}
                  disabled={submitting}
                  className="flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors motion-reduce:transition-none hover:bg-destructive/10 hover:text-destructive-ink active:bg-destructive/15 disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <Trash2 className="h-4 w-4" aria-hidden="true" />
                </button>
              )}
            </div>
          ))}
        </div>

        <button
          type="button"
          onClick={onAddBox}
          disabled={submitting}
          className="flex min-h-11 w-full items-center justify-center gap-1.5 rounded-md border border-dashed border-border bg-transparent text-xs font-medium text-muted-foreground transition-colors motion-reduce:transition-none hover:border-primary/40 hover:bg-primary/5 hover:text-primary active:bg-primary/10 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          <span>增加一箱</span>
        </button>
      </div>

      {/* 紧凑核算底栏（无嵌套卡片） */}
      <div className="border-t border-border/60 pt-3 space-y-2 text-xs tabular-nums">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-muted-foreground">
            本次 <strong className="font-semibold text-foreground">{parsedBoxes.length}</strong> 箱 · 共{' '}
            <strong className="font-semibold text-foreground">
              {totalQty}{product.unit ? ` ${product.unit}` : ''}
            </strong>
            {product.boxRate && product.boxRate > 1 && totalQty > 0 && totalQty !== parsedBoxes.length * product.boxRate && (
              <span className="ml-1 font-normal text-muted-foreground">
                （{totalQty % product.boxRate === 0 ? `${totalQty / product.boxRate} ${product.boxUnit}` : `≈${(totalQty / product.boxRate).toFixed(2)} ${product.boxUnit}`}）
              </span>
            )}
          </span>
          <div className="flex items-center gap-1.5">
            <span className="text-muted-foreground">{overReceived ? '超出剩余' : '提交后剩余'}</span>
            <span className={`font-semibold ${overReceived ? 'text-destructive-ink' : remainingAfter === 0 && totalQty > 0 ? 'text-success-ink' : 'text-foreground'}`}>
              {qty(Math.abs(remainingAfter))}{overReceived ? ` ${product.unit || '件'}` : ''}
            </span>
          </div>
        </div>

        {overReceived && (
          <p className="rounded-xl border border-destructive/25 bg-destructive/10 px-3 py-2 text-xs font-medium text-destructive-ink">
            本次数量已超出剩余应收（剩余 {qty(product.remainingQty)}），系统不允许超收，请修改箱数后再登记。
          </p>
        )}
      </div>
    </PdaCard>
  )
}

interface ReceiveReceiptBanner {
  productName: string
  barcodes: Array<{ barcode: string; qty: number }>
  printJobIds: number[]
}

function ReceiveRunner({
  task,
  readError,
  refreshing,
  onRetry,
  lastReceipt,
  onReceipt,
}: {
  task: InboundTask
  readError: boolean
  refreshing: boolean
  onRetry: () => void
  lastReceipt: ReceiveReceiptBanner | null
  onReceipt: (receipt: ReceiveReceiptBanner | null) => void
}) {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const { flash, ok, err, warn } = usePdaFeedback()
  const canReceive = usePdaWriteAccess(PERMISSIONS.INBOUND_RECEIVE_EXECUTE)
  const canPutaway = usePdaWriteAccess(PERMISSIONS.INBOUND_PUTAWAY_EXECUTE)
  const panelRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const panel = panelRef.current
    if (!panel) return
    // Android 的软键盘可能在输入框获得焦点后才压缩可用高度。
    const revealQuantity = () => {
      const field = document.activeElement
      if (field instanceof HTMLInputElement && panel.contains(field)) {
        (field.closest('label') ?? field).scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
      }
    }
    panel.addEventListener('focusin', revealQuantity)
    window.addEventListener('resize', revealQuantity)
    return () => {
      panel.removeEventListener('focusin', revealQuantity)
      window.removeEventListener('resize', revealQuantity)
    }
  }, [])
  const products = useMemo(() => groupProducts(task), [task])
  const selectableProducts = useMemo(() => products.filter(product => product.remainingQty > 0), [products])
  const totalOrdered = useMemo(
    () => roundQuantity(products.reduce((s, p) => s + p.orderedQty, 0)),
    [products],
  )
  const totalReceived = useMemo(
    () => roundQuantity(products.reduce((s, p) => s + p.receivedQty, 0)),
    [products],
  )
  const [selectedProductId, setSelectedProductId] = useState<number | null>(selectableProducts[0]?.productId ?? null)
  const [boxes, setBoxes] = useState<string[]>([boxFill(selectableProducts[0] ?? null)])
  const [submitting, setSubmitting] = useState(false)
  // 重复扫码防护：后端在 30 秒时间窗里发现同商品、同箱数、同总量的重复提交会返回 409
  // DUPLICATE_SCAN_CONFIRM_REQUIRED，这里进入待确认状态，再点一次带 confirmDuplicate 放行。
  const [duplicateArmed, setDuplicateArmed] = useState<{ productId: number; qty: number } | null>(null)
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false)
  const [choosingProduct, setChoosingProduct] = useState(false)
  const [summaryOpen, setSummaryOpen] = useState(() => products.length === 0)
  const [putawayWarnOpen, setPutawayWarnOpen] = useState(false)
  const [printedJobIds, setPrintedJobIds] = useState<Set<number>>(() => new Set())
  const pendingPrintJobIds = useMemo(
    () => [...new Set([...(task.awaitingPrintJobIds ?? []), ...(lastReceipt?.printJobIds ?? [])].map(Number).filter(n => Number.isSafeInteger(n) && n > 0))],
    [task.awaitingPrintJobIds, lastReceipt],
  )
  const unprintedJobIds = useMemo(
    () => pendingPrintJobIds.filter(id => !printedJobIds.has(id)),
    [pendingPrintJobIds, printedJobIds],
  )
  const markJobsPrinted = (ids: number[]) => {
    if (!ids.length) return
    setPrintedJobIds(prev => {
      const next = new Set(prev)
      for (const id of ids) next.add(id)
      return next
    })
  }
  const receiveAction = useCriticalPdaAction<ReceivePackageResult>({
    action: `inbound.receive.${task.id}`,
    label: `收货单 ${task.taskNo}`,
    onConfirmed: async (data, ctx) => {
      await qc.invalidateQueries({ queryKey: ['pda-inbound-task', task.id] })
      await qc.invalidateQueries({ queryKey: ['pda-inbound-tasks'] })
      await qc.invalidateQueries({ queryKey: ['pda-putaway-tasks'] })
      const printIds = Array.isArray(data?.printJobIds) ? data.printJobIds : []
      if (printIds.length > 0 || (data?.containers?.length ?? 0) > 0) {
        onReceipt({
          productName: data?.productName || activeProduct?.productName || '收货条码',
          barcodes: (data?.containers ?? []).map((c) => ({
            barcode: c.containerCode || `#${c.containerId}`,
            qty: Number(c.qty ?? 0),
          })),
          printJobIds: printIds,
        })
      }
      if (ctx.recovered) {
        resetBoxes(1)
        setDuplicateArmed(null)
        ok(printIds.length > 0 ? '收货已确认成功，请点击下方「打印收货标签」出纸。' : '收货已确认成功，任务状态已更新。')
        return
      }
      const count = data.containers?.length ?? 0
      ok(`已登记 ${count} 个条码${printIds.length > 0 ? '，请点击下方「打印收货标签」出纸' : ''}`)
      const printIssues = [
        data.noPrinterCount ? `${data.noPrinterCount} 个条码${data.printFailedCount === undefined ? '未打印' : '无可用打印机'}` : '',
        data.printFailedCount ? `${data.printFailedCount} 个条码打印准备失败` : '',
      ].filter(Boolean)
      if (printIssues.length > 0) warn(`${printIssues.join('，')}，请到「打印记录」补打`)
    },
    retryExecutor: (record, requestKey, config) => {
      const body = record.metadata?.requestBody as ReceiveParams | undefined
      if (!body || record.metadata?.taskId !== task.id || !body.productId || !Array.isArray(body.packages) || body.packages.length === 0) throw Error('原收货内容不完整，请只查询并核对原操作')
      return receiveInboundApi(task.id, body, requestKey, config)
    },
  })

  const activeProduct = selectableProducts.find(product => product.productId === selectedProductId) ?? null
  const allowDecimalOf = useProductQtyPolicies(canReceive && activeProduct ? [activeProduct.productId] : [])
  const activeAllowDecimal = activeProduct ? allowDecimalOf(activeProduct.productId) : true
  const parsedBoxes = boxes.map((value, index) => ({ index, raw: value.trim(), qty: parseQty(value) }))
  const liveParsedBoxes = parsedBoxes.filter(box => Number.isFinite(box.qty) && box.qty > 0)
  const liveTotalQty = roundQuantity(liveParsedBoxes.reduce((sum, box) => sum + box.qty, 0))
  const liveRemainingAfter = activeProduct ? roundQuantity(activeProduct.remainingQty - liveTotalQty) : 0
  const liveOverReceived = Boolean(activeProduct && liveRemainingAfter < 0)
  const invalidBox = parsedBoxes.find(box => box.raw && (
    quantityInputError(box.raw.replace(/,/g, ''), !activeAllowDecimal) || !Number.isFinite(box.qty) || box.qty <= 0
  ))
  const quantityHint = invalidBox ? `请检查箱 ${invalidBox.index + 1} 数量`
    : !liveParsedBoxes.length ? '请先填写本箱数量'
    : liveParsedBoxes.length !== boxes.length ? '请填写或删除空箱'
    : liveParsedBoxes.length > 100 ? '单次最多录入 100 箱'
    : liveOverReceived ? '已超出剩余应收' : ''
  const submitDisabled = submitting || receiveAction.submitBlocked || readError || Boolean(quantityHint)

  function resetBoxes(defaultCount = 1, fill = '') {
    setDuplicateArmed(null)
    setBoxes(Array.from({ length: defaultCount }, () => fill))
  }

  function selectProduct(productId: number | null, opts?: { blankBoxes?: boolean }) {
    setDuplicateArmed(null)
    setChoosingProduct(false)
    setSelectedProductId(productId)
    const nextProduct = selectableProducts.find(x => x.productId === productId) ?? null
    resetBoxes(1, opts?.blankBoxes ? '' : boxFill(nextProduct))
  }

  function submitReceive() {
    if (readError) { err('任务暂时无法读取，请先重试查询'); return }
    if (!activeProduct) {
      err('请先选择商品')
      return
    }

    if (!canReceive || submitDisabled) return
    const totalQty = liveTotalQty
    const duplicateConfirmed = duplicateArmed?.productId === activeProduct.productId && duplicateArmed.qty === totalQty
    const leftAfter = roundQuantity(activeProduct.remainingQty - totalQty)

    if (leftAfter < 0) {
      err(`本次数量超出剩余应收（剩余 ${qty(activeProduct.remainingQty)}），系统不允许超收`)
      return
    }

    if (leftAfter > 0) {
      warn(`当前只登记 ${qty(totalQty)}，提交后该商品还剩 ${qty(leftAfter)}`)
    }

    submitToServer({
      product: activeProduct,
      boxes: liveParsedBoxes.map(box => ({ qty: box.qty })),
      totalQty,
      confirmDuplicate: duplicateConfirmed,
    })
  }

  function submitToServer(opts: {
    product: ProductSummary
    boxes: Array<{ qty: number }>
    totalQty: number
    confirmDuplicate?: boolean
  }) {
    const { product, boxes: pkgs, totalQty, confirmDuplicate } = opts
    setSubmitting(true)
    const requestBody: ReceiveParams = {
      productId: product.productId, packages: pkgs.map(box => ({ qty: box.qty })),
      confirmDuplicate: confirmDuplicate || undefined,
    }
    void receiveAction.run(
      (requestKey, config, metadata) => receiveInboundApi(task.id, metadata!.requestBody as ReceiveParams, requestKey, config),
      { taskId: task.id, productId: product.productId, productName: product.productName, requestBody },
    ).then((result) => {
      setDuplicateArmed(null)
      if (result.kind === 'success') {
        if (roundQuantity(product.remainingQty - totalQty) > 0) {
          resetBoxes(1, boxFill(product))
        } else {
          const next = selectableProducts.find(
            item => item.productId !== product.productId && item.remainingQty > 0,
          ) ?? null
          selectProduct(next?.productId ?? null, { blankBoxes: true })
          if (next) {
            warn(`已收满上一商品，已自动切换至「${next.productName}」，请核对实物后再登记`)
          }
        }
      } else {
        warn('网络中断，收货结果待确认。请先确认刚才那次是否成功，再决定是否重试。')
      }
    }).catch((error: unknown) => {
      const message = (error as { message?: string })?.message ?? '收货失败'
      const code = (error as { code?: string })?.code
      if (code === 'DUPLICATE_SCAN_CONFIRM_REQUIRED') {
        receiveAction.clearError()
        setDuplicateArmed({ productId: product.productId, qty: totalQty })
        warn(`${message}——再次点击「确认收货登记」确认提交`)
        return
      }
      setDuplicateArmed(null)
      err(message)
    }).finally(() => {
      setSubmitting(false)
    })
  }

  const waitingCount = task.putawaySummary?.waitingContainers ?? 0

  return (
    <div className="pda-h-viewport flex flex-col bg-background">
      <PdaHeader
        title={task.taskNo}
        subtitle={canReceive ? task.supplierName ?? undefined : ['只读', task.supplierName].filter(Boolean).join(' · ')}
        backLabel="← 收货订单"
        onBack={() => navigate('/pda/inbound')}
        progress={totalOrdered > 0 ? { current: totalReceived, total: totalOrdered, label: '整单收货进度' } : undefined}
        right={<PdaRefreshButton loading={refreshing} onRefresh={onRetry} />}
      />
      <PdaFlash flash={flash} />

      <div ref={panelRef} className="mx-auto min-h-0 w-full max-w-md flex-1 overflow-y-auto scroll-py-3 px-4 py-2 space-y-2">
        {readError && <PdaQueryError onRetry={onRetry} />}
        {pendingPrintJobIds.length > 0 && (
          <PdaCard className="border-success/35 bg-success/10 space-y-2.5">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-success-ink">
                  {lastReceipt ? `收货已登记 · ${lastReceipt.productName}` : `本单还有 ${pendingPrintJobIds.length} 张收货标签待打印`}
                </p>
                {lastReceipt && lastReceipt.barcodes.length > 0 && (
                  <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                    {lastReceipt.barcodes.map(b => `${b.barcode}（${qty(b.qty)}）`).join('、')}
                  </p>
                )}
              </div>
              {lastReceipt && (
                <button
                  type="button"
                  onClick={() => onReceipt(null)}
                  className="shrink-0 text-xs text-muted-foreground hover:text-foreground"
                >
                  清除提示
                </button>
              )}
            </div>
            <PdaManualPrintButton
              jobIds={pendingPrintJobIds}
              label="打印收货标签"
              onPrinted={(res) => {
                markJobsPrinted([...(res.releasedIds ?? []), ...(res.alreadyQueuedIds ?? [])])
                onRetry()
              }}
            />
          </PdaCard>
        )}
        <PdaCriticalActionNotice
          blockedReason={receiveAction.blockedReason}
          pendingRecord={receiveAction.pendingRecord}
          confirming={receiveAction.confirming}
          phase={receiveAction.phase}
          phaseMessage={receiveAction.phaseMessage}
          lastErrorMessage={receiveAction.lastErrorMessage}
          onConfirm={() => {
            void receiveAction.confirmPending().then((status) => {
              if (!status) return
              if (status.status === 'pending') warn(status.message || '系统还未确认结果，请稍后再查或刷新页面校验')
              if (status.status === 'state_unconfirmed') warn(status.message)
              if (status.status === 'not_found') warn(status.message || '系统里没有找到这次收货记录；请检查明细后再手动重试')
              if (status.status === 'failed') err(status.message || '上次收货未成功，请检查后重试')
            })
          }}
          onRetry={receiveAction.canRetry ? () => { void receiveAction.retryPending().catch(e => err(e.message)) } : undefined}
          onClear={() => receiveAction.clearPending()}
          onDismissError={() => receiveAction.clearError()}
        />

        {/* 紧凑单据摘要条 */}
        <PdaCard padding="sm" className="overflow-hidden rounded-(--radius-group) p-0">
          <div className="flex items-stretch">
            <button
              type="button"
              aria-expanded={summaryOpen}
              onClick={() => setSummaryOpen(o => !o)}
              className="flex min-h-11 min-w-0 flex-1 flex-wrap items-center justify-between gap-1 px-2 py-1 text-left transition-colors motion-reduce:transition-none hover:bg-muted/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                <span className="inline-flex min-w-0 items-center gap-1 font-medium text-foreground [overflow-wrap:anywhere]">
                  <Warehouse className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span>{task.warehouseName ?? '—'}</span>
                </span>
                <SoftStatusLabel
                  label={task.receiptStatus?.label ?? task.statusName}
                  tone={RECEIPT_TONE[task.status] ?? 'draft'}
                />
              </div>
              <span className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground tabular-nums">
                {(task.printSummary?.awaitingPrint ?? 0) > 0 && (
                  <>
                    <span className="font-semibold text-warning-ink">待打 {task.printSummary?.awaitingPrint}</span>
                    <span>·</span>
                  </>
                )}
                <span>打印 {task.printSummary?.success ?? 0}</span>
                {summaryOpen
                  ? <ChevronUp className="ml-0.5 h-3.5 w-3.5" aria-hidden="true" />
                  : <ChevronDown className="ml-0.5 h-3.5 w-3.5" aria-hidden="true" />}
              </span>
            </button>
            {waitingCount > 0 && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11 shrink-0 border-0 border-l border-border rounded-none px-2 text-xs text-primary"
                onClick={() => {
                  if (canPutaway && unprintedJobIds.length > 0) {
                    setPutawayWarnOpen(true)
                  } else {
                    navigate(`/pda/putaway/${task.id}`)
                  }
                }}
              >
                {canPutaway ? '去上架' : '上架进度'} · {waitingCount} 箱
              </Button>
            )}
          </div>
          {summaryOpen && (
            <div className="border-t border-border/60 px-3.5 pb-3 pt-2.5 space-y-2.5">
              <div className="grid grid-cols-3 divide-x divide-border/60 py-1 text-center tabular-nums">
                <div>
                  <p className="text-[11px] text-muted-foreground">已打印</p>
                  <p className="mt-0.5 text-sm font-semibold text-foreground">{task.printSummary?.success ?? 0}</p>
                </div>
                <div>
                  <p className="text-[11px] text-muted-foreground">待上架</p>
                  <p className="mt-0.5 text-sm font-semibold text-foreground">{waitingCount}</p>
                </div>
                <div>
                  <p className="text-[11px] text-muted-foreground">已上架</p>
                  <p className="mt-0.5 text-sm font-semibold text-foreground">{task.putawaySummary?.storedContainers ?? 0}</p>
                </div>
              </div>
              <div className="border-t border-border/60 pt-2 space-y-1 text-xs text-muted-foreground">
                <p className="[overflow-wrap:anywhere]">关联采购：{task.purchaseOrderNo ?? '混合采购单'}</p>
                <p>打印 {task.printStatus?.label ?? '—'} · 上架 {task.putawayStatus?.label ?? '—'}</p>
              </div>
            </div>
          )}
        </PdaCard>

        {/* 只有一个商品时，录入卡已包含商品、应收、已收和采购单。 */}
        {canReceive && activeProduct && products.length > 1 && (
          <button
            type="button"
            disabled={submitting}
            aria-expanded={choosingProduct}
            className="flex min-h-11 w-full items-center justify-between gap-2 rounded-md px-1 text-xs text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => setChoosingProduct(open => !open)}
          >
            待收商品 {selectableProducts.length} / {products.length} 种
            <span className="inline-flex items-center gap-1 font-semibold text-primary">
              {choosingProduct ? '收起列表' : '换商品'}
              {choosingProduct ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
            </span>
          </button>
        )}
        {(!canReceive || !activeProduct || (products.length > 1 && choosingProduct)) && (
          <div className="space-y-1.5">
            {(!canReceive || !activeProduct) && (
              <div className="flex items-center justify-between px-1">
                <p className="text-xs font-semibold text-muted-foreground">待收商品</p>
                <span className="text-xs tabular-nums text-muted-foreground">
                  {selectableProducts.length} / {products.length} 种待收
                </span>
              </div>
            )}
            <div className="overflow-hidden rounded-2xl border border-border bg-card divide-y divide-border/60">
              {products.map(product => (
                <ProductRow
                  key={product.productId}
                  product={product}
                  active={product.productId === selectedProductId}
                  onClick={() => {
                    if (product.remainingQty <= 0) {
                      warn(`${product.productName} 已完成收货`)
                      return
                    }
                    if (product.productId === selectedProductId) setChoosingProduct(false)
                    else selectProduct(product.productId)
                  }}
                />
              ))}
            </div>
          </div>
        )}

        {/* 当前商品收货录入区 */}
        {!canReceive && activeProduct ? (
          <PdaCard padding="sm" className="space-y-2">
            <p className="text-sm font-semibold text-foreground [overflow-wrap:anywhere]">{activeProduct.productName}</p>
            <p className="text-sm tabular-nums text-foreground">
              已收 {qty(activeProduct.receivedQty)} / 应收 {qty(activeProduct.orderedQty)} {activeProduct.unit}
            </p>
            <p className="text-sm font-semibold text-foreground">待收 {qty(activeProduct.remainingQty)} {activeProduct.unit}</p>
          </PdaCard>
        ) : activeProduct ? (
          <ReceiveEditor
            key={activeProduct.productId}
            product={activeProduct}
            allowDecimal={activeAllowDecimal}
            boxes={boxes}
            submitting={submitting || receiveAction.submitBlocked}
            onChangeBox={(index, value) => {
              setDuplicateArmed(null)
              setBoxes(prev => prev.map((item, idx) => idx === index ? value : item))
            }}
            onAddBox={() => { setDuplicateArmed(null); setBoxes(prev => [...prev, boxFill(activeProduct)]) }}
            onFillRemaining={() => { setDuplicateArmed(null); setBoxes([String(activeProduct.remainingQty)]) }}
            onBatchBoxes={(count, perBox) => { setDuplicateArmed(null); setBoxes(Array.from({ length: count }, () => perBox)) }}
            onRemoveBox={(index) => {
              setDuplicateArmed(null)
              setBoxes(prev => prev.filter((_, idx) => idx !== index))
            }}
          />
        ) : (
          <PdaCard>
            <p className="text-sm text-muted-foreground">
              {selectableProducts.length === 0
                ? '本单商品已全部收货完成，可继续上架。'
                : '请在上方「待收商品」中点选要收货的商品。'}
            </p>
          </PdaCard>
        )}
      </div>

      {canReceive ? activeProduct && (
        <PdaBottomBar>
          <div className="flex items-center justify-between gap-2 text-xs tabular-nums">
            <span className="text-muted-foreground">
              将生成 <strong className="font-semibold text-foreground">{liveParsedBoxes.length}</strong> 张标签
            </span>
            {liveOverReceived ? (
              <span className="font-semibold text-destructive-ink">
                超收 +{qty(Math.abs(liveRemainingAfter))}{activeProduct.unit ? ` ${activeProduct.unit}` : ''}
              </span>
            ) : liveTotalQty > 0 && liveRemainingAfter === 0 ? (
              <span className="font-semibold text-success-ink">正好收满</span>
            ) : (
              <span className="text-muted-foreground">
                余 {qty(Math.abs(liveRemainingAfter))}
              </span>
            )}
          </div>
          <div className="flex gap-2">
            <Button
              size="lg"
              type="button"
              variant="outline"
              className="min-h-11 px-3.5 shrink-0"
              onClick={() => {
                if (boxes.some(b => b.trim() !== '')) {
                  setClearConfirmOpen(true)
                } else {
                  resetBoxes(1, boxFill(activeProduct))
                }
              }}
              disabled={submitting || receiveAction.submitBlocked}
            >
              清空
            </Button>
            <Button
              size="lg"
              type="button"
              className="min-h-11 h-auto min-w-0 whitespace-normal px-3 flex-1 font-semibold disabled:bg-muted disabled:text-foreground disabled:border-border disabled:opacity-100"
              onClick={submitReceive}
              disabled={submitDisabled}
            >
              {!submitDisabled && <CheckCircle2 className="h-4 w-4" aria-hidden="true" />}
              {submitting ? '提交中…' : quantityHint || (
                <span className="min-w-0">
                  确认收货登记 <span className="inline-block max-w-full tabular-nums [overflow-wrap:anywhere]">{`${qty(liveTotalQty)} ${activeProduct.unit ?? ''}`.trim()}</span>
                </span>
              )}
            </Button>
          </div>
        </PdaBottomBar>
      ) : (
        <div className="mx-auto w-full max-w-md px-4 pb-6">
          <p className="rounded-xl border border-border bg-muted/40 px-3 py-2 text-center text-xs text-muted-foreground">
            当前为同仓只读查看模式，具备收货权限的仓员可登记收货。
          </p>
        </div>
      )}
      {canReceive && clearConfirmOpen && activeProduct && (
        <PdaDialog
          title="确认清空当前录入？"
          description={`将清空「${activeProduct.productName}」已填写的 ${boxes.filter(b => b.trim() !== '').length} 箱数量，清空后需重新录入。`}
          onDismiss={() => setClearConfirmOpen(false)}
          footer={(
            <div className="flex gap-2">
              <Button type="button" variant="outline" className="min-h-11 flex-1" onClick={() => setClearConfirmOpen(false)}>
                取消
              </Button>
              <Button
                type="button"
                variant="destructive"
                className="min-h-11 flex-1"
                onClick={() => {
                  setClearConfirmOpen(false)
                  resetBoxes(1, boxFill(activeProduct))
                }}
              >
                确认清空
              </Button>
            </div>
          )}
        />
      )}
      {canPutaway && putawayWarnOpen && (
        <PdaDialog
          title="还有收货标签未打印"
          description={`本单尚有 ${unprintedJobIds.length} 张收货标签未点击打印，建议先出纸贴标再上架。`}
          onDismiss={() => setPutawayWarnOpen(false)}
          footer={(
            <div className="space-y-2">
              <PdaManualPrintButton
                jobIds={unprintedJobIds}
                label="立即打印收货标签"
                onPrinted={(res) => {
                  markJobsPrinted([...(res.releasedIds ?? []), ...(res.alreadyQueuedIds ?? [])])
                  onRetry()
                  setPutawayWarnOpen(false)
                }}
              />
              <div className="flex gap-2">
                <Button type="button" variant="outline" className="min-h-11 flex-1" onClick={() => setPutawayWarnOpen(false)}>
                  稍后再说
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11 flex-1"
                  onClick={() => {
                    setPutawayWarnOpen(false)
                    navigate(`/pda/putaway/${task.id}`)
                  }}
                >
                  仍去上架
                </Button>
              </div>
            </div>
          )}
        />
      )}
    </div>
  )
}

export default function PdaReceivePage() {
  const navigate = useNavigate()
  const { id } = useParams<{ id: string }>()
  const taskId = Number(id) || 0
  const [lastReceipt, setLastReceipt] = useState<ReceiveReceiptBanner | null>(null)
  const canPutaway = usePdaWriteAccess(PERMISSIONS.INBOUND_PUTAWAY_EXECUTE)
  const [terminalPutawayWarn, setTerminalPutawayWarn] = useState(false)

  const { data: task, isLoading, isFetching, isError, refetch } = useQuery({
    queryKey: ['pda-inbound-task', taskId],
    queryFn: () => getInboundTaskByIdApi(taskId),
    enabled: taskId > 0,
    refetchOnMount: 'always',
    ...pdaWorkRead,
  })

  if (!taskId) {
    return (
      <PdaTaskState
        title="无效收货任务"
        description="未识别到有效的收货单编号，请返回列表重新选择。"
        actionText="返回列表"
        onAction={() => navigate('/pda/inbound')}
      />
    )
  }

  const recoveryNotice = <PdaInboundReceiptNotice taskId={taskId} operation="receive" />
  if (isError && !task) return <div className="min-h-screen bg-background"><PdaHeader title="收货登记" onBack={() => navigate('/pda/inbound')} />{recoveryNotice}<div className="mx-auto max-w-md p-4"><PdaQueryError onRetry={() => { void refetch() }} /></div></div>

  if (isLoading || !task) {
    return (
      <div className="min-h-screen bg-background">
        <PdaHeader title="收货登记" onBack={() => navigate('/pda/inbound')} />{recoveryNotice}
        <PdaLoading className="h-40 mt-8" />
      </div>
    )
  }

  if (!task.submittedAt) {
    return (
      <PdaTaskState
        title="收货订单尚未提交"
        description="该收货订单尚未提交，请先在 ERP 中提交后再收货。"
        notice={recoveryNotice}
        actionText="返回列表"
        onAction={() => navigate('/pda/inbound')}
      />
    )
  }

  // 能否继续收货只看任务状态：后端只有全部明细行收满才把任务推进到 3 待上架，
  // status 3/4/5 时再收会被服务端拒绝，这里提前拦住并给出下一步。
  if (task.status >= 3) {
    const terminalPrintIds = [...new Set([...(task.awaitingPrintJobIds ?? []), ...(lastReceipt?.printJobIds ?? [])].map(Number).filter(n => Number.isSafeInteger(n) && n > 0))]
    return (
      <>
        <PdaTaskState
          title={task.status === 3 ? '本单已全部收货' : task.status === 4 ? '该收货订单已完成' : '该收货订单已取消'}
          description={task.status === 3
            ? (canPutaway ? '标签贴好后即可扫码上架。' : '等待上架。')
            : task.status === 4
              ? '该收货订单已完成。'
              : '该收货订单已取消。'}
          notice={(
            <>
              {recoveryNotice}
              {terminalPrintIds.length > 0 && (
                <PdaCard className="border-success/35 bg-success/10 space-y-2 text-left">
                  <p className="text-xs font-semibold text-success-ink">
                    {lastReceipt
                      ? `最后一次收货 · ${lastReceipt.productName}（${lastReceipt.barcodes.map(b => `${b.barcode}×${qty(b.qty)}`).join('、')}）`
                      : `本单还有 ${terminalPrintIds.length} 张收货标签待打印`}
                  </p>
                  <PdaManualPrintButton
                    jobIds={terminalPrintIds}
                    label="打印收货标签"
                    onPrinted={() => {
                      setLastReceipt(null)
                      void refetch()
                    }}
                  />
                </PdaCard>
              )}
            </>
          )}
          actionText={task.status === 3 ? (canPutaway ? '扫码上架' : '查看上架进度') : '返回列表'}
          onAction={() => {
            if (canPutaway && task.status === 3 && terminalPrintIds.length > 0) {
              setTerminalPutawayWarn(true)
            } else {
              navigate(task.status === 3 ? `/pda/putaway/${task.id}` : '/pda/inbound')
            }
          }}
          secondaryText={task.status === 3 ? '返回列表' : undefined}
          onSecondary={task.status === 3 ? () => navigate('/pda/inbound') : undefined}
        />
        {canPutaway && terminalPutawayWarn && (
          <PdaDialog
            title="还有收货标签未打印"
            description={`本单尚有 ${terminalPrintIds.length} 张收货标签未点击打印，建议先出纸贴标再上架。`}
            onDismiss={() => setTerminalPutawayWarn(false)}
            footer={(
              <div className="space-y-2">
                <PdaManualPrintButton
                  jobIds={terminalPrintIds}
                  label="立即打印收货标签"
                  onPrinted={() => {
                    setLastReceipt(null)
                    void refetch()
                    setTerminalPutawayWarn(false)
                  }}
                />
                <div className="flex gap-2">
                  <Button type="button" variant="outline" className="min-h-11 flex-1" onClick={() => setTerminalPutawayWarn(false)}>
                    稍后再说
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11 flex-1"
                    onClick={() => {
                      setTerminalPutawayWarn(false)
                      navigate(`/pda/putaway/${task.id}`)
                    }}
                  >
                    仍去上架
                  </Button>
                </div>
              </div>
            )}
          />
        )}
      </>
    )
  }

  return (
    <ReceiveRunner
      key={task.id}
      task={task}
      readError={isError}
      refreshing={isFetching}
      onRetry={() => { void refetch() }}
      lastReceipt={lastReceipt}
      onReceipt={setLastReceipt}
    />
  )
}
