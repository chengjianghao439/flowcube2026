/**
 * PDA 其他出库与报废出库共用扫码页  /pda/misc-outbound
 *
 * 共用一套逐箱扫码扣减界面，保留两类单据各自的原因、审批、权限与流水口径：
 * - 其他出库：消费 ERP 提交的 stock_outbound_orders（status=2）
 * - 报废出库：消费 ERP 已批准的 inventory_disposal_orders（status=3，纯报废）
 * 防止仓员现场拿 A 箱、系统却按 FIFO 扣 B 箱。
 */
import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query'
import { PackageMinus, Trash2 } from 'lucide-react'
import PdaHeader, { PdaRefreshButton } from '@/components/pda/PdaHeader'
import PdaSegmentedControl from '@/components/pda/PdaSegmentedControl'
import PdaTaskListCard from '@/components/pda/PdaTaskListCard'
import PdaScanner, { type PdaScanOutcome } from '@/components/pda/PdaScanner'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaFlash from '@/components/pda/PdaFlash'
import PdaManualPrintButton from '@/components/pda/PdaManualPrintButton'
import PdaSection from '@/components/pda/PdaSection'
import { PdaEmptyCard, PdaListSkeleton, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { usePdaRole } from '@/hooks/usePdaRole'
import { PERMISSIONS } from '@/lib/permission-codes'
import { getContainerByBarcodeApi } from '@/api/inventory'
import {
  getPendingStockOutboundOrdersApi,
  executeStockOutboundOrderApi,
  type StockOutboundOrder,
} from '@/api/stock-outbound'
import {
  getPendingPdaDisposalsApi,
  disposeDisposalApi,
  type PendingPdaDisposal,
} from '@/api/disposal'
import { createRequestKey } from '@/lib/requestKey'
import { qty as formatQty } from '@/lib/format'
import { pdaQuantityInput } from '@/lib/pdaInput'
import { quantityInputError, roundQuantity } from '@/lib/qtyStep'
import { formatPdaActionError } from '@/utils/displayFormatters'

type Mode = 'other' | 'disposal'

const PAGE_SIZE = 100

interface SelectedDocItem {
  id: number
  productId: number
  productCode: string
  productName: string
  unit: string
  requiredQty: number
}

interface SelectedDoc {
  mode: Mode
  id: number
  docNo: string
  warehouseId: number
  warehouseName: string
  tag: string
  remark: string | null
  items: SelectedDocItem[]
}

interface ScannedBoxEntry {
  itemId: number
  containerId: number
  barcode: string
  productName: string
  unit: string
  containerRemaining: number
  allowDecimal: boolean
  qtyInput: string
}

function scanQtyError(s: ScannedBoxEntry) {
  if (!s.qtyInput.trim()) return '请填写扣减数量'
  const error = quantityInputError(s.qtyInput, !s.allowDecimal)
  if (error) return error
  if (Number(s.qtyInput) <= 0) return '扣减数量须大于 0'
  if (Number(s.qtyInput) > s.containerRemaining) return `扣减数量不能超过箱内余量 ${formatQty(s.containerRemaining)} ${s.unit}`
  return null
}

export default function PdaMiscOutboundPage() {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const isOnline = useNetworkStatus() === 'online'
  const { can } = usePdaRole()
  const { flash, ok, err, warn } = usePdaFeedback()

  const canExecuteOther = can(PERMISSIONS.STOCK_OUTBOUND_EXECUTE)
  const canExecuteDisposal = can(PERMISSIONS.INVENTORY_DISPOSAL_EXECUTE)
  const canOther = canExecuteOther || can(PERMISSIONS.INVENTORY_VIEW)
  const canDisposal = canExecuteDisposal || can(PERMISSIONS.INVENTORY_DISPOSAL_VIEW)
  const [mode, setMode] = useState<Mode>(() => (canOther ? 'other' : 'disposal'))
  const [selected, setSelected] = useState<SelectedDoc | null>(null)
  const [scans, setScans] = useState<ScannedBoxEntry[]>([])
  const [scanBusy, setScanBusy] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [requestKey, setRequestKey] = useState<string>('')
  const [donePrintJobIds, setDonePrintJobIds] = useState<number[]>([])
  const [doneMessage, setDoneMessage] = useState<string | null>(null)

  const canExecuteSelected = selected
    ? (selected.mode === 'other' ? canExecuteOther : canExecuteDisposal)
    : false

  const otherQuery = useInfiniteQuery({
    queryKey: ['pda-stock-outbound-pending'],
    initialPageParam: 1,
    queryFn: ({ pageParam }) => getPendingStockOutboundOrdersApi({ page: pageParam, pageSize: PAGE_SIZE }),
    getNextPageParam: (lastPage, allPages) => {
      const total = Number(lastPage?.total ?? 0)
      const loaded = allPages.reduce((sum, p) => sum + (p?.list?.length ?? 0), 0)
      const lastLen = lastPage?.list?.length ?? 0
      if (lastLen === 0 || loaded >= total) return undefined
      return allPages.length + 1
    },
    enabled: canOther && mode === 'other' && !selected,
    refetchOnMount: 'always',
    refetchInterval: isOnline && canOther && mode === 'other' && !selected ? 30_000 : false,
  })

  const disposalQuery = useInfiniteQuery({
    queryKey: ['pda-disposal-pending'],
    initialPageParam: 1,
    queryFn: ({ pageParam }) => getPendingPdaDisposalsApi({ page: pageParam, pageSize: PAGE_SIZE }),
    getNextPageParam: (lastPage, allPages) => {
      const total = Number(lastPage?.total ?? 0)
      const loaded = allPages.reduce((sum, p) => sum + (p?.list?.length ?? 0), 0)
      const lastLen = lastPage?.list?.length ?? 0
      if (lastLen === 0 || loaded >= total) return undefined
      return allPages.length + 1
    },
    enabled: canDisposal && mode === 'disposal' && !selected,
    refetchOnMount: 'always',
    refetchInterval: isOnline && canDisposal && mode === 'disposal' && !selected ? 30_000 : false,
  })

  const otherList = useMemo(() => {
    const seen = new Set<number>()
    const out: StockOutboundOrder[] = []
    for (const p of otherQuery.data?.pages ?? []) {
      for (const item of p?.list ?? []) {
        if (seen.has(item.id)) continue
        seen.add(item.id)
        out.push(item)
      }
    }
    return out
  }, [otherQuery.data?.pages])

  const otherTotal = useMemo(() => {
    const serverTotal = otherQuery.data?.pages?.[0]?.total
    return typeof serverTotal === 'number' && Number.isFinite(serverTotal) && serverTotal >= otherList.length
      ? serverTotal
      : otherList.length
  }, [otherQuery.data?.pages, otherList.length])

  const disposalList = useMemo(() => {
    const seen = new Set<number>()
    const out: PendingPdaDisposal[] = []
    for (const p of disposalQuery.data?.pages ?? []) {
      for (const item of p?.list ?? []) {
        if (seen.has(item.id)) continue
        seen.add(item.id)
        out.push(item)
      }
    }
    return out
  }, [disposalQuery.data?.pages])

  const disposalTotal = useMemo(() => {
    const serverTotal = disposalQuery.data?.pages?.[0]?.total
    return typeof serverTotal === 'number' && Number.isFinite(serverTotal) && serverTotal >= disposalList.length
      ? serverTotal
      : disposalList.length
  }, [disposalQuery.data?.pages, disposalList.length])

  const openOtherOrder = (order: StockOutboundOrder) => {
    setSelected({
      mode: 'other',
      id: order.id,
      docNo: order.orderNo,
      warehouseId: order.warehouseId,
      warehouseName: order.warehouseName,
      tag: order.reasonLabel,
      remark: order.remark,
      items: order.items.map(it => ({
        id: it.id,
        productId: it.productId,
        productCode: it.productCode,
        productName: it.productName,
        unit: it.unit,
        requiredQty: it.requiredQty,
      })),
    })
    setScans([])
    setRequestKey(createRequestKey(`stock_outbound.${order.id}`))
    setDonePrintJobIds([])
    setDoneMessage(null)
  }

  const openDisposalOrder = (doc: PendingPdaDisposal) => {
    setSelected({
      mode: 'disposal',
      id: doc.id,
      docNo: doc.disposalNo,
      warehouseId: doc.warehouseId,
      warehouseName: doc.warehouseName,
      tag: '报废出库',
      remark: doc.remark,
      items: doc.items.map(it => ({
        id: it.id,
        productId: it.productId,
        productCode: it.productCode,
        productName: it.productName,
        unit: it.unit,
        requiredQty: it.quantity,
      })),
    })
    setScans([])
    setRequestKey(createRequestKey(`disposal.${doc.id}`))
    setDonePrintJobIds([])
    setDoneMessage(null)
  }

  // 保留原始输入，清空、超量或精度不合法时不沿用旧值，也不自动截到箱内余量。
  const { scannedQtyByItem, errors } = useMemo(() => {
    const totals = new Map<number, number>()
    const errors = new Map<number, string>()
    for (const s of scans) {
      const error = scanQtyError(s)
      if (error) errors.set(s.containerId, error)
      else totals.set(s.itemId, roundQuantity((totals.get(s.itemId) ?? 0) + Number(s.qtyInput)))
    }
    const required = new Map(selected?.items.map(item => [item.id, item.requiredQty]))
    for (const s of scans) {
      const limit = required.get(s.itemId)
      if (limit != null && (totals.get(s.itemId) ?? 0) > limit && !errors.has(s.containerId)) {
        errors.set(s.containerId, `合计扣减量超过本行应出数量 ${formatQty(limit)} ${s.unit}`)
      }
    }
    return { scannedQtyByItem: totals, errors }
  }, [scans, selected])

  const allItemsMatched = useMemo(() => {
    if (!selected || errors.size || selected.items.length === 0) return false
    return selected.items.every(item => {
      const got = scannedQtyByItem.get(item.id) ?? 0
      return Math.abs(got - item.requiredQty) < 1e-6
    })
  }, [selected, scannedQtyByItem, errors])

  const handleScanContainer = async (raw: string): Promise<PdaScanOutcome> => {
    if (!selected || scanBusy || submitting || errors.size) return 'ignored'
    const code = raw.trim().toUpperCase()
    if (!code) return 'rejected'
    if (scans.some(s => s.barcode.toUpperCase() === code)) {
      warn(`条码 ${code} 已在待扣清单中，可直接调整本箱扣减数量`)
      return 'ignored'
    }
    setScanBusy(true)
    try {
      const c = await getContainerByBarcodeApi(code)
      if (!c) {
        err(`未找到库存条码 ${code}`)
        return 'rejected'
      }
      if (Number(c.warehouseId) !== Number(selected.warehouseId)) {
        err(`条码 ${c.barcode} 属于「${c.warehouseName}」，与当前单据仓库不一致`)
        return 'rejected'
      }
      const remaining = roundQuantity(Number(c.remainingQty || 0))
      if (remaining <= 0) {
        err(`条码 ${c.barcode} 当前余量为 0，无法出库`)
        return 'rejected'
      }
      const targetItem = selected.items.find(it => {
        if (it.productId !== Number(c.productId)) return false
        const already = scannedQtyByItem.get(it.id) ?? 0
        return roundQuantity(it.requiredQty - already) > 0
      })
      if (!targetItem) {
        err(`条码 ${c.barcode}（${c.productName}）不在本单待出库明细中，或该商品数量已扫齐`)
        return 'rejected'
      }
      const need = roundQuantity(targetItem.requiredQty - (scannedQtyByItem.get(targetItem.id) ?? 0))
      const take = roundQuantity(Math.min(remaining, need))
      const nextEntry: ScannedBoxEntry = {
        itemId: targetItem.id,
        containerId: c.containerId,
        barcode: c.barcode,
        productName: targetItem.productName,
        unit: targetItem.unit,
        containerRemaining: remaining,
        allowDecimal: c.allowDecimalQty !== false,
        qtyInput: String(take),
      }
      setScans(prev => (
        prev.some(x => x.containerId === c.containerId)
          ? prev.map(x => (x.containerId === c.containerId ? nextEntry : x))
          : [...prev, nextEntry]
      ))
      ok(`已扫来源箱 ${c.barcode}，默认扣减 ${formatQty(take)}${targetItem.unit}`)
      return 'accepted'
    } catch (e: unknown) {
      err(formatPdaActionError(e, '识别库存条码失败，请核对后重扫'))
      return 'rejected'
    } finally {
      setScanBusy(false)
    }
  }

  const updateScanQty = (containerId: number, qtyInput: string) => {
    setScans(prev => prev.map(s => s.containerId === containerId ? { ...s, qtyInput } : s))
  }

  const removeScan = (entry: ScannedBoxEntry) => {
    setScans(prev => prev.filter(s => s.containerId !== entry.containerId))
  }

  const handleSubmit = async () => {
    if (!selected || !allItemsMatched || submitting || scanBusy) return
    setSubmitting(true)
    const key = requestKey || createRequestKey(`${selected.mode}.${selected.id}`)
    if (!requestKey) setRequestKey(key)
    const payload = scans.map(s => ({ itemId: s.itemId, containerId: s.containerId, qty: Number(s.qtyInput) }))
    try {
      if (selected.mode === 'other') {
        const res = await executeStockOutboundOrderApi(selected.id, payload, key)
        setDonePrintJobIds(res.printJobIds ?? [])
        setDoneMessage(`其他出库 ${res.orderNo} 已按实扫来源箱完成扣减`)
        ok('其他出库已完成')
        void qc.invalidateQueries({ queryKey: ['pda-stock-outbound-pending'] })
      } else {
        const res = await disposeDisposalApi(selected.id, key, undefined, payload)
        setDonePrintJobIds(res.printJobIds ?? [])
        setDoneMessage(`报废单 ${res.disposalNo} 已按实扫来源箱完成报废扣减`)
        ok('报废出库已完成')
        void qc.invalidateQueries({ queryKey: ['pda-disposal-pending'] })
      }
      void qc.invalidateQueries({ queryKey: ['pda-todo-counts'] })
    } catch (e: unknown) {
      err(formatPdaActionError(e, '提交扫码出库失败，请核对后重试'))
    } finally {
      setSubmitting(false)
    }
  }

  // ── 二级单据扫码视图 ──────────────────────────────────────────────────────────
  if (selected) {
    return (
      <div className="flex min-h-screen flex-1 flex-col bg-background">
        <PdaHeader
          title={selected.mode === 'other' ? '其他出库扫码' : '报废出库扫码'}
          subtitle={selected.docNo}
          onBack={() => { setSelected(null); setScans([]); setDoneMessage(null); setDonePrintJobIds([]) }}
        />
        <PdaFlash flash={flash} />
        <div className="mx-auto w-full max-w-md flex-1 space-y-3 px-4 py-4">
          <div className="rounded-2xl border border-border bg-card p-3.5 text-xs space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono text-sm font-semibold text-foreground">{selected.docNo}</span>
              <div className="flex items-center gap-1.5">
                {!canExecuteSelected && <SoftStatusLabel label="只读查看" tone="draft" />}
                <SoftStatusLabel label={selected.tag} tone={selected.mode === 'disposal' ? 'danger' : 'warning'} />
              </div>
            </div>
            <p className="text-muted-foreground">{selected.warehouseName}{selected.remark ? ` · ${selected.remark}` : ''}</p>
          </div>

          {doneMessage ? (
            <div className="rounded-2xl border border-success/40 bg-success/10 p-4 space-y-3">
              <p className="text-sm font-semibold text-success-ink">{doneMessage}</p>
              {donePrintJobIds.length > 0 && (
                <PdaManualPrintButton jobIds={donePrintJobIds} label="打印扣减后余量新标签" />
              )}
              <Button
                type="button"
                size="pda"
                className="w-full"
                onClick={() => { setSelected(null); setScans([]); setDoneMessage(null); setDonePrintJobIds([]) }}
              >
                返回待办列表
              </Button>
            </div>
          ) : (
            <>
              <PdaSection title="应扣商品明细">
                <div className="divide-y divide-border/60 p-3 space-y-2">
                  {selected.items.map(item => {
                    const got = scannedQtyByItem.get(item.id) ?? 0
                    const matched = Math.abs(got - item.requiredQty) < 1e-6
                    return (
                      <div key={item.id} className="flex items-center justify-between gap-2 pt-2 first:pt-0 text-xs">
                        <div className="min-w-0">
                          <p className="font-medium text-foreground">{item.productName}</p>
                          <p className="font-mono text-muted-foreground">{item.productCode}</p>
                        </div>
                        <span className={`shrink-0 font-semibold tabular-nums ${matched ? 'text-success-ink' : 'text-foreground'}`}>
                          {formatQty(got)} / {formatQty(item.requiredQty)} {item.unit}
                        </span>
                      </div>
                    )
                  })}
                </div>
              </PdaSection>

              <PdaSection title={`已扫来源箱（${scans.length}）`}>
                {scans.length === 0 ? (
                  <p className="p-3.5 text-xs text-muted-foreground">
                    {canExecuteSelected ? '请在下方扫描实际取出的来源库存条码（I… / B…）。' : '当前暂无已扫来源箱。'}
                  </p>
                ) : (
                  <div className="divide-y divide-border/60 p-3 space-y-2.5">
                    {scans.map(s => (
                      <div key={s.containerId} className="space-y-1.5 pt-2.5 first:pt-0">
                        <div className="flex items-center justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <p className="font-mono text-sm font-semibold text-foreground break-all">{s.barcode}</p>
                            <p className="text-xs text-muted-foreground tabular-nums">
                              {s.productName} · 箱内余 {formatQty(s.containerRemaining)} {s.unit}
                            </p>
                          </div>
                          {canExecuteSelected ? (
                            <div className="flex items-center gap-1.5">
                              <Input
                                {...pdaQuantityInput(s.allowDecimal)}
                                min={s.allowDecimal ? 0.01 : 1}
                                disabled={submitting || scanBusy}
                                aria-invalid={errors.has(s.containerId)}
                                aria-describedby={errors.has(s.containerId) ? `scan-error-${s.containerId}` : undefined}
                                max={s.containerRemaining}
                                value={s.qtyInput}
                                onChange={e => updateScanQty(s.containerId, e.target.value)}
                                className="h-11 w-20 text-right font-mono text-base"
                                aria-label={`${s.barcode} 扣减数量`}
                              />
                              <Button type="button" size="sm" variant="ghost" className="min-h-11 min-w-11 px-2"
                                disabled={submitting || scanBusy} onClick={() => removeScan(s)}>
                                移除
                              </Button>
                            </div>
                          ) : (
                            <span className="shrink-0 font-mono text-xs font-semibold tabular-nums text-foreground">
                              -{s.qtyInput} {s.unit}
                            </span>
                          )}
                        </div>
                        {errors.has(s.containerId) && (
                          <p id={`scan-error-${s.containerId}`} role="alert" className="text-xs text-destructive-ink">
                            {errors.get(s.containerId)}
                          </p>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </PdaSection>
            </>
          )}
        </div>

        {!doneMessage && canExecuteSelected && (
          <PdaBottomBar>
            <Button
              type="button"
              size="pda"
              className="w-full"
              disabled={!allItemsMatched || submitting || scanBusy}
              onClick={() => { void handleSubmit() }}
            >
              {submitting
                ? '提交中…'
                : errors.size > 0
                  ? '请先修正扣减数量'
                  : !allItemsMatched
                    ? '请扫齐全部商品数量后确认'
                    : selected.mode === 'other'
                      ? '确认其他出库'
                      : '确认报废出库'}
            </Button>
            <PdaScanner
              onScan={handleScanContainer}
              placeholder="扫描来源库存条码（I… / B…）"
              busy={scanBusy || submitting}
              disabled={scanBusy || submitting || errors.size > 0}
              disabledReason={errors.size ? '请先修正扣减数量' : undefined}
            />
          </PdaBottomBar>
        )}
      </div>
    )
  }

  // ── 一级待办列表视图 ──────────────────────────────────────────────────────────
  const activeQuery = mode === 'other' ? otherQuery : disposalQuery
  const activeCount = mode === 'other' ? otherList.length : disposalList.length
  const activeTotal = mode === 'other' ? otherTotal : disposalTotal
  const initialError = activeQuery.isError && activeCount === 0
  const nextPageError = activeQuery.isFetchNextPageError && activeCount > 0
  const refetchError = activeQuery.isError && !activeQuery.isFetchNextPageError && activeCount > 0

  return (
    <div className="min-h-screen bg-background">
      <PdaHeader
        title="其他报废出库"
        onBack={() => navigate('/pda')}
        right={
          <PdaRefreshButton
            loading={activeQuery.isFetching && !activeQuery.isFetchingNextPage}
            onRefresh={() => { void activeQuery.refetch() }}
          />
        }
      />
      <PdaFlash flash={flash} />

      <div className="max-w-md mx-auto px-4 pt-3 pb-[max(1.5rem,var(--pda-padding-bottom,0px))] space-y-3">
        {canOther && canDisposal && (
          <PdaSegmentedControl
            value={mode}
            onChange={setMode}
            ariaLabel="出库类型"
            options={[
              { value: 'other', label: '其他出库' },
              { value: 'disposal', label: '报废出库' },
            ]}
          />
        )}

        {!activeQuery.isLoading && !initialError && activeCount > 0 && (
          <p className="text-xs text-muted-foreground tabular-nums">
            {activeQuery.hasNextPage
              ? `已显示 ${activeCount} / 共 ${activeTotal} 张待办单`
              : `${activeTotal} 张待办单`}
          </p>
        )}

        {activeQuery.isLoading && <PdaListSkeleton />}
        {initialError && <PdaQueryError onRetry={() => { void activeQuery.refetch() }} />}

        {!initialError && refetchError && (
          <div role="alert" className="rounded-2xl border border-destructive/35 bg-destructive/10 px-3.5 py-3 flex items-center justify-between gap-3 text-xs text-destructive-ink">
            <span className="min-w-0">刷新失败，已保留当前 {activeCount} 张待办单</span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={activeQuery.isFetching && !activeQuery.isFetchingNextPage}
              onClick={() => { void activeQuery.refetch() }}
            >
              {activeQuery.isFetching && !activeQuery.isFetchingNextPage ? '刷新中…' : '重新刷新'}
            </Button>
          </div>
        )}

        {mode === 'other' && !otherQuery.isLoading && !initialError && (
          otherList.length === 0 ? (
            <PdaEmptyCard
              icon={<PackageMinus className="h-12 w-12 text-muted-foreground" />}
              title="暂无待执行的其他出库"
              description="在 ERP「库存管理」提交其他出库申请后，会显示在这里供扫码扣箱"
            />
          ) : (
            otherList.map(order => (
              <PdaTaskListCard
                key={order.id}
                code={order.orderNo}
                title={order.reasonLabel}
                meta={[order.warehouseName, `${order.items.length} 种商品`].join(' · ')}
                remark={order.remark}
                badges={<SoftStatusLabel label={order.statusName} tone="warning" />}
                actionLabel={canExecuteOther ? '扫码出库 →' : '查看进度 →'}
                progress={{
                  summary: order.items.map(it => `${it.productName} ×${formatQty(it.requiredQty)}${it.unit}`).slice(0, 2).join('；'),
                }}
                time={order.submittedAt || order.createdAt}
                onClick={() => openOtherOrder(order)}
              />
            ))
          )
        )}

        {mode === 'disposal' && !disposalQuery.isLoading && !initialError && (
          disposalList.length === 0 ? (
            <PdaEmptyCard
              icon={<Trash2 className="h-12 w-12 text-muted-foreground" />}
              title="暂无待执行的报废出库"
              description="在 ERP 审批通过呆滞库存报废单后，会显示在这里供扫码来源箱报废"
            />
          ) : (
            disposalList.map(doc => (
              <PdaTaskListCard
                key={doc.id}
                code={doc.disposalNo}
                title="呆滞库存报废"
                meta={[doc.warehouseName, `${doc.items.length} 种商品`].join(' · ')}
                remark={doc.remark}
                badges={<SoftStatusLabel label="已批准待报废" tone="danger" />}
                actionLabel={canExecuteDisposal ? '扫码报废 →' : '查看进度 →'}
                progress={{
                  summary: doc.items.map(it => `${it.productName} ×${formatQty(it.quantity)}${it.unit}`).slice(0, 2).join('；'),
                }}
                time={doc.approvedAt || doc.createdAt}
                onClick={() => openDisposalOrder(doc)}
              />
            ))
          )
        )}

        {!initialError && nextPageError && (
          <div role="alert" className="rounded-2xl border border-destructive/35 bg-destructive/10 px-3.5 py-3 flex items-center justify-between gap-3 text-xs text-destructive-ink">
            <span className="min-w-0">下一页加载失败，已保留当前 {activeCount} 张待办单</span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={activeQuery.isFetchingNextPage}
              onClick={() => { void activeQuery.fetchNextPage() }}
            >
              {activeQuery.isFetchingNextPage ? '加载中…' : '重试下一页'}
            </Button>
          </div>
        )}

        {!initialError && !nextPageError && activeQuery.hasNextPage && (
          <Button
            type="button"
            variant="outline"
            size="pda"
            className="w-full"
            disabled={activeQuery.isFetchingNextPage}
            onClick={() => { void activeQuery.fetchNextPage() }}
          >
            {activeQuery.isFetchingNextPage ? '加载中…' : `加载更多（已显示 ${activeCount} / 共 ${activeTotal}）`}
          </Button>
        )}
      </div>
    </div>
  )
}
