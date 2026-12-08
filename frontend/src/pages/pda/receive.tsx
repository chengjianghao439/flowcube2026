import PdaProductIdentity from '@/components/pda/PdaProductIdentity'
/**
 * PDA 收货 — 支持按产品逐箱录入并批量打印库存条码
 */
import { useMemo, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { getInboundTaskByIdApi, receiveInboundApi } from '@/api/inbound-tasks'
import type { InboundTask, ReceivePackageResult, ReceiveParams } from '@/types/inbound-tasks'
import PdaHeader from '@/components/pda/PdaHeader'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaCard from '@/components/pda/PdaCard'
import PdaFlash from '@/components/pda/PdaFlash'
import { PdaTaskState } from '@/components/pda/PdaTaskState'
import { PdaLoading, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { useCriticalPdaAction } from '@/hooks/useCriticalPdaAction'
import { useProductQtyPolicies } from '@/hooks/useProductQtyPolicies'
import { qty } from '@/lib/format'
import { qtyStep, quantityInputError, roundQuantity } from '@/lib/qtyStep'

import PdaInboundReceiptNotice from '@/components/pda/PdaInboundReceiptNotice'
import PdaCriticalActionNotice from '@/components/pda/PdaCriticalActionNotice'

interface ProductSummary {
  productId: number
  productCode: string | null
  productName: string
  unit: string | null
  orderedQty: number
  receivedQty: number
  remainingQty: number
  purchaseRefs: string[]
  /** 多单位（文档03 Phase4b）：主辅助单位名 + 率，配了才有值。按箱快捷录入用，率由系统给定不可改 */
  boxUnit: string | null
  boxRate: number | null
  batchManaged: boolean
  shelfLifeDays: number | null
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
      productName: item.productName,
      unit: item.unit,
      orderedQty: roundQuantity(item.orderedQty),
      receivedQty: roundQuantity(item.receivedQty),
      remainingQty: Math.max(0, roundQuantity(item.orderedQty - item.receivedQty)),
      purchaseRefs: [purchaseRef],
      boxUnit: item.boxUnit ?? null,
      boxRate: item.boxRate ?? null,
      batchManaged: !!item.batchManaged,
      shelfLifeDays: item.shelfLifeDays ?? null,
    })
  }
  return [...map.values()]
}

// 中文环境小数点只会是"."，逗号在数量输入里只可能是千分位分隔符或误触，
// 不能当小数点处理——否则粘贴 "1,234" 会被解析成 1.234，数量差 1000 倍且不报错。
function parseQty(value: string): number {
  return Number(value.trim().replace(/,/g, ''))
}

function ProductCard({
  product,
  active,
  onClick,
}: {
  product: ProductSummary
  active: boolean
  onClick: () => void
}) {
  return (
    <PdaCard active={active} onClick={onClick} className="w-full text-left">
      <div className="space-y-2">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <PdaProductIdentity code={product.productCode} name={product.productName} view="overview" />
          </div>
          <span className={`shrink-0 rounded-md px-2 py-0.5 text-xs font-semibold tabular-nums ${product.remainingQty > 0 ? 'bg-primary/10 text-primary' : 'bg-success/10 text-success-ink'}`}>
            剩余 {product.remainingQty}
          </span>
        </div>
        <div className="flex items-center justify-between text-xs tabular-nums text-muted-foreground">
          <span>应到 {product.orderedQty}</span>
          <span>已收 {product.receivedQty}</span>
        </div>
      </div>
    </PdaCard>
  )
}

function ReceiveEditor({
  product,
  allowDecimal,
  boxes,
  submitting,
  onChangeBox,
  onAddBox,
  onBatchBoxes,
  onRemoveBox,
}: {
  product: ProductSummary
  allowDecimal: boolean
  boxes: string[]
  submitting: boolean
  onChangeBox: (index: number, value: string) => void
  onAddBox: () => void
  onBatchBoxes: (count: number, perBox: string) => void
  onRemoveBox: (index: number) => void
}) {
  const [batchCount, setBatchCount] = useState('')
  const [batchPerBox, setBatchPerBox] = useState(() => boxFill(product))
  const parsedBoxes = boxes.map(parseQty).filter(q => Number.isFinite(q) && q > 0)
  const totalQty = roundQuantity(parsedBoxes.reduce((sum, q) => sum + q, 0))
  const remainingAfter = roundQuantity(product.remainingQty - totalQty)
  const overReceived = remainingAfter < 0

  return (
    <PdaCard active className="space-y-4">
      <div>
        <PdaProductIdentity code={product.productCode} name={product.productName} view="detail" />
        <div className="mt-2 flex flex-wrap gap-3 text-xs tabular-nums text-muted-foreground">
          <span>应到 {product.orderedQty}</span>
          <span>已收 {product.receivedQty}</span>
          <span className="font-semibold text-primary">剩余 {product.remainingQty}</span>
        </div>
        <p className="mt-2 text-xs text-muted-foreground">来源采购单：{product.purchaseRefs.join('、')}</p>
        {product.boxRate && product.boxRate > 1 && (
          <div className="mt-2 rounded-md bg-primary/5 px-2.5 py-1.5 text-xs text-primary">
            按{product.boxUnit}收货：1 {product.boxUnit} = {product.boxRate} {product.unit}；每箱已预填 {product.boxRate}，实收不足可改本箱件数（箱规由系统设定，现场不可改）
          </div>
        )}
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <p className="text-sm font-medium text-foreground">逐箱数量</p>
          <Button className="min-h-11 px-3" type="button" size="lg" variant="outline" onClick={onAddBox} disabled={submitting}>+ 增加一箱</Button>
        </div>

        <div className="flex items-center gap-1.5 rounded-lg border border-border/70 bg-muted/20 p-2">
          <Input
            type="number"
            inputMode="numeric"
            min="1"
            max="200"
            data-scanner-manual="true"
            aria-label="快捷批量箱数"
            placeholder="箱数"
            value={batchCount}
            disabled={submitting}
            onChange={e => setBatchCount(e.target.value)}
            className="min-h-10 w-16 px-2 text-center font-mono tabular-nums"
          />
          <span className="text-xs text-muted-foreground">箱 ×</span>
          <Input
            type="number"
            inputMode={allowDecimal ? 'decimal' : 'numeric'}
            min="0"
            step={qtyStep(allowDecimal)}
            data-scanner-manual="true"
            aria-label="快捷每箱件数"
            placeholder="每箱数"
            value={batchPerBox}
            disabled={submitting}
            onChange={e => setBatchPerBox(e.target.value)}
            className="min-h-10 min-w-0 flex-1 px-2 text-right font-mono tabular-nums"
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-10 shrink-0 px-2.5"
            disabled={submitting}
            onClick={() => {
              const count = Math.floor(Number(batchCount))
              const perBoxQty = parseQty(batchPerBox)
              if (!Number.isInteger(count) || count < 1 || count > 200 || !Number.isFinite(perBoxQty) || perBoxQty <= 0) return
              onBatchBoxes(count, batchPerBox.trim())
              setBatchCount('')
            }}
          >
            批量填入
          </Button>
        </div>

        <div className="space-y-2">
          {boxes.map((value, index) => (
            <div key={index} className="flex items-center gap-2">
              <div className="w-12 shrink-0 text-xs tabular-nums text-muted-foreground">箱 {index + 1}</div>
              <Input quantity aria-label={`箱 ${index + 1} 数量`} data-scanner-manual="true"
                type="number"
                inputMode={allowDecimal ? 'decimal' : 'numeric'}
                min="0"
                step={qtyStep(allowDecimal)}
                value={value}
                disabled={submitting}
                onChange={e => onChangeBox(index, e.target.value)}
                placeholder="输入本箱数量"
                className="min-h-11 min-w-0 flex-1 font-mono tabular-nums"
              />
              <Button className="min-h-11 shrink-0 px-3"
                type="button"
                variant="ghost"
                size="lg"
                onClick={() => onRemoveBox(index)}
                disabled={submitting || boxes.length === 1}
              >
                删除
              </Button>
            </div>
          ))}
        </div>
      </div>

      <div className="rounded-xl border border-border bg-muted/20 px-3 py-3 text-sm tabular-nums">
        <div className="flex items-center justify-between">
          <span className="text-muted-foreground">本次打印箱数</span>
          <span className="font-semibold text-foreground">{parsedBoxes.length}</span>
        </div>
        <div className="mt-1 flex items-center justify-between">
          <span className="text-muted-foreground">本次收货数量</span>
          <span className="font-semibold text-foreground">
            {totalQty}{product.unit ? ` ${product.unit}` : ''}
            {product.boxRate && product.boxRate > 1 && totalQty > 0 && (
              <span className="ml-1 text-xs font-normal text-muted-foreground">
                （{totalQty % product.boxRate === 0 ? `${totalQty / product.boxRate} ${product.boxUnit}` : `≈${(totalQty / product.boxRate).toFixed(2)} ${product.boxUnit}`}）
              </span>
            )}
          </span>
        </div>
        <div className="mt-1 flex items-center justify-between">
          <span className="text-muted-foreground">{overReceived ? '超出剩余' : '提交后剩余'}</span>
          <span className={`font-semibold ${overReceived ? 'text-destructive-ink' : 'text-foreground'}`}>
            {qty(Math.abs(remainingAfter))}{overReceived ? ` ${product.unit || '件'}` : ''}
          </span>
        </div>
        {overReceived && (
          <p className="mt-2 rounded-lg bg-destructive/10 px-2.5 py-1.5 text-xs font-medium text-destructive-ink">
            本次数量已超出剩余应收（剩余 {qty(product.remainingQty)}），系统不允许超收，请修改箱数后再登记。
          </p>
        )}
      </div>
    </PdaCard>
  )
}

function ReceiveRunner({ task, readError, onRetry }: { task: InboundTask; readError: boolean; onRetry: () => void }) {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const { flash, ok, err, warn } = usePdaFeedback()
  const products = useMemo(() => groupProducts(task), [task])
  const selectableProducts = useMemo(() => products.filter(product => product.remainingQty > 0), [products])
  const [selectedProductId, setSelectedProductId] = useState<number | null>(selectableProducts[0]?.productId ?? null)
  const [boxes, setBoxes] = useState<string[]>([boxFill(selectableProducts[0] ?? null)])
  const [submitting, setSubmitting] = useState(false)
  // 重复扫码防护：后端在 30 秒时间窗里发现同商品、同箱数、同总量的重复提交会返回 409
  // DUPLICATE_SCAN_CONFIRM_REQUIRED，这里进入待确认状态，再点一次带 confirmDuplicate 放行。
  // 本地无法自行判断（前端每次提交都是新的 requestKey，看不到别人/上一次的提交），必须由后端发起。
  const [duplicateArmed, setDuplicateArmed] = useState<{ productId: number; qty: number } | null>(null)
  // 批次/效期采集：批次管理商品自动展开并标明必填，避免先提交被打回再展开
  const [batchOpen, setBatchOpen] = useState(() => !!selectableProducts[0]?.batchManaged)
  const [summaryOpen, setSummaryOpen] = useState(() => products.length === 0)
  const [batchNo, setBatchNo] = useState('')
  const [mfgDate, setMfgDate] = useState('')
  const [expDate, setExpDate] = useState('')
  const receiveAction = useCriticalPdaAction<ReceivePackageResult>({
    action: `inbound.receive.${task.id}`,
    label: `收货单 ${task.taskNo}`,
    onConfirmed: async (data, ctx) => {
      await qc.invalidateQueries({ queryKey: ['pda-inbound-task', task.id] })
      await qc.invalidateQueries({ queryKey: ['pda-inbound-tasks'] })
      await qc.invalidateQueries({ queryKey: ['pda-putaway-tasks'] })
      if (ctx.recovered) {
        resetBoxes(1)
        setDuplicateArmed(null)
        // 断网重连后自动核实出来的成功，没有原始响应里的容器/打印数量，不编造具体数字
        ok('收货已确认成功，任务状态已更新。')
        return
      }
      const count = data.containers?.length ?? 0
      const printCount = data.printJobIds?.length ?? 0
      ok(`已生成 ${count} 个条码${printCount > 0 ? `，${printCount} 条已提交打印` : ''}`)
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
  // 「只能整数」的商品把收货数量框的 step 切成 1（迁移 254）；服务端同样会拦
  const allowDecimalOf = useProductQtyPolicies(activeProduct ? [activeProduct.productId] : [])
  const activeAllowDecimal = activeProduct ? allowDecimalOf(activeProduct.productId) : true
  const liveParsedBoxes = useMemo(() => boxes.map(parseQty).filter(q => Number.isFinite(q) && q > 0), [boxes])
  const liveTotalQty = useMemo(() => roundQuantity(liveParsedBoxes.reduce((sum, q) => sum + q, 0)), [liveParsedBoxes])
  const liveRemainingAfter = activeProduct ? roundQuantity(activeProduct.remainingQty - liveTotalQty) : 0
  const liveOverReceived = Boolean(activeProduct && liveRemainingAfter < 0)
  const submitDisabled = submitting || receiveAction.submitBlocked || readError || liveOverReceived

  function resetBoxes(defaultCount = 1, fill = '') {
    setBoxes(Array.from({ length: defaultCount }, () => fill))
  }

  function selectProduct(productId: number | null) {
    setSelectedProductId(productId)
    const nextProduct = selectableProducts.find(x => x.productId === productId) ?? null
    // 按箱收货：切到配了辅助单位的商品时，第一箱预填箱规（每箱件数），率由系统给定不可改（文档03 Phase4b）
    resetBoxes(1, boxFill(nextProduct))
    // 切换商品即重置批次录入；批次管理商品自动展开引导必填
    setBatchNo(''); setMfgDate(''); setExpDate(''); setBatchOpen(!!nextProduct?.batchManaged)
  }

  function submitReceive() {
    if (readError) { err('任务暂时无法读取，请先重试查询'); return }
    if (!activeProduct) {
      err('请先选择商品')
      return
    }

    // 先按原始输入逐箱校验：非空但解析不出合法正数或小数位超限时，明确提示是哪一箱有问题，
    // 不要静默丢弃——否则用户会以为提交了 3 箱，实际只提交了 2 箱。
    const parsedBoxes = boxes.map((value, index) => ({ index, raw: value.trim(), qty: parseQty(value) }))
    for (const box of parsedBoxes) {
      if (box.raw === '') continue
      const precisionErr = quantityInputError(box.raw.replace(/,/g, ''), !activeAllowDecimal)
      if (precisionErr) {
        err(`箱 ${box.index + 1} ${precisionErr}`)
        return
      }
      if (!Number.isFinite(box.qty) || box.qty <= 0) {
        err(`箱 ${box.index + 1} 数量无效：${box.raw}`)
        return
      }
    }

    const normalizedBoxes = parsedBoxes.filter(box => Number.isFinite(box.qty) && box.qty > 0)
    if (normalizedBoxes.length === 0) {
      err('请至少填写一箱数量')
      return
    }

    const totalQty = roundQuantity(normalizedBoxes.reduce((sum, box) => sum + box.qty, 0))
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
      boxes: normalizedBoxes.map(box => ({ qty: box.qty })),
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
      confirmDuplicate: confirmDuplicate || undefined, batchNo: batchNo.trim() || undefined,
      mfgDate: mfgDate || undefined, expDate: expDate || undefined,
    }
    void receiveAction.run(
      (requestKey, config, metadata) => receiveInboundApi(task.id, metadata!.requestBody as ReceiveParams, requestKey, config),
      { taskId: task.id, productId: product.productId, productName: product.productName, requestBody },
    ).then((result) => {
      setDuplicateArmed(null)
      if (result.kind === 'success') {
        if (roundQuantity(product.remainingQty - totalQty) > 0) {
          resetBoxes(1, boxFill(product))   // 继续收同商品：预填箱规（文档03 Phase4b）
        } else {
          // 本商品收完：收货页已无扫码框，自动切到下一个还没收完的商品，免去现场再点一次卡片。
          // 用 selectableProducts 的旧快照挑选，必须排除刚收完的这个（它的 remainingQty 还没刷新）；
          // 全部收完时退回空态，文案提示可继续上架。
          const next = selectableProducts.find(
            item => item.productId !== product.productId && item.remainingQty > 0,
          ) ?? null
          selectProduct(next?.productId ?? null)
        }
      } else {
        // 原输入与原请求一起冻结，不清空或换键。
        warn('网络中断，收货结果待确认。请先确认刚才那次是否成功，再决定是否重试。')
      }
    }).catch((error: unknown) => {
      const message = (error as { message?: string })?.message ?? '收货失败'
      const code = (error as { code?: string })?.code
      if (code === 'DUPLICATE_SCAN_CONFIRM_REQUIRED') {
        receiveAction.clearError()
        setDuplicateArmed({ productId: product.productId, qty: totalQty })
        warn(`${message}——再次点击"打印并登记"确认提交`)
        return
      }
      setDuplicateArmed(null)
      err(message)
    }).finally(() => {
      setSubmitting(false)
    })
  }

  return (
    <div className="flex min-h-screen flex-col bg-background">
      <PdaHeader
        title={task.taskNo}
        subtitle={task.supplierName ?? undefined}
        backLabel="← 收货订单"
        onBack={() => navigate('/pda/inbound')}
        right={(task.putawaySummary?.waitingContainers ?? 0) > 0 ? (
          <Button type="button" size="sm" variant="outline" className="whitespace-nowrap px-2.5" onClick={() => navigate(`/pda/putaway/${task.id}`)}>
            去上架 ({task.putawaySummary?.waitingContainers})
          </Button>
        ) : <span className="text-xs text-muted-foreground">收货</span>}
      />
      <PdaFlash flash={flash} />

      <div className="flex-1 overflow-y-auto px-4 py-4 max-w-md mx-auto w-full space-y-4">
        {readError && <PdaQueryError onRetry={onRetry} />}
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
        <PdaCard className="p-0 overflow-hidden">
          <button
            type="button"
            aria-expanded={summaryOpen}
            onClick={() => setSummaryOpen(o => !o)}
            className="flex min-h-11 w-full items-center justify-between gap-2 px-4 py-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
                <span className="min-w-0 font-medium text-foreground break-words">{task.warehouseName ?? '—'}</span>
                <span className="text-muted-foreground">{task.receiptStatus?.label ?? task.statusName}</span>
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs tabular-nums text-muted-foreground">
                <span>已打印 <strong className="font-semibold text-foreground">{task.printSummary?.success ?? 0}</strong></span>
                <span>待上架 <strong className="font-semibold text-foreground">{task.putawaySummary?.waitingContainers ?? 0}</strong></span>
                <span>已上架 <strong className="font-semibold text-foreground">{task.putawaySummary?.storedContainers ?? 0}</strong></span>
              </div>
            </div>
            <span className="shrink-0 text-xs font-medium text-muted-foreground whitespace-nowrap">
              {summaryOpen ? '▲ 收起' : '▼ 详情'}
            </span>
          </button>
          {summaryOpen && (
            <div className="border-t border-border px-4 pb-3.5 pt-3 space-y-3">
              <div className="space-y-1.5 text-xs">
                <p className="text-muted-foreground">仓库：{task.warehouseName ?? '—'}</p>
                <p className="text-muted-foreground">关联采购：{task.purchaseOrderNo ?? '混合采购单'}</p>
                <p className="text-muted-foreground">收货状态：{task.receiptStatus?.label ?? task.statusName}</p>
                <p className="text-muted-foreground">打印 {task.printStatus?.label ?? '—'} · 上架 {task.putawayStatus?.label ?? '—'}</p>
              </div>
              <div className="grid grid-cols-3 gap-2 rounded-xl bg-muted/30 p-2.5 text-center tabular-nums">
                <div>
                  <p className="text-xs text-muted-foreground">已打印</p>
                  <p className="mt-0.5 text-base font-semibold text-foreground">{task.printSummary?.success ?? 0}</p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">待上架</p>
                  <p className="mt-0.5 text-base font-semibold text-foreground">{task.putawaySummary?.waitingContainers ?? 0}</p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">已上架</p>
                  <p className="mt-0.5 text-base font-semibold text-foreground">{task.putawaySummary?.storedContainers ?? 0}</p>
                </div>
              </div>
            </div>
          )}
        </PdaCard>

        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <p className="text-sm font-medium text-foreground">待收商品</p>
            <span className="text-xs tabular-nums text-muted-foreground">{selectableProducts.length} 个待收 SKU</span>
          </div>
          <div className="space-y-2">
            {products.map(product => (
              <ProductCard
                key={product.productId}
                product={product}
                active={product.productId === selectedProductId}
                onClick={() => {
                  if (product.remainingQty <= 0) {
                    warn(`${product.productName} 已完成收货`)
                    return
                  }
                  selectProduct(product.productId)
                }}
              />
            ))}
          </div>
        </div>

        {activeProduct && (
          <PdaCard>
            <button type="button" aria-expanded={batchOpen} className="min-h-11 rounded-md text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => setBatchOpen(o => !o)}>
              {batchOpen ? '▲ 收起批次/效期' : '▼ 批次/效期'}
              {activeProduct.batchManaged ? <span className="ml-1 font-medium text-destructive-ink">（该商品必填）</span> : '（批次管理商品必填）'}
            </button>
            {batchOpen && (
              <div className="mt-2 grid grid-cols-1 gap-2">
                <input data-scanner-manual="true" className="min-h-11 rounded-md border border-input bg-background px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" aria-label="批次号" placeholder="批次号"
                  value={batchNo} onChange={e => setBatchNo(e.target.value)} maxLength={50} />
                <div className="flex items-center gap-2">
                  <span className="w-16 shrink-0 text-xs text-muted-foreground">生产日期</span>
                  <input data-scanner-manual="true" type="date" className="min-h-11 min-w-0 flex-1 rounded-xl border border-input bg-background px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    aria-label="生产日期" value={mfgDate} onChange={e => setMfgDate(e.target.value)} />
                </div>
                <div className="flex items-center gap-2">
                  <span className="w-16 shrink-0 text-xs text-muted-foreground">效期至</span>
                  <input data-scanner-manual="true" type="date" className="min-h-11 min-w-0 flex-1 rounded-xl border border-input bg-background px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    aria-label="效期至" value={expDate} onChange={e => setExpDate(e.target.value)} />
                </div>
                <p className="text-xs text-muted-foreground">商品维护了保质期天数时，只填生产日期即可自动算效期</p>
              </div>
            )}
          </PdaCard>
        )}

        {activeProduct ? (
          <ReceiveEditor
            key={activeProduct.productId}
            product={activeProduct}
            allowDecimal={activeAllowDecimal}
            boxes={boxes}
            submitting={submitting || receiveAction.submitBlocked}
            onChangeBox={(index, value) => {
              setBoxes(prev => prev.map((item, idx) => idx === index ? value : item))
            }}
            onAddBox={() => setBoxes(prev => [...prev, boxFill(activeProduct)])}
            onBatchBoxes={(count, perBox) => setBoxes(Array.from({ length: count }, () => perBox))}
            onRemoveBox={(index) => {
              setBoxes(prev => prev.filter((_, idx) => idx !== index))
            }}
          />
        ) : (
          <PdaCard>
            {/* 商品没有可扫的码（来货无条码、商品资料也不再维护），只能点选商品卡片 */}
            <p className="text-sm text-muted-foreground">
              {selectableProducts.length === 0
                ? '本单商品已全部收货完成，可继续上架。'
                : '请在上方「待收商品」中点选要收货的商品。'}
            </p>
          </PdaCard>
        )}
      </div>

      {activeProduct && (
        <PdaBottomBar>
          <div className="flex items-center justify-between gap-2 text-xs tabular-nums">
            <span className="text-muted-foreground">
              本次 <strong className="font-semibold text-foreground">{liveParsedBoxes.length}</strong> 箱 · 共{' '}
              <strong className="font-semibold text-foreground">{liveTotalQty}{activeProduct.unit ? ` ${activeProduct.unit}` : ''}</strong>
            </span>
            {liveOverReceived ? (
              <span className="font-semibold text-destructive-ink">
                超出 +{qty(Math.abs(liveRemainingAfter))}{activeProduct.unit ? ` ${activeProduct.unit}` : ''}
              </span>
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
              className="min-h-11 px-3 shrink-0"
              onClick={() => resetBoxes(1, boxFill(activeProduct))}
              disabled={submitting || receiveAction.submitBlocked}
            >
              清空箱数
            </Button>
            <Button
              size="lg"
              type="button"
              className="min-h-11 px-3 flex-1 font-semibold"
              onClick={submitReceive}
              disabled={submitDisabled}
            >
              {submitting ? '提交中…' : '打印并登记'}
            </Button>
          </div>
        </PdaBottomBar>
      )}
    </div>
  )
}

export default function PdaReceivePage() {
  const navigate = useNavigate()
  const { id } = useParams<{ id: string }>()
  const taskId = Number(id) || 0

  const { data: task, isLoading, isError, refetch } = useQuery({
    queryKey: ['pda-inbound-task', taskId],
    queryFn: () => getInboundTaskByIdApi(taskId),
    enabled: taskId > 0,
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
    return (
      <PdaTaskState
        title={task.status === 3 ? '本单已全部收货' : task.status === 4 ? '该收货订单已完成' : '该收货订单已取消'}
        description={task.status === 3
          ? '本单已全部收货。扫码上架时，先扫库存条码，再扫本仓库位条码或输入库位编码。'
          : task.status === 4
            ? '该收货订单已完成。'
            : '该收货订单已取消。'}
        notice={recoveryNotice}
        actionText={task.status === 3 ? '扫码上架' : '返回列表'}
        onAction={() => navigate(task.status === 3 ? `/pda/putaway/${task.id}` : '/pda/inbound')}
        secondaryText={task.status === 3 ? '返回列表' : undefined}
        onSecondary={task.status === 3 ? () => navigate('/pda/inbound') : undefined}
      />
    )
  }

  return <ReceiveRunner key={task.id} task={task} readError={isError} onRetry={() => { void refetch() }} />
}
