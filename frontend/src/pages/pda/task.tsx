import { roundQuantity } from '@/lib/qtyStep'
import { qty as formatQty } from '@/lib/format'
import PdaProductIdentity from '@/components/pda/PdaProductIdentity'
/**
 * PDA 扫码执行页 — 商品视角拣货
 * 路由：/pda/task/:id  (独立全屏，不走 AppLayout)
 */
import { MapPin, CircleCheck } from 'lucide-react'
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
import PdaDialog from '@/components/pda/PdaDialog'
import { getContainerByBarcodeApi } from '@/api/inventory'
import type { PickSuggestionItem, PickSuggestionContainer } from '@/api/warehouse-tasks'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import PdaHeader from '@/components/pda/PdaHeader'
import PdaCard from '@/components/pda/PdaCard'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaScanner, { type PdaScanOutcome, type PdaScanResolution } from '@/components/pda/PdaScanner'
import PdaFlash from '@/components/pda/PdaFlash'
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
 * 拣货扫码回执：`picked` 在拆零取货（扫塑料盒 / 普通大箱散拣）分支出现——新取货码 + 数量 + 原容器余量 + 打印状态。
 * 整箱拿走（qty === remaining_qty）仍直接锁原容器，没有该字段，前端保持原提示不变。
 */
interface PickScanResult {
  id: number
  picked?: {
    barcode: string
    qty: number
    source_remaining_after?: number
    print: { queued: boolean; unprintable: boolean; reason: string | null } | null
  }
}

function reachedPostPickStatus(task: WarehouseTask) {
  const next = task.taskType === 'purchase_return' || task.taskType === 'sale_return_out' ? WT_STATUS.SHIPPING : WT_STATUS.SORTING
  return task.status !== WT_STATUS.CANCELLED && taskReachedStatus(task, next)
}

// ─── 子组件：商品拣货卡片 ──────────────────────────────────────────────────────
function SuggestionRow({ c, onTap, disabled }: {
  c: PickSuggestionContainer; onTap: () => void; disabled: boolean
}) {
  const kindLabel = c.containerKind === 'plastic_box' ? '塑料盒' : '库存'
  return (
    <button type="button" onClick={onTap} disabled={disabled||c.locked}
      className={`mt-2 flex min-h-11 w-full items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 text-left transition-all motion-reduce:transition-none motion-safe:active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring
        ${c.locked ? 'border-border bg-muted opacity-50' : 'border-primary/25 bg-primary/5 hover:bg-primary/10'}`}
    >
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <MapPin className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
          <p className="font-mono text-2xl font-black leading-tight text-foreground [overflow-wrap:anywhere]">
            {c.locationCode || '无库位'}
          </p>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-1.5">
          <p className="font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">{c.barcode}</p>
          <span className={`rounded-[6px] px-1.5 py-0.5 text-xs font-medium ${c.containerKind === 'plastic_box' ? 'bg-warning/10 text-warning-ink' : 'bg-muted text-muted-foreground'}`}>{kindLabel}</span>
          {c.expDate && <span className="rounded-[6px] bg-warning/10 px-1.5 py-0.5 text-xs font-medium text-warning-ink">效期 {String(c.expDate).slice(0, 10)}</span>}
        </div>
      </div>
      <div className="shrink-0 text-right tabular-nums">
        <p className="text-xs text-muted-foreground">箱内余量</p>
        <p className="text-xl font-black leading-tight text-primary">{formatQty(c.remainingQty)}</p>
        {c.locked && <p className="text-xs font-medium text-warning-ink">锁定</p>}
      </div>
    </button>
  )
}

function ProductCard({ item, onScan, onReportShortage, scanning }: {
  item: PickSuggestionItem
  onScan: (barcode: string, container: PickSuggestionContainer) => void
  onReportShortage: (item: PickSuggestionItem) => void
  scanning: boolean
}) {
  const done = item.remaining <= 0
  const pct  = item.requiredQty > 0 ? Math.min(100, Math.round(item.pickedQty / item.requiredQty * 100)) : 0
  const [open, setOpen] = useState(!done)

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
            <SoftStatusLabel label="✓ 完成" tone="success" className="shrink-0" />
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
            <div className="h-1.5 rounded-full transition-all motion-reduce:transition-none"
              style={{width:`${pct}%`,background:done?'hsl(var(--success))':'hsl(var(--primary))'}} />
          </div>
        </div>
        {!done && (
          <div className="flex items-center justify-between gap-2">
            <button type="button" aria-expanded={open} onClick={()=>setOpen(o=>!o)} className="min-h-11 rounded-md px-2 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{open?'▲ 收起推荐':'▼ 查看推荐库位'}</button>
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
        {open && !done && (
          item.suggestions.length===0
            ? (item.blockedByTasks?.length
              ? <div role="status" className="rounded-md border border-warning/40 bg-warning/5 px-3 py-2 text-xs text-foreground">
                  <p className="font-medium">当前无可拣库存条码：同仓库存正由 {item.blockedByTasks.map(task => task.taskNo).join('、')} 占用。</p>
                  <p className="mt-1">请等待对应任务完成或逆向归还后刷新推荐，勿重复扫码同箱。</p>
                </div>
              : <p className="text-xs text-muted-foreground">暂无推荐库存单元，请核对库位和库存状态后刷新</p>)
            : item.suggestions.map(c => (
                <SuggestionRow key={c.containerId} c={c} disabled={scanning} onTap={()=>onScan(c.barcode,c)} />
              ))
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
  const [shortageQtyInput, setShortageQtyInput] = useState('')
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
  } | null>(null)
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
    picked: { barcode: string; qty: number; source_remaining_after?: number; print: { queued: boolean; unprintable: boolean; reason: string | null } | null },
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
      if (picked.print.queued) {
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
    setLastPickedReceipt({
      barcode: picked.barcode,
      qty: amount,
      productName: name,
      sourceRemainingAfter: picked.source_remaining_after != null && Number.isFinite(Number(picked.source_remaining_after))
        ? Number(picked.source_remaining_after)
        : undefined,
      printTip: printLabel || undefined,
    })
    ok(`✓ 已取 ${who}×${amount}，取货码 ${picked.barcode}${remainTip}${tip}`)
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
    // 塑料盒拆零取货的额外回执：新取货码 + 数量 + 原盒余量 + 打印状态；
    // 整箱拿走路径没有该字段（picked 为 undefined），保持原提示不变。
    let pickedBox: { barcode: string; qty: number; source_remaining_after?: number; print: { queued: boolean; unprintable: boolean; reason: string | null } | null } | null = null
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
        if (item.pickedQty >= item.requiredQty) { err('该商品已全部拣完'); return 'rejected' }
        const addQty = roundQuantity(Math.min(c.remainingQty || 1, item.requiredQty - item.pickedQty))
        if (item.allowDecimalQty === false && !Number.isSafeInteger(addQty)) { err('原出货任务要求整数数量，请核对库存条码'); return 'rejected' }
        pickedName = item.productName || b
        pickedQty = addQty
        const scanResult = await pickAction.run((requestKey, config) =>
          config
            ? submitScan<PickScanResult>({ taskId, itemId: item.id, containerId: c.containerId, barcode: b, productId: c.productId, qty: addQty, scanMode: addQty > 1 ? '整件' : '散件', locationCode: c.locationCode ?? undefined }, requestKey, config)
            : submitScan<PickScanResult>({ taskId, itemId: item.id, containerId: c.containerId, barcode: b, productId: c.productId, qty: addQty, scanMode: addQty > 1 ? '整件' : '散件', locationCode: c.locationCode ?? undefined }, requestKey),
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
        const addQty = roundQuantity(Math.min(container.remainingQty || 1, match.remaining))
        const sourceItem = task.items.find(item => item.id === match.id)
        if (sourceItem?.allowDecimalQty === false && !Number.isSafeInteger(addQty)) { err('原出货任务要求整数数量，请核对库存条码'); return 'rejected' }
        pickedName = match.productName || b
        pickedQty = addQty
        const scanResult = await pickAction.run((requestKey, config) =>
          config
            ? submitScan<PickScanResult>({ taskId, itemId: match.id, containerId: container.containerId, barcode: b, productId: match.productId, qty: addQty, scanMode: addQty > 1 ? '整件' : '散件', locationCode: container.locationCode ?? undefined }, requestKey, config)
            : submitScan<PickScanResult>({ taskId, itemId: match.id, containerId: container.containerId, barcode: b, productId: match.productId, qty: addQty, scanMode: addQty > 1 ? '整件' : '散件', locationCode: container.locationCode ?? undefined }, requestKey),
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
        ok(pickedQty > 1 ? `✓ 已拣 ${pickedName} ×${pickedQty}` : `✓ 已拣 ${pickedName}`)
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
      err(formatPdaActionError(e, '完成拣货失败，请重试'))
    } finally {
      scanInFlight.current = false
      setScanning(false)
    }
  }, [err, pickAction.submitBlocked, readyAction, taskId, warn])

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
            <span>本次塑料盒取货码</span>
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
        </div>
      )}
      <PdaNextStep
        enabled={canHandoff && nextStatus === WT_STATUS.SORTING}
        required={[PERMISSIONS.SORTING_BIN_VIEW, PERMISSIONS.WAREHOUSE_TASK_SORT]}
        to={`/pda/sort?taskId=${taskId}`} label="去分拣" hint="先扫本单取货码或整件商品码，再扫分拣格码确认。"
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
        progress={{ current: totalPick, total: totalReq, label: '拣货进度' }}
      />

      {/* Flash */}
      <PdaFlash flash={flash} />

      {/* Product list */}
      <div className="flex-1 overflow-y-auto">
        <div className="max-w-md mx-auto px-4 py-4 space-y-3">
          {recoveryNotice}
          {wholeCaseSplitHint && (
            <div role="alert" className="rounded-xl border border-destructive/30 bg-destructive/10 px-3.5 py-3 text-xs leading-5 text-destructive-ink space-y-2">
              <div className="font-semibold">普通大箱不可直接散拣（条码 {wholeCaseSplitHint.barcode}）</div>
              <div>{wholeCaseSplitHint.message}</div>
              <div className="flex flex-wrap gap-2 pt-0.5">
                <Button size="sm" variant="outline" onClick={() => navigate('/pda/split')}>去拆箱</Button>
                <Button size="sm" variant="outline" onClick={() => navigate('/pda/fill')}>去补塑料盒</Button>
                <Button size="sm" variant="ghost" onClick={() => setWholeCaseSplitHint(null)}>知道了</Button>
              </div>
            </div>
          )}
          {task?.shortagePending && (
            <div role="status" className="rounded-xl border border-warning/40 bg-warning/10 px-3.5 py-2.5 text-xs leading-5 text-warning-ink">
              当前任务已上报现场缺货/破损异常并挂起，请等待销售或主管处置（按实拣短发或补货恢复）后再推进。
            </div>
          )}
          {isLoading && <PdaLoading className="h-32" />}
          {(taskError || suggestionError) && <PdaQueryError onRetry={() => { void refetchTask(); void refetchSug() }} />}
          {!taskError && !suggestionError && items.map(item => (
            <ProductCard
              key={item.id}
              item={item}
              scanning={scanning || pickAction.submitBlocked || readyAction.submitBlocked}
              onScan={(b) => handleScan(b)}
              onReportShortage={(target) => {
                shortageKeyRef.current = createRequestKey('shortage')
                setShortageItem(target)
                setShortageQtyInput(String(target.remaining))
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
            disabled={isLoading || taskError || suggestionError || scanning || Boolean(task?.shortagePending) || pickAction.submitBlocked || readyAction.submitBlocked}
            onClick={() => { void handleManualReady() }}
          >
            {task?.shortagePending ? '已报缺挂起，等待处置' : (scanning ? '提交中…' : '完成拣货')}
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
        <PdaDialog
          title="上报拣货短缺/破损"
          description={`商品：${shortageItem.productName}（当前未拣余量 ${formatQty(shortageItem.remaining)} ${shortageItem.unit}）。上报后任务将挂起并通知销售处置。`}
          onDismiss={() => { if (!shortageSubmitting) setShortageItem(null) }}
          footer={
            <div className="flex gap-2">
              <Button variant="outline" size="pda" className="flex-1" disabled={shortageSubmitting} onClick={() => setShortageItem(null)}>取消</Button>
              <Button
                size="pda"
                className="flex-1"
                disabled={shortageSubmitting}
                onClick={async () => {
                  const qtyNum = Number(shortageQtyInput)
                  if (!Number.isFinite(qtyNum) || qtyNum <= 0 || qtyNum > shortageItem.remaining + 1e-6) {
                    err(`请输入大于 0 且不超过 ${formatQty(shortageItem.remaining)} 的缺口数量`)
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
                    ok('已上报现场缺货/破损，任务已挂起并通知销售处置')
                    await qc.invalidateQueries({ queryKey: ['pda-task', taskId] })
                  } catch (e: unknown) {
                    err(formatPdaActionError(e, '上报失败，请重试'))
                  } finally {
                    setShortageSubmitting(false)
                  }
                }}
              >
                {shortageSubmitting ? '上报中…' : '确认上报'}
              </Button>
            </div>
          }
        >
          <div className="space-y-3 text-sm">
            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-muted-foreground">异常类型</span>
              <div className="grid grid-cols-3 gap-2" role="group" aria-label="异常类型">
                {([
                  ['missing', '实物短缺'],
                  ['damaged', '商品破损'],
                  ['not_found', '库位无货'],
                ] as const).map(([value, label]) => {
                  const active = shortageReason === value
                  return (
                    <button
                      key={value}
                      type="button"
                      aria-pressed={active}
                      disabled={shortageSubmitting}
                      onClick={() => setShortageReason(value)}
                      className={`min-h-11 rounded-xl border px-2 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 ${
                        active
                          ? 'border-primary bg-primary/10 text-primary'
                          : 'border-border bg-card text-foreground active:bg-muted'
                      }`}
                    >
                      {label}
                    </button>
                  )
                })}
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="pda-shortage-qty" className="text-xs text-muted-foreground">
                缺口数量（{shortageItem.unit}）
              </Label>
              <Input
                id="pda-shortage-qty"
                type="number"
                step="any"
                min="0.01"
                max={shortageItem.remaining}
                className="h-11 rounded-xl px-3 text-sm tabular-nums"
                value={shortageQtyInput}
                onChange={(e) => setShortageQtyInput(e.target.value)}
                disabled={shortageSubmitting}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="pda-shortage-remark" className="text-xs text-muted-foreground">
                现场备注（选填）
              </Label>
              <Input
                id="pda-shortage-remark"
                type="text"
                maxLength={200}
                className="h-11 rounded-xl px-3 text-sm"
                placeholder="如：货架仅剩 2 件，其余外箱破损"
                value={shortageRemark}
                onChange={(e) => setShortageRemark(e.target.value)}
                disabled={shortageSubmitting}
              />
            </div>
          </div>
        </PdaDialog>
      )}
    </div>
  )
}
