/**
 * PDA 按商品拣货明细页
 * 路由：/pda/picking/sku/:productId
 *
 * 从「拣货任务 → 商品列表」点击商品进入：
 * 展示该商品在当前待拣池中涉及的全部订单明细，支持跨订单连续扫码拣货，
 * 推荐库位默认收起（点击再展开），扫码时按当前选中的订单行落账并自动顺延下一单。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { CheckCircle2, CircleCheck } from 'lucide-react'
import {
  getMySkuPickDetailApi,
  readyToShipApi,
  startPickingApi,
  type PdaSkuPickLine,
  type TaskStatus,
} from '@/api/warehouse-tasks'
import { getContainerByBarcodeApi } from '@/api/inventory'
import PdaHeader, { PdaRefreshButton } from '@/components/pda/PdaHeader'
import PdaCard from '@/components/pda/PdaCard'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaScanner, { type PdaScanOutcome, type PdaScanResolution } from '@/components/pda/PdaScanner'
import PdaFlash from '@/components/pda/PdaFlash'
import PdaManualPrintButton from '@/components/pda/PdaManualPrintButton'
import PdaProductIdentity from '@/components/pda/PdaProductIdentity'
import PdaCriticalActionNotice from '@/components/pda/PdaCriticalActionNotice'
import PdaDoneView from '@/components/pda/PdaDoneView'
import PdaLocationSuggestions from '@/components/pda/PdaLocationSuggestions'
import PdaShortageDialog, { PdaShortageButton } from '@/components/pda/PdaShortageDialog'
import { PdaLoading, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { Button } from '@/components/ui/button'
import { useOfflineScan } from '@/hooks/useOfflineScan'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import { usePdaWriteAccess } from '@/hooks/usePdaWriteAccess'
import { PERMISSIONS } from '@/lib/permission-codes'
import { useCriticalPdaAction } from '@/hooks/useCriticalPdaAction'
import PreviousSkuShortages from '@/components/pda/PreviousSkuShortages'
import { useShortageReport } from '@/components/pda/useShortageReport'
import { usePickRescanNotice } from '@/components/pda/usePickRescanNotice'
import { qty as formatQty } from '@/lib/format'
import { roundQuantity } from '@/lib/qtyStep'
import { parseBarcode } from '@/utils/barcode'
import { formatPdaActionError, formatPdaErrorMessage, PDA_INVENTORY_NOT_FOUND } from '@/utils/displayFormatters'
import { WT_STATUS, WT_STATUS_NAME } from '@/constants/warehouseTaskStatus'

interface PickScanResult {
  id: number
  picked?: {
    barcode: string
    qty: number
    source_remaining_after?: number
    print: { queued: boolean; awaitingPrint?: boolean; unprintable: boolean; jobId?: number | null; reason: string | null } | null
  }
}

interface PendingReadyTask {
  taskId: number
  taskNo: string
  orderLabel: string
  reason?: string
}

function extractAwaitingPrintJobIds(e: unknown): number[] {
  const errObj = e as {
    data?: { awaitingPrintJobIds?: unknown }
    response?: { data?: { data?: { awaitingPrintJobIds?: unknown }; awaitingPrintJobIds?: unknown } }
  } | null
  const raw = errObj?.data?.awaitingPrintJobIds
    ?? errObj?.response?.data?.data?.awaitingPrintJobIds
    ?? errObj?.response?.data?.awaitingPrintJobIds
  return Array.isArray(raw) ? raw.map(Number).filter(n => Number.isSafeInteger(n) && n > 0) : []
}

interface LinePickBanner {
  qty: number
  isPlasticBox: boolean
  barcode?: string
  sourceRemainingAfter?: number
  printTip?: string
}

interface HeldCompletedLine {
  line: PdaSkuPickLine
  anchorIndex: number
  banner: LinePickBanner
  exiting: boolean
}

const COMPLETED_EXIT_MS = 320

function OrderPickRow({
  line,
  unit,
  active,
  recentPick,
  hasOtherPending,
  onSelect,
}: {
  line: PdaSkuPickLine
  unit: string
  active: boolean
  recentPick?: LinePickBanner
  hasOtherPending?: boolean
  onSelect: () => void
}) {
  const done = line.remaining <= 0
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={active}
      className={`block min-h-[58px] w-full px-3.5 py-2.5 text-left transition-colors duration-200 motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${
        done
          ? 'bg-success/10'
          : active
            ? 'bg-primary/5'
            : 'bg-card hover:bg-muted/30 active:bg-muted/50'
      }`}
    >
      <div className="flex items-center justify-between gap-3">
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
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-mono text-sm font-semibold text-foreground [overflow-wrap:anywhere]">
                {line.saleOrderNo ? `销售单 ${line.saleOrderNo}` : line.taskNo}
              </span>
              {line.priority === 1 && <SoftStatusLabel label="加急" tone="danger" />}
              {line.shortagePending && <SoftStatusLabel label="已报缺" tone="warning" />}
            </div>
            <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
              {[line.taskNo, line.customerName, line.warehouseName].filter(Boolean).join(' · ')}
            </p>
          </div>
        </div>

        <div className="shrink-0 text-right tabular-nums">
          <span
            className={`inline-block rounded-md px-2 py-0.5 text-xs font-semibold ${
              done
                ? 'bg-success/15 text-success-ink'
                : active
                  ? 'bg-primary text-primary-foreground'
                  : 'bg-primary/10 text-info-ink'
            }`}
          >
            {done ? '已拣齐' : `余 ${formatQty(line.remaining)} ${unit}`}
          </span>
          <p className="mt-0.5 text-xs text-muted-foreground">
            已拣 {formatQty(line.pickedQty)} / {formatQty(line.requiredQty)}
          </p>
        </div>
      </div>

      {recentPick && (
        <div
          className={`mt-2 flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-xs tabular-nums ${
            done
              ? 'border-success/30 bg-card/90'
              : 'border-primary/25 bg-primary/10'
          }`}
        >
          <div className="min-w-0">
            <span className={`font-semibold ${done ? 'text-success-ink' : 'text-primary'}`}>
              本次取货 <strong className="text-base font-black leading-none">{formatQty(recentPick.qty)}</strong> {unit}
            </span>
            {recentPick.barcode && (
              <p className="mt-0.5 font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {recentPick.isPlasticBox ? `取货码 ${recentPick.barcode}` : `箱码 ${recentPick.barcode}`}
                {recentPick.sourceRemainingAfter != null ? ` · 原盒余 ${formatQty(recentPick.sourceRemainingAfter)}` : ''}
                {recentPick.printTip ? ` · ${recentPick.printTip}` : ''}
              </p>
            )}
          </div>
          {done && hasOtherPending && (
            <span className="shrink-0 text-xs text-muted-foreground">点其他行收起</span>
          )}
        </div>
      )}
    </button>
  )
}

export default function PdaPickingSkuPage() {
  const navigate = useNavigate()
  const { productId: rawProductId } = useParams<{ productId: string }>()
  const productId = Number(rawProductId) || 0
  const qc = useQueryClient()
  const isOnline = useNetworkStatus() === 'online'
  const canPick = usePdaWriteAccess(PERMISSIONS.WAREHOUSE_TASK_PICK)
  const { flash, ok, err, warn, clear } = usePdaFeedback()
  const onLogFailure = useCallback((error: unknown) => {
    err(formatPdaActionError(error, '扫码日志保存失败，请稍后重试'))
  }, [err])
  const { submitScan, logError } = useOfflineScan(onLogFailure)

  const [selectedItemId, setSelectedItemId] = useState<number | null>(null)
  const [recentPickByItem, setRecentPickByItem] = useState<Record<number, LinePickBanner>>({})
  const [heldCompleted, setHeldCompleted] = useState<Record<number, HeldCompletedLine>>({})
  const [scanning, setScanning] = useState(false)
  const [scanResolution, setScanResolution] = useState<PdaScanResolution | null>(null)
  const [pendingScan, setPendingScan] = useState<{ requestKey: string; action: 'pick' | 'ready' } | null>(null)
  const [wholeCaseSplitHint, setWholeCaseSplitHint] = useState<{ barcode: string; message: string } | null>(null)
  const [lastPickedReceipt, setLastPickedReceipt] = useState<{
    barcode: string
    qty: number
    isPlasticBox: boolean
    orderLabel?: string
    sourceRemainingAfter?: number
    printTip?: string
    printJobId?: number | null
  } | null>(null)
  const [pendingPrintJobs, setPendingPrintJobs] = useState<Array<{ jobId: number; barcode?: string; qty?: number; orderLabel?: string }>>([])
  const [pendingReadyTasks, setPendingReadyTasks] = useState<PendingReadyTask[]>([])
  const mergePendingPrintJobIds = useCallback((ids: number[], meta?: { barcode?: string; qty?: number; orderLabel?: string }) => {
    const valid = ids.map(Number).filter(n => Number.isSafeInteger(n) && n > 0)
    if (!valid.length) return
    setPendingPrintJobs(prev => {
      const seen = new Set(prev.map(p => p.jobId))
      const additions = valid.filter(id => !seen.has(id)).map(jobId => ({
        jobId,
        barcode: meta?.barcode,
        qty: meta?.qty,
        orderLabel: meta?.orderLabel,
      }))
      return additions.length ? [...prev, ...additions] : prev
    })
  }, [])
  const addPendingReadyTask = useCallback((entry: PendingReadyTask) => {
    setPendingReadyTasks(prev => {
      const idx = prev.findIndex(t => t.taskId === entry.taskId)
      if (idx >= 0) {
        const copy = [...prev]
        copy[idx] = entry
        return copy
      }
      return [...prev, entry]
    })
  }, [])
  const removePendingReadyTask = useCallback((taskId: number) => {
    setPendingReadyTasks(prev => prev.filter(t => t.taskId !== taskId))
  }, [])
  const [shortageDraft, setShortageDraft] = useState<{ productId: number; line: PdaSkuPickLine } | null>(null)
  const shortageLine = shortageDraft?.productId === productId ? shortageDraft.line : null
  const [shortageReason, setShortageReason] = useState<'missing' | 'damaged' | 'not_found'>('missing')
  const [shortageRemark, setShortageRemark] = useState('')
  const lastScanRef = useRef<{ barcode: string; time: number } | null>(null)
  const scanInFlight = useRef(false)
  const exitTimersRef = useRef<Map<number, number>>(new Map())

  const clearExitTimers = useCallback(() => {
    for (const timer of exitTimersRef.current.values()) {
      window.clearTimeout(timer)
    }
    exitTimersRef.current.clear()
  }, [])

  useEffect(() => {
    clearExitTimers()
    setSelectedItemId(null)
    setRecentPickByItem({})
    setHeldCompleted({})
    setLastPickedReceipt(null)
    setPendingPrintJobs([])
    setPendingReadyTasks([])
    return clearExitTimers
  }, [productId, clearExitTimers])

  const dismissHeldCompleted = useCallback(() => {
    setHeldCompleted((prev) => {
      const entries = Object.entries(prev)
      if (!entries.length) return prev
      let changed = false
      const next: Record<number, HeldCompletedLine> = { ...prev }
      for (const [rawId, entry] of entries) {
        const itemId = Number(rawId)
        if (!entry.exiting) {
          changed = true
          next[itemId] = { ...entry, exiting: true }
          if (!exitTimersRef.current.has(itemId)) {
            const timer = window.setTimeout(() => {
              exitTimersRef.current.delete(itemId)
              setHeldCompleted((curr) => {
                if (!(itemId in curr)) return curr
                const copy = { ...curr }
                delete copy[itemId]
                return copy
              })
              setRecentPickByItem((curr) => {
                if (!(itemId in curr)) return curr
                const copy = { ...curr }
                delete copy[itemId]
                return copy
              })
            }, COMPLETED_EXIT_MS)
            exitTimersRef.current.set(itemId, timer)
          }
        }
      }
      return changed ? next : prev
    })
  }, [])

  const { data: detail, isLoading, isFetching, isError, refetch } = useQuery({
    queryKey: ['pda-sku-pick-detail', productId],
    queryFn: () => getMySkuPickDetailApi(productId),
    enabled: productId > 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    refetchInterval: isOnline && productId > 0 ? 5_000 : false,
  })

  const lines = useMemo(() => detail?.lines ?? [], [detail])
  const pendingLines = useMemo(() => lines.filter(l => l.remaining > 0), [lines])
  const hasActiveHeldCompleted = useMemo(
    () => Object.values(heldCompleted).some(h => !h.exiting),
    [heldCompleted],
  )
  const activeLine = useMemo(() => {
    if (!pendingLines.length) return null
    return pendingLines.find(l => l.itemId === selectedItemId) ?? pendingLines[0]
  }, [pendingLines, selectedItemId])

  const displayEntries = useMemo(() => {
    const entries: Array<{
      line: PdaSkuPickLine
      recentPick?: LinePickBanner
      exiting: boolean
    }> = pendingLines.map(line => ({
      line,
      recentPick: recentPickByItem[line.itemId],
      exiting: false,
    }))
    const heldList = Object.values(heldCompleted)
      .filter(h => !pendingLines.some(p => p.itemId === h.line.itemId))
      .sort((a, b) => a.anchorIndex - b.anchorIndex)
    for (const h of heldList) {
      const idx = Math.min(Math.max(0, h.anchorIndex), entries.length)
      entries.splice(idx, 0, {
        line: h.line,
        recentPick: h.banner,
        exiting: h.exiting,
      })
    }
    return entries
  }, [pendingLines, heldCompleted, recentPickByItem])

  const activeTaskId = activeLine?.taskId ?? 0

  const invalidatePickingQueries = useCallback(async (taskId?: number) => {
    await qc.invalidateQueries({ queryKey: ['pda-sku-pick-detail', productId] })
    await qc.invalidateQueries({ queryKey: ['pda-my-task-sku-summary'] })
    await qc.invalidateQueries({ queryKey: ['pda-my-tasks'] })
    if (taskId) {
      await qc.invalidateQueries({ queryKey: ['pda-task', taskId] })
      await qc.invalidateQueries({ queryKey: ['pda-suggestions', taskId] })
    }
    await qc.invalidateQueries({ queryKey: ['pda-check-tasks'] })
    await qc.invalidateQueries({ queryKey: ['pda-pack-tasks'] })
  }, [productId, qc])

  const shortageOptions = {
    taskId: shortageLine?.taskId ?? activeTaskId, taskNo: shortageLine?.taskNo ?? activeLine?.taskNo,
    skuProductId: productId, canPick, ok, err, flash, clearFlash: clear, refresh: invalidatePickingQueries,
  }
  const shortage = useShortageReport(shortageOptions)
  const shortageNotice = <>{shortage.notice}<PreviousSkuShortages {...shortageOptions} /></>

  const notifyPickResult = useCallback((
    picked: { barcode: string; qty: number; source_remaining_after?: number; print: { queued: boolean; awaitingPrint?: boolean; unprintable: boolean; jobId?: number | null; reason: string | null } | null },
    orderLabel?: string,
    qty?: number,
  ) => {
    const amount = picked.qty ?? qty
    const remainTip = picked.source_remaining_after != null && Number.isFinite(Number(picked.source_remaining_after))
      ? `（原盒余 ${formatQty(Number(picked.source_remaining_after))}）`
      : ''
    let tip = ''
    let printLabel = ''
    if (picked.print) {
      if (picked.print.awaitingPrint) {
        tip = '，请点击下方「打印取货标」出纸'
        printLabel = '待手动打印'
      } else if (picked.print.queued) {
        tip = '，取货标签已排队'
        printLabel = '取货标签已排队'
      } else if (picked.print.unprintable) {
        const rawReason = String(picked.print.reason || '')
        const why = /label render failed/i.test(rawReason)
          ? '标签渲染失败'
          : (/pick_label source missing/i.test(rawReason) ? '取货记录缺失' : '无可用打印机')
        tip = `；${why}，标签未打印（可在打印记录页补打）`
        printLabel = `${why}，标签未打印`
      }
    }
    if (picked.print?.jobId && picked.print.awaitingPrint) {
      mergePendingPrintJobIds([picked.print.jobId], { barcode: picked.barcode, qty: amount, orderLabel })
    }
    setLastPickedReceipt({
      barcode: picked.barcode,
      qty: amount,
      isPlasticBox: true,
      orderLabel,
      sourceRemainingAfter: picked.source_remaining_after != null && Number.isFinite(Number(picked.source_remaining_after))
        ? Number(picked.source_remaining_after)
        : undefined,
      printTip: printLabel || undefined,
      printJobId: picked.print?.jobId ?? null,
    })
    ok(`已取${orderLabel ? ` ${orderLabel}` : ''} ×${amount}，取货码 ${picked.barcode}${remainTip}${tip}`)
    return {
      qty: amount,
      isPlasticBox: true,
      barcode: picked.barcode,
      sourceRemainingAfter: picked.source_remaining_after != null && Number.isFinite(Number(picked.source_remaining_after))
        ? Number(picked.source_remaining_after)
        : undefined,
      printTip: printLabel || undefined,
    } satisfies LinePickBanner
  }, [ok, mergePendingPrintJobIds])

  const pickAction = useCriticalPdaAction<PickScanResult>({
    action: `warehouse.pick-scan.${activeTaskId}`,
    requestAction: 'scan-log.pick',
    label: activeLine ? `按商品拣货 ${activeLine.taskNo}` : '按商品拣货',
    onConfirmed: async (data, ctx) => {
      if (ctx.recovered) setScanResolution({ requestKey: ctx.requestKey, outcome: 'accepted' })
      await invalidatePickingQueries(activeTaskId)
      if (ctx.recovered && data?.picked) notifyPickResult(data.picked)
    },
  })

  const readyAction = useCriticalPdaAction<{ taskId: number; status?: TaskStatus }>({
    action: 'warehouse.ready',
    requestAction: 'warehouse.ready-to-ship',
    label: '完成拣货',
    retryExecutor: (record, requestKey, config) => {
      const targetTaskId = Number(record.metadata?.taskId)
      if (!Number.isSafeInteger(targetTaskId) || targetTaskId <= 0) {
        throw new Error('原完成拣货任务编号缺失，请刷新后重试')
      }
      return readyToShipApi(targetTaskId, requestKey, config).then(result => result ?? { taskId: targetTaskId })
    },
    onConfirmed: async (data, ctx) => {
      if (ctx.recovered) setScanResolution({ requestKey: ctx.requestKey, outcome: 'accepted' })
      const confirmedTaskId = Number(data?.taskId) || activeTaskId
      if (confirmedTaskId > 0) removePendingReadyTask(confirmedTaskId)
      await invalidatePickingQueries(confirmedTaskId)
    },
  })

  const noticeAction =
    pickAction.pendingRecord ? pickAction
      : readyAction.pendingRecord ? readyAction
        : pickAction.phase !== 'idle' || pickAction.lastErrorMessage ? pickAction
          : readyAction.phase !== 'idle' || readyAction.lastErrorMessage ? readyAction
            : null

  const rescan = usePickRescanNotice(canPick ? productId : 0, canPick && !!activeLine,
    scanning, isLoading || isError || pickAction.submitBlocked || readyAction.submitBlocked)

  async function handleScan(barcode: string): Promise<PdaScanOutcome> {
    const b = barcode.trim()
    if (!b || !detail || !activeLine || scanInFlight.current) return 'ignored'
    if (pickAction.submitBlocked || readyAction.submitBlocked) {
      err(pickAction.blockedReason || readyAction.blockedReason || '当前有待确认操作或网络中断，请先处理后再继续')
      return 'ignored'
    }
    if (parseBarcode(b).type !== 'container') {
      err(PDA_INVENTORY_NOT_FOUND)
      logError({ taskId: activeLine.taskId, barcode: b, reason: `条码格式无效：${b}` })
      return 'rejected'
    }

    const now = Date.now()
    if (lastScanRef.current?.barcode === b && now - lastScanRef.current.time < 1000) {
      err('重复扫码，请稍候')
      return 'rejected'
    }
    lastScanRef.current = { barcode: b, time: now }

    scanInFlight.current = true
    const confirmPick = rescan.begin()
    setScanning(true)
    const targetLine = activeLine
    const orderLabel = targetLine.saleOrderNo || targetLine.taskNo
    try {
      // 兼容旧版 PENDING(1) 任务：扫码前先切入 PICKING(2)
      if (targetLine.status === WT_STATUS.PENDING) {
        await startPickingApi(targetLine.taskId)
      }

      const matchedSuggestion = targetLine.suggestions.find(s => s.barcode === b)
      let containerId: number
      let remainingQty: number
      let locationCode: string | undefined
      let isPlasticBox = /^B/i.test(b)

      if (matchedSuggestion) {
        containerId = matchedSuggestion.containerId
        remainingQty = matchedSuggestion.remainingQty
        locationCode = matchedSuggestion.locationCode ?? undefined
        isPlasticBox = matchedSuggestion.containerKind === 'plastic_box' || isPlasticBox
      } else {
        const c = await getContainerByBarcodeApi(b, { skipGlobalError: true })
        if (Number(c.productId) !== detail.productId) {
          err(formatPdaErrorMessage(`该条码不是当前商品 ${detail.productCode}，请核对实物后再扫`))
          return 'rejected'
        }
        containerId = c.containerId
        remainingQty = c.remainingQty
        locationCode = c.locationCode ?? undefined
        isPlasticBox = c.containerKind === 'plastic_box' || isPlasticBox
      }

      if (targetLine.taskType !== 'sale_return_out' && !isPlasticBox && remainingQty > targetLine.remaining) {
        const msg = `普通大箱不可直接散拣（箱内余量 ${formatQty(remainingQty)}，本次需拣 ${formatQty(targetLine.remaining)}），请先拆成小箱或补货入散件盒后再扫码拣货`
        setWholeCaseSplitHint({ barcode: b, message: msg })
        pickAction.clearError()
        err(msg)
        logError({ taskId: targetLine.taskId, barcode: b, reason: msg })
        return 'rejected'
      }

      const addQty = roundQuantity(Math.min(remainingQty || 1, targetLine.remaining))
      if (targetLine.allowDecimalQty === false && !Number.isSafeInteger(addQty)) {
        err('原出货任务要求整数数量，请核对库存条码')
        return 'rejected'
      }

      const mode = isPlasticBox && addQty < (remainingQty || 0) ? '散件' : '整件'
      const scanResult = await pickAction.run((requestKey, config) =>
        config
          ? submitScan<PickScanResult>({
            taskId: targetLine.taskId,
            itemId: targetLine.itemId,
            containerId,
            barcode: b,
            productId: detail.productId,
            qty: addQty,
            scanMode: mode,
            locationCode,
          }, requestKey, config)
          : submitScan<PickScanResult>({
            taskId: targetLine.taskId,
            itemId: targetLine.itemId,
            containerId,
            barcode: b,
            productId: detail.productId,
            qty: addQty,
            scanMode: mode,
            locationCode,
          }, requestKey),
      )

      if (scanResult.kind === 'pending') {
        setPendingScan({ requestKey: scanResult.requestKey, action: 'pick' })
        warn('网络中断，拣货扫码结果待确认。请先确认结果，避免重复扫描。')
        return { kind: 'pending', requestKey: scanResult.requestKey }
      }

      confirmPick({ order: orderLabel, barcode: b, amount: addQty, picked: scanResult.data?.picked })
      setWholeCaseSplitHint(null)
      dismissHeldCompleted()

      const anchorIndex = Math.max(0, displayEntries.findIndex(e => e.line.itemId === targetLine.itemId))
      let pickBanner: LinePickBanner
      if (scanResult.kind === 'success' && scanResult.data?.picked) {
        const p = scanResult.data.picked
        pickBanner = notifyPickResult({
          barcode: p.barcode,
          qty: p.qty,
          source_remaining_after: p.source_remaining_after,
          print: p.print ?? null,
        }, orderLabel, addQty)
      } else {
        pickBanner = { qty: addQty, isPlasticBox: false, barcode: b }
        setLastPickedReceipt({
          barcode: b,
          qty: addQty,
          isPlasticBox: false,
          orderLabel,
        })
        ok(`已拣 ${orderLabel} · ${detail.productName} ×${formatQty(addQty)}`)
      }
      setRecentPickByItem(prev => ({ ...prev, [targetLine.itemId]: pickBanner }))

      // 若本行本次已全部取完，先暂留原位并高亮展示本次取货数量，等用户点其他行再优雅退出
      const completedThisLine = roundQuantity(targetLine.remaining - addQty) <= 0
      if (completedThisLine) {
        const existingTimer = exitTimersRef.current.get(targetLine.itemId)
        if (existingTimer != null) {
          window.clearTimeout(existingTimer)
          exitTimersRef.current.delete(targetLine.itemId)
        }
        setHeldCompleted(prev => ({
          ...prev,
          [targetLine.itemId]: {
            line: {
              ...targetLine,
              pickedQty: targetLine.requiredQty,
              remaining: 0,
            },
            anchorIndex,
            banner: pickBanner,
            exiting: false,
          },
        }))
        setSelectedItemId(null)
      }

      // 刷新本商品明细：若该订单整单全部商品已拣齐，自动推进该任务进入下一阶段
      const refreshed = await refetch()
      const freshLine = refreshed.data?.lines.find(l => l.itemId === targetLine.itemId)
      if (!completedThisLine && (!freshLine || freshLine.remaining <= 0)) {
        setHeldCompleted(prev => ({
          ...prev,
          [targetLine.itemId]: {
            line: {
              ...targetLine,
              pickedQty: targetLine.requiredQty,
              remaining: 0,
            },
            anchorIndex,
            banner: pickBanner,
            exiting: false,
          },
        }))
        setSelectedItemId(null)
      }
      const taskCompleted = freshLine
        && freshLine.taskTotalRequired > 0
        && freshLine.taskTotalPicked >= freshLine.taskTotalRequired
        && !freshLine.shortagePending

      if (taskCompleted) {
        try {
          const readyResult = await readyAction.run(
            (requestKey, config) =>
              (config ? readyToShipApi(targetLine.taskId, requestKey, config) : readyToShipApi(targetLine.taskId, requestKey))
                .then(result => result ?? { taskId: targetLine.taskId }),
            { taskId: targetLine.taskId, taskNo: targetLine.taskNo, orderLabel },
          )
          if (readyResult.kind === 'pending') {
            setPendingScan({ requestKey: readyResult.requestKey, action: 'ready' })
            addPendingReadyTask({
              taskId: targetLine.taskId,
              taskNo: targetLine.taskNo,
              orderLabel,
              reason: '网络中断，完成拣货结果待确认',
            })
            warn('网络中断，完成拣货的结果待确认。请先核对原任务状态。')
            return { kind: 'pending', requestKey: readyResult.requestKey }
          }
          removePendingReadyTask(targetLine.taskId)
          const nextStatus = readyResult.data?.status
          const statusText = nextStatus && WT_STATUS_NAME[nextStatus] ? `，已进入「${WT_STATUS_NAME[nextStatus]}」` : ''
          ok(`订单 ${orderLabel} 整单已拣齐${statusText}`)
          await refetch()
        } catch (readyErr: unknown) {
          const rObj = readyErr as { code?: string; response?: { data?: { code?: string } } } | null
          const rCode = rObj?.response?.data?.code || rObj?.code || ''
          if (rCode === 'PICK_LABELS_AWAITING_PRINT') {
            const ids = extractAwaitingPrintJobIds(readyErr)
            if (ids.length) mergePendingPrintJobIds(ids, { orderLabel })
            readyAction.clearError()
            addPendingReadyTask({
              taskId: targetLine.taskId,
              taskNo: targetLine.taskNo,
              orderLabel,
              reason: '尚有取货标签未打印，请先点击「打印全部取货标」出纸后再推进',
            })
            warn(`订单 ${orderLabel} 尚有取货标未打印，请先打印取货标再点「完成拣货」`)
          } else {
            const reason = formatPdaActionError(readyErr, '推进任务失败，请重试')
            addPendingReadyTask({
              taskId: targetLine.taskId,
              taskNo: targetLine.taskNo,
              orderLabel,
              reason,
            })
            err(`订单 ${orderLabel} 已拣齐但推进失败：${reason}`)
          }
        }
      }

      return 'accepted'
    } catch (e: unknown) {
      const rawMsg = formatPdaActionError(e, '扫码失败，请检查条码或任务状态')
      const errObj = e as { code?: string; response?: { data?: { code?: string } } } | null
      const errCode = errObj?.response?.data?.code || errObj?.code || ''
      if (errCode === 'WHOLE_CASE_PARTIAL_PICK_FORBIDDEN' || rawMsg.includes('普通大箱不可直接散拣')) {
        setWholeCaseSplitHint({ barcode: b, message: rawMsg })
        pickAction.clearError()
      }
      // 扫码冲突或同事已拣完时立即重读最新待拣明细与库存
      void refetch()
      err(rawMsg)
      logError({ taskId: targetLine.taskId, barcode: b, reason: rawMsg })
      return 'rejected'
    } finally {
      scanInFlight.current = false
      setScanning(false)
    }
  }

  const handleRetryReadyTask = useCallback(async (entry: PendingReadyTask) => {
    if (scanInFlight.current || pickAction.submitBlocked || readyAction.submitBlocked) return
    scanInFlight.current = true
    setScanning(true)
    try {
      const readyResult = await readyAction.run(
        (requestKey, config) =>
          (config ? readyToShipApi(entry.taskId, requestKey, config) : readyToShipApi(entry.taskId, requestKey))
            .then(result => result ?? { taskId: entry.taskId }),
        { taskId: entry.taskId, taskNo: entry.taskNo, orderLabel: entry.orderLabel },
      )
      if (readyResult.kind === 'pending') {
        setPendingScan({ requestKey: readyResult.requestKey, action: 'ready' })
        warn('网络中断，完成拣货的结果待确认。请先核对原任务状态。')
        return
      }
      removePendingReadyTask(entry.taskId)
      const nextStatus = readyResult.data?.status
      const statusText = nextStatus && WT_STATUS_NAME[nextStatus] ? `，已进入「${WT_STATUS_NAME[nextStatus]}」` : ''
      ok(`订单 ${entry.orderLabel} 已完成拣货${statusText}`)
      await refetch()
    } catch (e: unknown) {
      const rObj = e as { code?: string; response?: { data?: { code?: string } } } | null
      const rCode = rObj?.response?.data?.code || rObj?.code || ''
      if (rCode === 'PICK_LABELS_AWAITING_PRINT') {
        const ids = extractAwaitingPrintJobIds(e)
        if (ids.length) mergePendingPrintJobIds(ids, { orderLabel: entry.orderLabel })
        readyAction.clearError()
        warn(`订单 ${entry.orderLabel} 尚有取货标未打印，请先点击「打印全部取货标」出纸后再推进`)
        return
      }
      err(formatPdaActionError(e, '完成拣货失败，请重试'))
    } finally {
      scanInFlight.current = false
      setScanning(false)
    }
  }, [err, mergePendingPrintJobIds, ok, pickAction.submitBlocked, readyAction, refetch, removePendingReadyTask, warn])

  const pendingPrintJobIds = useMemo(
    () => [...new Set(pendingPrintJobs.map(p => p.jobId))],
    [pendingPrintJobs],
  )

  const recoveryNotice = (
    <PdaCriticalActionNotice
      blockedReason={noticeAction?.blockedReason ?? null}
      pendingRecord={noticeAction?.pendingRecord}
      confirming={noticeAction?.confirming}
      phase={noticeAction?.phase}
      phaseMessage={noticeAction?.phaseMessage}
      lastErrorMessage={noticeAction?.lastErrorMessage}
      onConfirm={() => {
        const handler = pickAction.pendingRecord ? pickAction : readyAction.pendingRecord ? readyAction : noticeAction
        if (!handler) return
        const requestKey = handler.pendingRecord?.requestKey
        void handler.confirmPending().then((status) => {
          if (!status) return
          if (status.status === 'pending') warn(formatPdaErrorMessage(status.message, '系统还未确认结果，请稍后再查'))
          if (status.status === 'state_unconfirmed') warn(formatPdaErrorMessage(status.message, '任务状态还未确认，请稍后再查'))
          if (status.status === 'not_found') warn(formatPdaErrorMessage(status.message, '未找到上次提交记录；请先刷新后再重试'))
          if (status.status === 'failed') {
            if (requestKey) setScanResolution({ requestKey, outcome: 'rejected' })
            err(formatPdaErrorMessage(status.message, '扫码失败，请检查条码或任务状态'))
          }
        })
      }}
      onRetry={noticeAction?.canRetry ? () => { void noticeAction.retryPending().catch(e => err(formatPdaActionError(e, '重试失败'))) } : undefined}
      onClear={() => {
        if (pickAction.pendingRecord) pickAction.clearPending()
        if (readyAction.pendingRecord) readyAction.clearPending()
      }}
      onDismissError={() => {
        pickAction.clearError()
        readyAction.clearError()
      }}
    />
  )

  // 本商品全部待拣明细均已拣齐，且没有待推进的整单任务或未打印取货标
  if (!isLoading && !isError && detail && pendingLines.length === 0 && pendingReadyTasks.length === 0) {
    return (
      <PdaDoneView
        icon={<CircleCheck className="h-20 w-20 text-success-ink" />}
        title="本商品已全部拣齐！"
        description={`${detail.productCode} · ${detail.productName} 的待拣订单已全部完成，可返回商品列表继续下一商品。`}
        actionText="返回商品列表"
        onAction={() => navigate('/pda/picking')}
      >
        {shortage.flash?.type === 'err' && <PdaFlash flash={shortage.flash} inline />}
        {recoveryNotice}
        {shortageNotice}
        {rescan.notice}
        {(lastPickedReceipt || pendingPrintJobIds.length > 0) && (
          <div className="w-full rounded-2xl border border-primary/30 bg-primary/5 p-3.5 text-left space-y-1.5">
            {lastPickedReceipt && (
              <>
                <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                  <span>{lastPickedReceipt.isPlasticBox ? '本次散件盒取货' : '本次整箱取货'}{lastPickedReceipt.orderLabel ? ` · ${lastPickedReceipt.orderLabel}` : ''}</span>
                  {lastPickedReceipt.printTip && <span className="text-primary">{lastPickedReceipt.printTip}</span>}
                </div>
                <div className="flex items-baseline justify-between gap-2 tabular-nums">
                  <span className="text-base font-semibold text-primary">
                    本次取货 <strong className="text-2xl font-black">{formatQty(lastPickedReceipt.qty)}</strong> {detail.unit}
                  </span>
                  <span className="font-mono text-sm font-semibold text-foreground">{lastPickedReceipt.barcode}</span>
                </div>
                {lastPickedReceipt.sourceRemainingAfter != null && (
                  <p className="text-xs tabular-nums text-muted-foreground">
                    原散件盒剩余 {formatQty(lastPickedReceipt.sourceRemainingAfter)} {detail.unit}
                  </p>
                )}
              </>
            )}
            {pendingPrintJobIds.length > 0 ? (
              <PdaManualPrintButton
                compact
                jobIds={pendingPrintJobIds}
                label="打印全部取货标"
                className="pt-1"
                onPrinted={() => setPendingPrintJobs([])}
              />
            ) : null}
          </div>
        )}
      </PdaDoneView>
    )
  }

  const busy = scanning || pickAction.submitBlocked || readyAction.submitBlocked

  return (
    <div className="pda-h-viewport flex flex-col bg-background">
      <PdaHeader
        title={detail?.productCode ?? '按商品拣货'}
        subtitle={detail?.productName}
        backLabel="← 拣货列表"
        onBack={() => navigate('/pda/picking')}
        progress={detail && detail.totalRequired > 0 ? {
          current: detail.totalPicked,
          total: detail.totalRequired,
          label: '本商品拣货进度',
        } : undefined}
        right={<PdaRefreshButton loading={isFetching} onRefresh={() => { void refetch() }} />}
      />
      <PdaFlash flash={shortage.flash} />

      <div role="region" aria-label="取货信息和待拣订单" className="min-h-0 flex-1 overflow-y-auto scroll-py-2">
        <div className="mx-auto max-w-md px-4 py-3.5 space-y-3.5">
          {recoveryNotice}
          {shortageNotice}
          {pendingPrintJobIds.length > 0 ? (
            <div className="rounded-2xl border border-primary/30 bg-primary/5 p-3 space-y-2">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-semibold text-foreground">
                  待打印取货标（共 {pendingPrintJobIds.length} 张）
                  {lastPickedReceipt ? ` · 最新 ${lastPickedReceipt.barcode}（×${formatQty(lastPickedReceipt.qty)}）` : ''}
                </span>
              </div>
              <PdaManualPrintButton
                compact
                jobIds={pendingPrintJobIds}
                label="打印全部取货标"
                onPrinted={() => setPendingPrintJobs([])}
              />
            </div>
          ) : null}
          {pendingReadyTasks.length > 0 && (
            <div role="alert" className="rounded-2xl border border-warning/40 bg-warning/10 p-3.5 space-y-2.5 text-xs">
              <p className="font-semibold text-warning-ink">
                以下 {pendingReadyTasks.length} 个订单已拣齐，请先完成推进再离开：
              </p>
              <div className="space-y-2">
                {pendingReadyTasks.map(entry => (
                  <div key={entry.taskId} className="flex items-center justify-between gap-2 rounded-xl bg-background/80 px-3 py-2">
                    <div className="min-w-0">
                      <p className="font-mono font-semibold text-foreground [overflow-wrap:anywhere]">{entry.orderLabel}</p>
                      {entry.reason && <p className="mt-0.5 text-muted-foreground">{entry.reason}</p>}
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      disabled={busy}
                      onClick={() => { void handleRetryReadyTask(entry) }}
                      className="shrink-0"
                    >
                      完成拣货
                    </Button>
                  </div>
                ))}
              </div>
            </div>
          )}
          {wholeCaseSplitHint && (
            <div role="alert" className="rounded-xl border border-destructive/30 bg-destructive/10 px-3.5 py-3 text-xs leading-5 text-destructive-ink space-y-2">
              <div className="font-semibold">普通大箱不可直接散拣（条码 {wholeCaseSplitHint.barcode}）</div>
              <div>{wholeCaseSplitHint.message}</div>
              <div className="flex flex-wrap gap-2 pt-0.5">
                <Button size="sm" variant="outline" onClick={() => navigate('/pda/split?target=cases')}>去拆箱</Button>
                <Button size="sm" variant="outline" onClick={() => navigate('/pda/fill')}>去补散件盒</Button>
                <Button size="sm" variant="ghost" onClick={() => setWholeCaseSplitHint(null)}>知道了</Button>
              </div>
            </div>
          )}

          {isLoading && <PdaLoading className="h-32" />}
          {isError && <PdaQueryError onRetry={() => { void refetch() }} />}

          {!isLoading && !isError && detail && (
            <>
              {/* 商品摘要与折叠推荐库位（默认关闭） */}
              <PdaCard className="space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <PdaProductIdentity code={detail.productCode} name={detail.productName} view="detail" />
                    {(detail.articleNumber || detail.spec || detail.color) && (
                      <p className="mt-1 text-xs text-muted-foreground whitespace-normal [overflow-wrap:anywhere]">
                        {[detail.articleNumber, detail.spec, detail.color].filter(Boolean).join(' / ')}
                      </p>
                    )}
                  </div>
                  <div className="shrink-0 rounded-xl bg-primary/10 px-2.5 py-1.5 text-right tabular-nums">
                    <p className="text-xs font-medium text-info-ink">还需拣</p>
                    <p className="text-xl font-black leading-tight text-info-ink">
                      {formatQty(detail.totalRemaining)}
                      <span className="ml-0.5 text-xs font-semibold">{detail.unit}</span>
                    </p>
                  </div>
                </div>

                {activeLine && activeLine.suggestions.length === 0 && activeLine.blockedByTasks.length > 0 && (
                  <div role="status" className="rounded-xl border border-warning/40 bg-warning/5 px-3 py-2 text-xs text-foreground">
                    <p className="font-medium">
                      当前无可拣库存条码：同仓库存正由 {activeLine.blockedByTasks.map(t => t.taskNo).join('、')} 占用。
                    </p>
                    <p className="mt-1 text-muted-foreground">请等待对应任务完成或逆向归还后刷新，勿重复扫码同箱。</p>
                  </div>
                )}

                {activeLine && activeLine.pickPlanSummary && activeLine.pickPlanSummary.unmatchedQty > 0 && activeLine.pickPlanSummary.oversizedCaseCount > 0 && (
                  <div role="status" className="rounded-xl border border-warning/40 bg-warning/5 px-3 py-2.5 text-xs text-foreground space-y-2">
                    <p className="font-medium">
                      本单还差 {formatQty(activeLine.pickPlanSummary.unmatchedQty)} {detail.unit} 暂无可直拣小箱或散件盒（同仓有 {activeLine.pickPlanSummary.oversizedCaseCount} 个更大整箱{activeLine.pickPlanSummary.minOversizedCaseQty != null ? `，最小余量 ${formatQty(activeLine.pickPlanSummary.minOversizedCaseQty)}` : ''}）。
                    </p>
                    {canPick && (
                      <div className="flex flex-wrap gap-2">
                        <Button size="sm" variant="outline" onClick={() => navigate('/pda/split?target=cases')}>去拆箱</Button>
                        <Button size="sm" variant="outline" onClick={() => navigate('/pda/fill')}>去补散件盒</Button>
                      </div>
                    )}
                  </div>
                )}

                {activeLine && (
                  <div className="space-y-2 border-t border-border/60 pt-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-muted-foreground">取货信息</span>
                      {canPick && (
                        <PdaShortageButton
                          disabled={busy || shortage.blocked}
                          onClick={() => {
                            setShortageDraft({ productId, line: activeLine })
                            setShortageReason('missing')
                            setShortageRemark('')
                          }}
                        />
                      )}
                    </div>
                    <PdaLocationSuggestions
                      locationSummaries={activeLine.locationSummaries}
                      suggestions={activeLine.suggestions}
                      remaining={activeLine.remaining}
                      unit={detail.unit}
                      hideEmptyHint={activeLine.blockedByTasks.length > 0}
                    />
                  </div>
                )}
              </PdaCard>

              {/* 按商品聚合的待拣订单明细 */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between px-1">
                  <p className="text-xs font-semibold text-muted-foreground">待拣订单明细</p>
                  <span className="text-xs tabular-nums text-muted-foreground">
                    剩余 {pendingLines.length} 单待拣
                  </span>
                </div>
                <div className="overflow-hidden rounded-2xl border border-border bg-card">
                  {displayEntries.map(({ line, recentPick, exiting }, idx) => {
                    const isLast = idx === displayEntries.length - 1
                    const isRowActive = !hasActiveHeldCompleted && activeLine?.itemId === line.itemId
                    return (
                      <div
                        key={line.itemId}
                        data-exiting={exiting ? 'true' : undefined}
                        className={`grid transition-[grid-template-rows,opacity,transform] duration-300 ease-out motion-reduce:transition-none ${
                          exiting
                            ? 'grid-rows-[0fr] opacity-0 -translate-y-1 pointer-events-none'
                            : 'grid-rows-[1fr] opacity-100 translate-y-0'
                        }`}
                      >
                        <div className={`overflow-hidden ${isLast ? '' : 'border-b border-border/60'}`}>
                          <OrderPickRow
                            line={line}
                            unit={detail.unit}
                            active={isRowActive}
                            recentPick={recentPick}
                            hasOtherPending={pendingLines.length > 0}
                            onSelect={() => {
                              if (line.remaining <= 0) {
                                warn(`${line.saleOrderNo || line.taskNo} 的本商品已拣齐，请点击其他待拣订单继续`)
                                return
                              }
                              dismissHeldCompleted()
                              setRecentPickByItem(prev => (line.itemId in prev ? { [line.itemId]: prev[line.itemId] } : {}))
                              setSelectedItemId(line.itemId)
                            }}
                          />
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            </>
          )}
        </div>
      </div>

      {canPick ? (
        <PdaBottomBar>
          {rescan.notice}
          {activeLine && detail && (
            <div className="flex items-center justify-between gap-2 text-xs tabular-nums">
              <span className="min-w-0 text-muted-foreground [overflow-wrap:anywhere]">
                {activeLine.priority === 1 && (
                  <span className="mr-1 inline-block rounded bg-destructive/15 px-1.5 py-0.5 font-semibold text-destructive-ink">加急</span>
                )}
                {hasActiveHeldCompleted ? '下一待拣：' : '当前扫入：'}<strong className="font-semibold text-foreground">{activeLine.saleOrderNo || activeLine.taskNo}</strong>
                {activeLine.customerName ? ` · ${activeLine.customerName}` : ''}
              </span>
              <span className="shrink-0 font-semibold text-primary">
                余 {formatQty(activeLine.remaining)} {detail.unit}
              </span>
            </div>
          )}
          <PdaScanner
            onScan={handleScan}
            onBusyContainerScan={rescan.onBusyScan}
            scanTarget={activeLine ? `${activeLine.warehouseId}:${activeLine.taskId}:${activeLine.itemId}` : undefined}
            onStaleInput={() => warn('订单已切换，请核对后重新扫码或输入')}
            resolution={pendingScan && (pendingScan.action === 'pick' ? pickAction : readyAction).phase === 'failed'
              ? { requestKey: pendingScan.requestKey, outcome: 'rejected' }
              : scanResolution}
            placeholder="扫描库存条码"
            busy={scanning}
            disabled={isLoading || isError || !activeLine || busy}
            onDuplicate={() => err('重复扫码，请稍候')}
          />
        </PdaBottomBar>
      ) : (
        <div className="mx-auto w-full max-w-md px-4 pb-6">
          <p className="rounded-xl border border-border bg-muted/40 px-3 py-2 text-center text-xs text-muted-foreground">
            当前为同仓只读查看模式，具备拣货权限的仓员可扫码拣货。
          </p>
        </div>
      )}

      {shortageLine && detail && canPick && !shortage.awaiting && detail.productId === productId && (
        <PdaShortageDialog
          idPrefix="pda-sku-shortage"
          orderNo={shortageLine.saleOrderNo || shortageLine.taskNo}
          productName={detail.productName}
          unit={detail.unit}
          remaining={shortageLine.remaining}
          reason={shortageReason}
          onReasonChange={setShortageReason}
          remark={shortageRemark}
          onRemarkChange={setShortageRemark}
          submitting={shortage.submitting}
          onDismiss={() => setShortageDraft(null)}
          onSubmit={async () => {
            const qtyNum = Number(shortageLine.remaining)
            if (!Number.isFinite(qtyNum) || qtyNum <= 0) {
              err('当前商品已拣齐，无需上报短缺')
              return
            }
            const close = await shortage.submit(detail, {
              itemId: shortageLine.itemId,
              shortageQty: qtyNum,
              reasonType: shortageReason,
              ...(shortageRemark.trim() ? { remark: shortageRemark.trim() } : {}),
            })
            if (close) setShortageDraft(null)
          }}
        />
      )}
    </div>
  )
}
