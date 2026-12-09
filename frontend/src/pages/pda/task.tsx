import { roundQuantity } from '@/lib/qtyStep'
import { qty as formatQty } from '@/lib/format'
import PdaProductIdentity from '@/components/pda/PdaProductIdentity'
/**
 * PDA 扫码执行页 — 商品视角拣货
 * 路由：/pda/task/:id  (独立全屏，不走 AppLayout)
 */
import { CircleCheck } from 'lucide-react'
import { useState, useRef, useCallback } from 'react'
import { parseBarcode } from '@/utils/barcode'
import { useNavigate, useParams } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  getTaskByIdApi, getPickSuggestionsApi,
  readyToShipApi, reportTaskShortageApi,
  type TaskStatus, type WarehouseTask,
} from '@/api/warehouse-tasks'
import { createRequestKey } from '@/lib/requestKey'
import PdaLocationSuggestions from '@/components/pda/PdaLocationSuggestions'
import PdaShortageDialog from '@/components/pda/PdaShortageDialog'
import { getContainerByBarcodeApi } from '@/api/inventory'
import type { PickSuggestionItem } from '@/api/warehouse-tasks'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { Button } from '@/components/ui/button'
import PdaHeader from '@/components/pda/PdaHeader'
import PdaCard from '@/components/pda/PdaCard'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaScanner, { type PdaScanOutcome, type PdaScanResolution } from '@/components/pda/PdaScanner'
import PdaFlash from '@/components/pda/PdaFlash'
import PdaManualPrintButton from '@/components/pda/PdaManualPrintButton'
import { PdaEmptyCard, PdaLoading, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { useOfflineScan } from '@/hooks/useOfflineScan'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { useCriticalPdaAction } from '@/hooks/useCriticalPdaAction'
import PdaCriticalActionNotice from '@/components/pda/PdaCriticalActionNotice'
import PdaDoneView from '@/components/pda/PdaDoneView'
import PdaNextStep from '@/components/pda/PdaNextStep'
import { PERMISSIONS } from '@/lib/permission-codes'
import { WT_STATUS, WT_STATUS_NAME } from '@/constants/warehouseTaskStatus'
import { stateConfirmedMessage, taskReachedStatus } from '@/lib/pdaCriticalState'
import { formatPdaActionError, formatPdaErrorMessage, PDA_INVENTORY_NOT_FOUND } from '@/utils/displayFormatters'

/**
 * 拣货扫码回执：`picked` 在散件盒拆零取货分支出现——新取货码 + 数量 + 原盒余量 + 打印状态。
 * 普通整箱（仅允许整箱拿走，qty === remaining_qty）直接锁原箱，没有该字段。
 */
interface PickScanResult {
  id: number
  picked?: {
    barcode: string
    qty: number
    source_remaining_after?: number
    print: { queued: boolean; awaitingPrint?: boolean; unprintable: boolean; jobId?: number | null; reason: string | null } | null
  }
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

function reachedPostPickStatus(task: WarehouseTask) {
  const next = task.taskType === 'purchase_return' || task.taskType === 'sale_return_out' ? WT_STATUS.SHIPPING : WT_STATUS.SORTING
  return task.status !== WT_STATUS.CANCELLED && taskReachedStatus(task, next)
}

// ─── 子组件：商品拣货卡片 ──────────────────────────────────────────────────────
function ProductCard({ item, onReportShortage, onNavigate, scanning }: {
  item: PickSuggestionItem
  onReportShortage: (item: PickSuggestionItem) => void
  onNavigate: (to: string) => void
  scanning: boolean
}) {
  const done = item.remaining <= 0
  const pct  = item.requiredQty > 0 ? Math.min(100, Math.round(item.pickedQty / item.requiredQty * 100)) : 0

  return (
    <PdaCard done={done}>
      <div className="space-y-2">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <PdaProductIdentity code={item.productCode} name={item.productName} view="detail" />
            {(item.articleNumber || item.spec || item.color) && (
              <p className="text-xs text-muted-foreground whitespace-normal break-words">
                {[item.articleNumber, item.spec, item.color].filter(Boolean).join(' / ')}
              </p>
            )}
          </div>
          {done ? (
            <SoftStatusLabel label="完成" tone="success" className="shrink-0" />
          ) : (
            <div className="shrink-0 rounded-xl bg-primary/10 px-2.5 py-1 text-right tabular-nums">
              <p className="text-xs font-medium text-primary/80">剩余待拣</p>
              <p className="text-xl font-black leading-tight text-primary">
                {formatQty(item.remaining)}
                <span className="ml-0.5 text-xs font-semibold">{item.unit}</span>
              </p>
            </div>
          )}
        </div>
        <div>
          <div className="flex justify-between text-xs tabular-nums text-muted-foreground mb-1">
            <span>已拣 {formatQty(item.pickedQty)}</span><span>共需 {formatQty(item.requiredQty)}</span>
          </div>
          <div className="h-1.5 rounded-full bg-muted">
            <div className={`h-1.5 rounded-full transition-all motion-reduce:transition-none ${done ? 'bg-success' : 'bg-primary'}`}
              style={{ width: `${pct}%` }} />
          </div>
        </div>
        {!done && (
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">取货信息</span>
            <button
              type="button"
              disabled={scanning}
              onClick={() => onReportShortage(item)}
              className="min-h-11 rounded-md px-2 text-xs font-medium text-warning-ink hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
            >
              报缺/破损
            </button>
          </div>
        )}
        {!done && item.suggestions.length === 0 && Boolean(item.blockedByTasks?.length) && (
          <div role="status" className="rounded-md border border-warning/40 bg-warning/5 px-3 py-2 text-xs text-foreground">
            <p className="font-medium">当前无可拣库存条码：同仓库存正由 {item.blockedByTasks!.map(task => task.taskNo).join('、')} 占用。</p>
            <p className="mt-1">请等待对应任务完成或逆向归还后刷新推荐，勿重复扫码同箱。</p>
          </div>
        )}
        {!done && item.pickPlanSummary && item.pickPlanSummary.unmatchedQty > 0 && item.pickPlanSummary.oversizedCaseCount > 0 && (
          <div role="status" className="rounded-xl border border-warning/40 bg-warning/5 px-3 py-2.5 text-xs text-foreground space-y-2">
            <p className="font-medium">
              还差 {formatQty(item.pickPlanSummary.unmatchedQty)} {item.unit} 暂无可直拣小箱或散件盒（同仓有 {item.pickPlanSummary.oversizedCaseCount} 个更大整箱{item.pickPlanSummary.minOversizedCaseQty != null ? `，最小余量 ${formatQty(item.pickPlanSummary.minOversizedCaseQty)}` : ''}）。
            </p>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="outline" onClick={() => onNavigate('/pda/split?target=cases')}>去拆箱</Button>
              <Button size="sm" variant="outline" onClick={() => onNavigate('/pda/fill')}>去补散件盒</Button>
            </div>
          </div>
        )}
        {!done && (
          <PdaLocationSuggestions
            locationSummaries={item.locationSummaries}
            suggestions={item.suggestions}
            remaining={item.remaining}
            unit={item.unit}
            hideEmptyHint={Boolean(item.blockedByTasks?.length)}
          />
        )}
      </div>
    </PdaCard>
  )
}

// ─── 主组件 ──────────────────────────────────────────────────────────────────
export default function PdaTaskPage() {
  const navigate  = useNavigate()
  const { id }    = useParams<{ id: string }>()
  const taskId    = Number(id) || 0
  const qc        = useQueryClient()
  const { flash, ok, err, warn }  = usePdaFeedback()
  const onLogFailure = useCallback((error: unknown) => {
    err(formatPdaActionError(error, '扫码日志保存失败，请稍后重试'))
  }, [err])
  const { submitScan, logError } = useOfflineScan(onLogFailure)
  const [scanning, setScanning]   = useState(false)
  const [finished, setFinished] = useState<{ id: number; status?: TaskStatus } | null>(null)
  const [handoffTask, setHandoffTask] = useState<WarehouseTask | null>(null)
  const [shortageItem, setShortageItem] = useState<PickSuggestionItem | null>(null)
  const [shortageReason, setShortageReason] = useState<'missing' | 'damaged' | 'not_found'>('missing')
  const [shortageRemark, setShortageRemark] = useState('')
  const [shortageSubmitting, setShortageSubmitting] = useState(false)
  const [wholeCaseSplitHint, setWholeCaseSplitHint] = useState<{ barcode: string; message: string } | null>(null)
  const [lastPickedReceipt, setLastPickedReceipt] = useState<{
    barcode: string
    qty: number
    productName?: string
    sourceRemainingAfter?: number
    printTip?: string
    printJobId?: number | null
  } | null>(null)
  const [pendingPrintJobs, setPendingPrintJobs] = useState<Array<{ jobId: number; barcode?: string; qty?: number }>>([])
  const mergePendingPrintJobIds = useCallback((ids: number[], meta?: { barcode?: string; qty?: number }) => {
    const valid = ids.map(Number).filter(n => Number.isSafeInteger(n) && n > 0)
    if (!valid.length) return
    setPendingPrintJobs(prev => {
      const seen = new Set(prev.map(p => p.jobId))
      const additions = valid.filter(id => !seen.has(id)).map(jobId => ({ jobId, barcode: meta?.barcode, qty: meta?.qty }))
      return additions.length ? [...prev, ...additions] : prev
    })
  }, [])
  const shortageKeyRef = useRef(createRequestKey('shortage'))
  const [scanResolution, setScanResolution] = useState<PdaScanResolution | null>(null)
  const [pendingScan, setPendingScan] = useState<{ requestKey: string; action: 'pick' | 'ready' } | null>(null)
  const currentTaskId = useRef(taskId)
  currentTaskId.current = taskId
  /**
   * 取货结果统一提示（批 B1/B2）：正常提交与丢响应后「查回执」恢复**共用同一份文案**——
   * 不能拿任务状态去推断某张取货标签是否已排队；缺设备与渲染失败按 **reason** 分开说。
   */
  function notifyPickResult(
    picked: { barcode: string; qty: number; source_remaining_after?: number; print: { queued: boolean; awaitingPrint?: boolean; unprintable: boolean; jobId?: number | null; reason: string | null } | null },
    name?: string,
    qty?: number,
  ) {
    const who = name ? `${name} ` : ''
    const num = Number(qty)
    const amount = Number.isFinite(num) && num > 0 ? num : picked.qty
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
        // 按 **reason** 分流；**未知原因不得一律说成「无可用打印机」**
        const rawReason = String(picked.print.reason || '')
        const why = /label render failed/i.test(rawReason)
          ? '标签渲染失败'
          : (/pick_label source missing/i.test(rawReason) ? '取货记录缺失' : '无可用打印机')
        tip = `；${why}，标签未打印（可在打印记录页补打）`
        printLabel = `${why}，标签未打印`
      }
    }
    if (picked.print?.jobId && picked.print.awaitingPrint) {
      mergePendingPrintJobIds([picked.print.jobId], { barcode: picked.barcode, qty: amount })
    }
    setLastPickedReceipt({
      barcode: picked.barcode,
      qty: amount,
      productName: name,
      sourceRemainingAfter: picked.source_remaining_after != null && Number.isFinite(Number(picked.source_remaining_after))
        ? Number(picked.source_remaining_after)
        : undefined,
      printTip: printLabel || undefined,
      printJobId: picked.print?.jobId ?? null,
    })
    ok(`已取 ${who}×${amount}，取货码 ${picked.barcode}${remainTip}${tip}`)
  }

  const pickAction = useCriticalPdaAction<PickScanResult>({
    action: `warehouse.pick-scan.${taskId}`,
    requestAction: 'scan-log.pick',
    label: `拣货任务 ${taskId}`,
    onConfirmed: async (data, ctx) => {
      if (ctx.recovered) setScanResolution({ requestKey: ctx.requestKey, outcome: 'accepted' })
      await qc.invalidateQueries({ queryKey: ['pda-task', taskId] })
      // 拣货动作会改变任务状态，必须同时作废列表缓存：PDA 拣货列表（订单视图与
      // 商品汇总视图）在 keep-alive 下不会自动重取，曾出现「订单列表已空、商品
      // 列表仍显示待拣 0/2」的矛盾数据（2026-09-17 验收 ISSUE-001）。
      await qc.invalidateQueries({ queryKey: ['pda-my-tasks'] })
      await qc.invalidateQueries({ queryKey: ['pda-my-task-sku-summary'] })
      await qc.invalidateQueries({ queryKey: ['pda-check-tasks'] })
      await qc.invalidateQueries({ queryKey: ['pda-pack-tasks'] })
      let latest: WarehouseTask | undefined
      try {
        latest = await qc.fetchQuery({
          queryKey: ['pda-task', taskId],
          queryFn: () => getTaskByIdApi(taskId, { skipGlobalError: true }),
        })
      } catch {
        if (currentTaskId.current === taskId) warn('拣货已确认，请重试读取任务进度')
      }
      if (currentTaskId.current === taskId && latest?.id === taskId && reachedPostPickStatus(latest)) {
        setFinished({ id: taskId, status: latest.status })
        setHandoffTask(latest)
        ok(stateConfirmedMessage('拣货', latest.statusName))
      }
      // 仅**恢复**路径（查回执）在此提示：正常提交由 handleScan 单点提示，避免双发。
      // 数量用回执里的**原 picked.qty**，不拿当前界面值覆盖。
      if (ctx.recovered && data?.picked) notifyPickResult(data.picked)
    },
    resolveServerState: async () => {
      const latest = await getTaskByIdApi(taskId, { skipGlobalError: true })
      if (latest.id === taskId && reachedPostPickStatus(latest)) {
        return { effective: true, message: stateConfirmedMessage(`拣货任务 ${taskId}`, latest.statusName) }
      }
      return { effective: false }
    },
  })
  const readyAction = useCriticalPdaAction<{ taskId: number; status?: TaskStatus }>({
    action: `warehouse.ready.${taskId}`,
    requestAction: 'warehouse.ready-to-ship',
    label: `完成拣货任务 ${taskId}`,
    onConfirmed: async (data, ctx) => {
      if (ctx.recovered) setScanResolution({ requestKey: ctx.requestKey, outcome: 'accepted' })
      if (currentTaskId.current !== taskId) return
      setFinished({ id: taskId, status: data?.taskId === taskId ? data.status : undefined })
      setHandoffTask(null)
      await qc.invalidateQueries({ queryKey: ['pda-task', taskId] })
      await qc.invalidateQueries({ queryKey: ['pda-suggestions', taskId] })
      await qc.invalidateQueries({ queryKey: ['pda-my-tasks'] })
      await qc.invalidateQueries({ queryKey: ['pda-my-task-sku-summary'] })
      await qc.invalidateQueries({ queryKey: ['pda-check-tasks'] })
      await qc.invalidateQueries({ queryKey: ['pda-pack-tasks'] })
      try {
        const latest = await getTaskByIdApi(taskId, { skipGlobalError: true })
        if (currentTaskId.current === taskId && latest.id === taskId) setHandoffTask(latest)
      } catch { /* 完成回执保留；无法重读原任务时不给作业交接。 */ }
    },
    resolveServerState: async () => {
      const latest = await getTaskByIdApi(taskId, { skipGlobalError: true })
      if (latest.id === taskId && reachedPostPickStatus(latest)) {
        return { effective: true, data: { taskId, status: latest.status }, message: stateConfirmedMessage(`完成拣货任务 ${taskId}`, latest.statusName) }
      }
      return { effective: false }
    },
  })
  const taskNoticeAction =
    pickAction.pendingRecord ? pickAction
      : readyAction.pendingRecord ? readyAction
        : pickAction.phase !== 'idle' || pickAction.lastErrorMessage ? pickAction
          : readyAction.phase !== 'idle' || readyAction.lastErrorMessage ? readyAction
            : null

  // ── Queries ───────────────────────────────────────────────────────────
  const { data: task, isLoading, isError: taskError, refetch: refetchTask } = useQuery({
    queryKey: ['pda-task', taskId],
    queryFn:  () => getTaskByIdApi(taskId),
    enabled:  taskId > 0, refetchOnWindowFocus: false,
  })

  const { data: sugData, isError: suggestionError, refetch: refetchSug } = useQuery({
    queryKey: ['pda-suggestions', taskId],
    queryFn:  () => getPickSuggestionsApi(taskId),
    enabled:  taskId > 0 && task?.status === 2,
    refetchOnWindowFocus: false,
  })

  // ── Flash helpers ─────────────────────────────────────────────────────
  // (由 usePdaFeedback 提供，下方旧定义已移除)

  // ── 防重复扫码与同步并发锁 ─────────────────────────────────────────────
  const lastScanRef = useRef<{ barcode: string; time: number } | null>(null)
  const scanInFlight = useRef(false)

  // ── Scan handler ─────────────────────────────────────────────────────
  async function handleScan(barcode: string): Promise<PdaScanOutcome> {
    const b = barcode.trim()
    if (!b || !task?.items?.length || scanInFlight.current) return 'ignored'
    if (pickAction.submitBlocked || readyAction.submitBlocked) {
      err(pickAction.blockedReason || readyAction.blockedReason || '当前有待确认操作或网络中断，请先处理后再继续')
      return 'ignored'
    }
    if (parseBarcode(b).type !== 'container') {
      err(PDA_INVENTORY_NOT_FOUND)
      logError({ taskId, barcode: b, reason: `条码格式无效：${b}` })
      return 'rejected'
    }

    // ── 防重复扫码：同一条码 1 秒内不重复 ──────────────────────────────────
    const now = Date.now()
    if (lastScanRef.current?.barcode === b && now - lastScanRef.current.time < 1000) {
      err('重复扫码，请稍候'); return 'rejected'
    }
    lastScanRef.current = { barcode: b, time: now }

    scanInFlight.current = true
    setScanning(true)
    // 成功提示要回显「商品 + 数量」，工人才能自查是否扫对（2026-09-19 文案审计）
    let pickedName = b
    let pickedQty = 0
    // 散件盒拆零取货的额外回执：新取货码 + 数量 + 原盒余量 + 打印状态；
    // 整箱拿走路径没有该字段（picked 为 undefined），保持原提示不变。
    let pickedBox: { barcode: string; qty: number; source_remaining_after?: number; print: { queued: boolean; awaitingPrint?: boolean; unprintable: boolean; jobId?: number | null; reason: string | null } | null } | null = null
    try {
      // 从推荐数据里找 item
      const items = sugData?.items ?? []
      const match = items.find(i => i.suggestions.some(s => s.barcode === b))
      const container = match?.suggestions.find(s => s.barcode === b)
      if (!match || !container) {
        // 容器不在推荐里，尝试直接查
        const c = await getContainerByBarcodeApi(b, { skipGlobalError: true })
        const item = task.items.find(i => i.productId === c.productId)
        if (!item) { err(formatPdaErrorMessage('该商品不属于当前任务')); return 'rejected' }
        const itemRemain = roundQuantity(item.requiredQty - item.pickedQty)
        if (itemRemain <= 0) { err('该商品已全部拣完'); return 'rejected' }
        const isPlasticBox = c.containerKind === 'plastic_box' || /^B/i.test(b)
        if (task.taskType !== 'sale_return_out' && !isPlasticBox && c.remainingQty > itemRemain) {
          const msg = `普通大箱不可直接散拣（箱内余量 ${formatQty(c.remainingQty)}，本次需拣 ${formatQty(itemRemain)}），请先拆成小箱或补货入散件盒后再扫码拣货`
          setWholeCaseSplitHint({ barcode: b, message: msg })
          pickAction.clearError()
          err(msg)
          logError({ taskId, barcode: b, reason: msg })
          return 'rejected'
        }
        const addQty = roundQuantity(Math.min(c.remainingQty || 1, itemRemain))
        if (item.allowDecimalQty === false && !Number.isSafeInteger(addQty)) { err('原出货任务要求整数数量，请核对库存条码'); return 'rejected' }
        pickedName = item.productName || b
        pickedQty = addQty
        const mode = isPlasticBox && addQty < (c.remainingQty || 0) ? '散件' : '整件'
        const scanResult = await pickAction.run((requestKey, config) =>
          config
            ? submitScan<PickScanResult>({ taskId, itemId: item.id, containerId: c.containerId, barcode: b, productId: c.productId, qty: addQty, scanMode: mode, locationCode: c.locationCode ?? undefined }, requestKey, config)
            : submitScan<PickScanResult>({ taskId, itemId: item.id, containerId: c.containerId, barcode: b, productId: c.productId, qty: addQty, scanMode: mode, locationCode: c.locationCode ?? undefined }, requestKey),
        )
        if (scanResult.kind === 'pending') {
          setPendingScan({ requestKey: scanResult.requestKey, action: 'pick' })
          warn('网络中断，拣货扫码结果待确认。请先确认结果，避免重复扫描。')
          return { kind: 'pending', requestKey: scanResult.requestKey }
        }
        if (scanResult.kind === 'success' && scanResult.data?.picked) {
          const p = scanResult.data.picked
          pickedBox = { barcode: p.barcode, qty: p.qty, source_remaining_after: p.source_remaining_after, print: p.print ?? null }
        }
        await qc.invalidateQueries({ queryKey: ['pda-task', taskId] })
      } else {
        if (match.remaining <= 0) { err('该商品已全部拣完'); return 'rejected' }
        const isPlasticBox = container.containerKind === 'plastic_box' || /^B/i.test(b)
        if (task.taskType !== 'sale_return_out' && !isPlasticBox && container.remainingQty > match.remaining) {
          const msg = `普通大箱不可直接散拣（箱内余量 ${formatQty(container.remainingQty)}，本次需拣 ${formatQty(match.remaining)}），请先拆成小箱或补货入散件盒后再扫码拣货`
          setWholeCaseSplitHint({ barcode: b, message: msg })
          pickAction.clearError()
          err(msg)
          logError({ taskId, barcode: b, reason: msg })
          return 'rejected'
        }
        const addQty = roundQuantity(Math.min(container.remainingQty || 1, match.remaining))
        const sourceItem = task.items.find(item => item.id === match.id)
        if (sourceItem?.allowDecimalQty === false && !Number.isSafeInteger(addQty)) { err('原出货任务要求整数数量，请核对库存条码'); return 'rejected' }
        pickedName = match.productName || b
        pickedQty = addQty
        const mode = isPlasticBox && addQty < (container.remainingQty || 0) ? '散件' : '整件'
        const scanResult = await pickAction.run((requestKey, config) =>
          config
            ? submitScan<PickScanResult>({ taskId, itemId: match.id, containerId: container.containerId, barcode: b, productId: match.productId, qty: addQty, scanMode: mode, locationCode: container.locationCode ?? undefined }, requestKey, config)
            : submitScan<PickScanResult>({ taskId, itemId: match.id, containerId: container.containerId, barcode: b, productId: match.productId, qty: addQty, scanMode: mode, locationCode: container.locationCode ?? undefined }, requestKey),
        )
        if (scanResult.kind === 'pending') {
          setPendingScan({ requestKey: scanResult.requestKey, action: 'pick' })
          warn('网络中断，拣货扫码结果待确认。请先确认结果，避免重复扫描。')
          return { kind: 'pending', requestKey: scanResult.requestKey }
        }
        if (scanResult.kind === 'success' && scanResult.data?.picked) {
          const p = scanResult.data.picked
          pickedBox = { barcode: p.barcode, qty: p.qty, source_remaining_after: p.source_remaining_after, print: p.print ?? null }
        }
        await qc.invalidateQueries({ queryKey: ['pda-task', taskId] })
      }
      setWholeCaseSplitHint(null)
      if (pickedBox) {
        notifyPickResult(pickedBox, pickedName, pickedQty)
      } else {
        ok(pickedQty > 1 ? `已拣 ${pickedName} ×${pickedQty}` : `已拣 ${pickedName}`)
      }
      // 用 refetch 返回的最新数据判断是否全部完成
      const refetchResult = await refetchSug()
      if (refetchResult.status === 'success') {
        const fresh = refetchResult.data?.items ?? []
        if (fresh.length > 0 && fresh.every(i => i.remaining <= 0)) {
          const readyResult = await readyAction.run((requestKey, config) =>
            (config ? readyToShipApi(taskId, requestKey, config) : readyToShipApi(taskId, requestKey)).then(result => result ?? { taskId }),
          )
          if (readyResult.kind === 'pending') {
            setPendingScan({ requestKey: readyResult.requestKey, action: 'ready' })
            warn('网络中断，完成拣货的结果待确认。请先核对原任务状态。')
            return { kind: 'pending', requestKey: readyResult.requestKey }
          }
        }
      }
      return 'accepted'
    } catch (e: unknown) {
      const rawMsg = formatPdaActionError(e, '扫码失败，请检查条码或任务状态')
      const errObj = e as { code?: string; response?: { data?: { code?: string } } } | null
      const errCode = errObj?.response?.data?.code || errObj?.code || ''
      if (errCode === 'PICK_LABELS_AWAITING_PRINT') {
        const ids = extractAwaitingPrintJobIds(e)
        if (ids.length) mergePendingPrintJobIds(ids)
        readyAction.clearError()
        void refetchTask()
        warn('尚有散件取货标签未打印，请先点击上方「打印全部取货标」出纸，再点击下方「完成拣货」')
        return 'accepted'
      }
      if (errCode === 'WHOLE_CASE_PARTIAL_PICK_FORBIDDEN' || rawMsg.includes('普通大箱不可直接散拣')) {
        setWholeCaseSplitHint({ barcode: b, message: rawMsg })
        // 专属引导卡已完整呈现原因与操作按钮，清除通用失败条避免同一提示重复堆叠
        pickAction.clearError()
      }
      err(rawMsg)
      logError({ taskId, barcode: b, reason: rawMsg })
      return 'rejected'
    } finally { scanInFlight.current = false; setScanning(false) }
  }

  const items: PickSuggestionItem[] = sugData?.items ?? []
  const totalReq  = items.reduce((s,i) => s + i.requiredQty, 0)
  const totalPick = items.reduce((s,i) => s + i.pickedQty,   0)
  const allItemsPicked = items.length > 0 && items.every(i => i.remaining <= 0)
  const canManualReady = allItemsPicked && task?.status === WT_STATUS.PICKING

  const handleManualReady = useCallback(async () => {
    if (scanInFlight.current || pickAction.submitBlocked || readyAction.submitBlocked) return
    scanInFlight.current = true
    setScanning(true)
    try {
      const readyResult = await readyAction.run((requestKey, config) =>
        (config ? readyToShipApi(taskId, requestKey, config) : readyToShipApi(taskId, requestKey)).then(result => result ?? { taskId }),
      )
      if (readyResult.kind === 'pending') {
        setPendingScan({ requestKey: readyResult.requestKey, action: 'ready' })
        warn('网络中断，完成拣货的结果待确认。请先核对原任务状态。')
      }
    } catch (e: unknown) {
      const errObj = e as { code?: string; response?: { data?: { code?: string } } } | null
      const errCode = errObj?.response?.data?.code || errObj?.code || ''
      if (errCode === 'PICK_LABELS_AWAITING_PRINT') {
        const ids = extractAwaitingPrintJobIds(e)
        if (ids.length) mergePendingPrintJobIds(ids)
        readyAction.clearError()
        void refetchTask()
        warn('尚有散件取货标签未打印，请先点击上方「打印全部取货标」出纸，再点「完成拣货」')
        return
      }
      err(formatPdaActionError(e, '完成拣货失败，请重试'))
    } finally {
      scanInFlight.current = false
      setScanning(false)
    }
  }, [err, mergePendingPrintJobIds, pickAction.submitBlocked, readyAction, refetchTask, taskId, warn])

  const allAwaitingPickJobIds = [
    ...new Set([
      ...(task?.awaitingPickPrintJobIds ?? []),
      ...pendingPrintJobs.map(p => p.jobId),
    ].map(Number).filter(n => Number.isSafeInteger(n) && n > 0)),
  ]

  const currentHandoff = handoffTask?.id === taskId ? handoffTask : null
  const nextStatus = currentHandoff?.status ?? (finished?.id === taskId ? finished.status : undefined)
  const canHandoff = !!currentHandoff && task?.id === taskId && !isLoading && !taskError && !pickAction.submitBlocked && !readyAction.submitBlocked && readyAction.networkStatus === 'online'
  const recoveryNotice = (
    <PdaCriticalActionNotice
      blockedReason={taskNoticeAction?.blockedReason ?? null}
      pendingRecord={taskNoticeAction?.pendingRecord}
      confirming={taskNoticeAction?.confirming}
      phase={taskNoticeAction?.phase}
      phaseMessage={taskNoticeAction?.phaseMessage}
      lastErrorMessage={taskNoticeAction?.lastErrorMessage}
      onConfirm={() => {
        const handler = pickAction.pendingRecord ? pickAction : readyAction.pendingRecord ? readyAction : taskNoticeAction
        if (!handler) return
        const requestKey = handler.pendingRecord?.requestKey
        void handler.confirmPending().then((status) => {
          if (!status) return
          if (status.status === 'pending') warn(formatPdaErrorMessage(status.message, '系统还未确认结果，请稍后再查'))
          if (status.status === 'state_unconfirmed') warn(formatPdaErrorMessage(status.message, '任务状态还未确认，请稍后再查'))
          if (status.status === 'not_found') warn(formatPdaErrorMessage(status.message, '未找到上次提交记录；请先刷新任务后再重试'))
          if (status.status === 'failed') {
            if (requestKey) setScanResolution({ requestKey, outcome: 'rejected' })
            err(formatPdaErrorMessage(status.message, '扫码失败，请检查条码或任务状态'))
          }
        })
      }}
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

  if (finished?.id === taskId) return (
    <PdaDoneView
      icon={<CircleCheck className="h-20 w-20 text-success-ink" />}
      title="拣货完成！"
      description={`任务 ${task?.taskNo ?? `#${taskId}`} ${nextStatus && WT_STATUS_NAME[nextStatus] ? `已进入「${WT_STATUS_NAME[nextStatus]}」` : '已确认完成拣货，请刷新任务列表查看当前状态。'}`}
      actionText="返回任务列表"
      onAction={() => navigate('/pda/picking')}
    >
      {recoveryNotice}
      {lastPickedReceipt && (
        <div className="w-full rounded-2xl border border-primary/30 bg-primary/5 p-3.5 text-left space-y-1">
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>本次散件盒取货码</span>
            {lastPickedReceipt.printTip && <span className="text-primary">{lastPickedReceipt.printTip}</span>}
          </div>
          <div className="flex items-baseline justify-between gap-2">
            <span className="font-mono text-lg font-bold text-foreground">{lastPickedReceipt.barcode}</span>
            <span className="text-xs font-medium tabular-nums text-foreground">
              已取 {formatQty(lastPickedReceipt.qty)}
              {lastPickedReceipt.sourceRemainingAfter != null ? ` · 原盒余 ${formatQty(lastPickedReceipt.sourceRemainingAfter)}` : ''}
            </span>
          </div>
          {lastPickedReceipt.productName && (
            <p className="text-xs text-muted-foreground break-words">{lastPickedReceipt.productName}</p>
          )}
          {allAwaitingPickJobIds.length > 0 ? (
            <PdaManualPrintButton
              compact
              jobIds={allAwaitingPickJobIds}
              label="打印全部取货标"
              className="pt-1"
              onPrinted={() => {
                setPendingPrintJobs([])
                void refetchTask()
              }}
            />
          ) : null}
        </div>
      )}
      <PdaNextStep
        enabled={canHandoff && nextStatus === WT_STATUS.SORTING}
        required={[PERMISSIONS.SORTING_BIN_VIEW, PERMISSIONS.WAREHOUSE_TASK_SORT]}
        to={`/pda/sort?taskId=${taskId}`} label="去分拣复核" hint="先扫本单整箱码或取货码放入分拣格，放齐后再在复核确认中逐件扫码核对。"
      />
      <PdaNextStep
        enabled={canHandoff && nextStatus === WT_STATUS.CHECKING}
        required={[PERMISSIONS.WAREHOUSE_TASK_VIEW, PERMISSIONS.WAREHOUSE_TASK_CHECK]}
        to={`/pda/sort?mode=check&taskId=${taskId}`} label="去复核" hint="请在分拣复核页逐件扫描库存条码核对数量。"
      />
      <PdaNextStep
        enabled={canHandoff && nextStatus === WT_STATUS.PACKING}
        required={[PERMISSIONS.WAREHOUSE_TASK_VIEW, PERMISSIONS.WAREHOUSE_TASK_PACK]}
        to={`/pda/pack/${taskId}`} label="去打包" hint="本单已分拣复核完成，可直接装箱打包。"
      />
      <PdaNextStep
        enabled={canHandoff && nextStatus === WT_STATUS.SHIPPING && (currentHandoff.taskType === 'purchase_return' || currentHandoff.taskType === 'sale_return_out')}
        required={[PERMISSIONS.WAREHOUSE_TASK_SHIP]}
        to="/pda/ship" label="去出库" hint="请在待出库的退货任务中核对单号后确认出库。"
      />
    </PdaDoneView>
  )

  return (
    <div className="flex min-h-screen flex-col bg-background">
      <PdaHeader
        title={task?.taskNo ?? '…'}
        subtitle={task?.customerName}
        backLabel="← 拣货列表"
        onBack={() => navigate('/pda/picking')}
        right={task?.priority === 1 ? <SoftStatusLabel label="加急" tone="danger" /> : undefined}
        progress={{ current: totalPick, total: totalReq, label: '拣货进度' }}
      />

      {/* Flash */}
      <PdaFlash flash={flash} />

      {/* Product list */}
      <div className="flex-1 overflow-y-auto">
        <div className="max-w-md mx-auto px-4 py-4 space-y-3">
          {recoveryNotice}
          {allAwaitingPickJobIds.length > 0 ? (
            <div className="rounded-2xl border border-primary/30 bg-primary/5 p-3 space-y-2">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-semibold text-foreground">
                  待打印取货标（共 {allAwaitingPickJobIds.length} 张）
                  {lastPickedReceipt ? ` · 最新 ${lastPickedReceipt.barcode}（×${formatQty(lastPickedReceipt.qty)}）` : ''}
                </span>
              </div>
              <PdaManualPrintButton
                compact
                jobIds={allAwaitingPickJobIds}
                label="打印全部取货标"
                onPrinted={() => {
                  setPendingPrintJobs([])
                  void refetchTask()
                }}
              />
            </div>
          ) : null}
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
          {(taskError || suggestionError) && <PdaQueryError onRetry={() => { void refetchTask(); void refetchSug() }} />}
          {!taskError && !suggestionError && items.map(item => (
            <ProductCard
              key={item.id}
              item={item}
              scanning={scanning || pickAction.submitBlocked || readyAction.submitBlocked}
              onNavigate={(to) => navigate(to)}
              onReportShortage={(target) => {
                shortageKeyRef.current = createRequestKey('shortage')
                setShortageItem(target)
                setShortageReason('missing')
                setShortageRemark('')
              }}
            />
          ))}
          {!isLoading && !taskError && !suggestionError && items.length===0 && task?.status!==2 && (
            <PdaEmptyCard title={`任务状态：${task?.statusName ?? '…'}`} />
          )}
        </div>
      </div>

      {/*
        默认「扫码模式」：不渲染输入框、不聚焦，进页面不会弹软键盘，扫码枪直接扫；
        需要手输时点「手动输入」按钮才渲染输入框并唤起软键盘（2026-09-17 用户要求）。
      */}
      <PdaBottomBar>
        {canManualReady && (
          <Button
            size="pda"
            className="w-full"
            disabled={isLoading || taskError || suggestionError || scanning || pickAction.submitBlocked || readyAction.submitBlocked}
            onClick={() => { void handleManualReady() }}
          >
            {scanning ? '提交中…' : '完成拣货'}
          </Button>
        )}
        <PdaScanner
          onScan={handleScan}
          resolution={pendingScan && (pendingScan.action === 'pick' ? pickAction : readyAction).phase === 'failed'
            ? { requestKey: pendingScan.requestKey, outcome: 'rejected' } : scanResolution}
          placeholder="扫描库存条码"
          busy={scanning}
          disabled={isLoading || taskError || suggestionError || scanning || pickAction.submitBlocked || readyAction.submitBlocked}
          onDuplicate={() => err('重复扫码，请稍候')}
        />
      </PdaBottomBar>


      {shortageItem && (
        <PdaShortageDialog
          idPrefix="pda-shortage"
          orderNo={task?.saleOrderNo || task?.taskNo}
          productName={shortageItem.productName}
          unit={shortageItem.unit}
          remaining={shortageItem.remaining}
          reason={shortageReason}
          onReasonChange={setShortageReason}
          remark={shortageRemark}
          onRemarkChange={setShortageRemark}
          submitting={shortageSubmitting}
          onDismiss={() => setShortageItem(null)}
          onSubmit={async () => {
            const qtyNum = Number(shortageItem.remaining)
            if (!Number.isFinite(qtyNum) || qtyNum <= 0) {
              err('当前商品已拣齐，无需上报短缺')
              return
            }
            setShortageSubmitting(true)
            try {
              await reportTaskShortageApi(
                taskId,
                {
                  itemId: shortageItem.id,
                  shortageQty: qtyNum,
                  reasonType: shortageReason,
                  ...(shortageRemark.trim() ? { remark: shortageRemark.trim() } : {}),
                },
                shortageKeyRef.current,
              )
              shortageKeyRef.current = createRequestKey('shortage')
              setShortageItem(null)
              ok('已登记现场异常，等待负责人审查（不影响当前订单）')
              await qc.invalidateQueries({ queryKey: ['pda-task', taskId] })
            } catch (e: unknown) {
              err(formatPdaActionError(e, '上报失败，请重试'))
            } finally {
              setShortageSubmitting(false)
            }
          }}
        />
      )}
    </div>
  )
}
