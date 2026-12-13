/**
 * PDA 分拣复核页 — 「复核确认」面板
 *
 * 复核员核对分拣格内的实物无误后，逐件扫描箱码 / 取货码 I 码确认：
 * - 全部商品条码核对完成后，后端自动将任务从「待复核(4)」推进至「待打包(5)」，方可装箱打包。
 * - 列表支持按分拣格/订单点击进入，也支持直接扫分拣格条码快速锁定对应待复核订单。
 */
import { useCallback, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { CheckCircle2, ChevronDown, ChevronUp, CircleCheck, ClipboardCheck } from 'lucide-react'
import {
  getTaskByIdApi,
  getTasksApi,
  submitCheckScanApi,
  type WarehouseTask,
  type WarehouseTaskCheckBarcode,
  type WarehouseTaskItem,
} from '@/api/warehouse-tasks'
import PdaCard from '@/components/pda/PdaCard'
import PdaTaskListCard from '@/components/pda/PdaTaskListCard'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaScanner, { type PdaScanOutcome, type PdaScanResolution } from '@/components/pda/PdaScanner'
import PdaFlash from '@/components/pda/PdaFlash'
import PdaProductIdentity from '@/components/pda/PdaProductIdentity'
import PdaCriticalActionNotice from '@/components/pda/PdaCriticalActionNotice'
import PdaNextStep from '@/components/pda/PdaNextStep'
import { PdaEmptyCard, PdaListSkeleton, PdaLoading, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { Button } from '@/components/ui/button'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { usePdaWriteAccess } from '@/hooks/usePdaWriteAccess'
import { useCriticalPdaAction } from '@/hooks/useCriticalPdaAction'
import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import { parseBarcode } from '@/utils/barcode'
import { formatPdaActionError, formatPdaErrorMessage, PDA_INVENTORY_NOT_FOUND } from '@/utils/displayFormatters'
import { WT_STATUS } from '@/constants/warehouseTaskStatus'
import { PERMISSIONS } from '@/lib/permission-codes'
import { stateConfirmedMessage, taskReachedStatus } from '@/lib/pdaCriticalState'
import { qty as formatQty } from '@/lib/format'
import { roundQuantity } from '@/lib/qtyStep'

interface CheckScanResult {
  id: number
  allChecked: boolean
  itemId: number
  qty: number
}

interface CheckRow {
  key: string
  barcode: string | null
  isPickLabel: boolean
  productCode: string
  productName: string
  unit: string
  articleNumber?: string | null
  spec?: string | null
  color?: string | null
  qty: number
  confirmed: boolean
  checkerName?: string | null
  checkedAt?: string | null
}

function formatShortTime(value: string | null | undefined): string {
  if (!value) return ''
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return ''
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mi = String(d.getMinutes()).padStart(2, '0')
  return `${mm}-${dd} ${hh}:${mi}`
}

export default function SortCheckPanel({
  selectedTaskId,
  onSelectTask,
  onAfterCheckMutation,
}: {
  selectedTaskId: number | null
  onSelectTask: (taskId: number | null) => void
  onAfterCheckMutation?: () => void
}) {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const isOnline = useNetworkStatus() === 'online'
  const { flash, ok, err, warn, clear } = usePdaFeedback()
  const canPack = usePdaWriteAccess(PERMISSIONS.WAREHOUSE_TASK_PACK)
  const canCheck = usePdaWriteAccess(PERMISSIONS.WAREHOUSE_TASK_CHECK)
  const [scanning, setScanning] = useState(false)
  const [confirmedOpen, setConfirmedOpen] = useState(false)
  const [doneTask, setDoneTask] = useState<{ id: number; taskNo: string; sortingBinCode?: string | null } | null>(null)
  const [pendingScanKey, setPendingScanKey] = useState<string | null>(null)
  const [scanResolution, setScanResolution] = useState<PdaScanResolution | null>(null)
  const currentTaskIdRef = useRef(selectedTaskId ?? 0)
  currentTaskIdRef.current = selectedTaskId ?? 0
  const scanInFlight = useRef(false)

  const {
    data: checkingPage,
    isLoading: listLoading,
    isError: listError,
    refetch: refetchList,
  } = useQuery({
    queryKey: ['pda-check-tasks'],
    queryFn: () => getTasksApi({ status: WT_STATUS.CHECKING, pageSize: 200 }),
    refetchOnMount: 'always',
    refetchInterval: isOnline && !selectedTaskId ? 15_000 : false,
  })
  const checkingTasks = useMemo(
    () => (checkingPage?.list ?? []).filter(t => !t.cancelRequestedAt && !t.adjustmentPending && !t.adjustmentRequestedAt),
    [checkingPage],
  )

  const {
    data: task,
    isLoading: taskLoading,
    isError: taskError,
    refetch: refetchTask,
  } = useQuery({
    queryKey: ['pda-check-task', selectedTaskId],
    queryFn: () => getTaskByIdApi(selectedTaskId!),
    enabled: Boolean(selectedTaskId && selectedTaskId > 0),
    refetchOnMount: 'always',
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    refetchInterval: isOnline && Boolean(selectedTaskId && selectedTaskId > 0) ? 15_000 : false,
  })

  const invalidateAfterCheck = useCallback(async (tid: number) => {
    await Promise.all([
      qc.invalidateQueries({ queryKey: ['pda-check-task', tid] }),
      qc.invalidateQueries({ queryKey: ['pda-check-tasks'] }),
      qc.invalidateQueries({ queryKey: ['sorting-bins-occupied'] }),
      qc.invalidateQueries({ queryKey: ['pda-pack-tasks'] }),
      qc.invalidateQueries({ queryKey: ['pda-todo-counts'] }),
    ])
    onAfterCheckMutation?.()
  }, [onAfterCheckMutation, qc])

  const checkAction = useCriticalPdaAction<CheckScanResult>({
    action: `warehouse.check-scan.${selectedTaskId ?? 0}`,
    requestAction: 'scan-log.check',
    label: task?.taskNo ? `复核确认 ${task.taskNo}` : '复核确认',
    onConfirmed: async (data, ctx) => {
      const tid = selectedTaskId ?? 0
      if (!tid) return
      if (ctx.recovered) setScanResolution({ requestKey: ctx.requestKey, outcome: 'accepted' })
      await invalidateAfterCheck(tid)
      if (!ctx.recovered) return
      try {
        const latest = await getTaskByIdApi(tid, { skipGlobalError: true })
        if (currentTaskIdRef.current !== tid) return
        if (taskReachedStatus(latest, WT_STATUS.PACKING)) {
          setDoneTask({ id: tid, taskNo: latest.taskNo, sortingBinCode: latest.sortingBinCode })
          ok(stateConfirmedMessage(`任务 ${latest.taskNo} 复核`, latest.statusName))
        } else if (data?.allChecked) {
          warn(`复核已返回完成，当前任务状态为「${latest.statusName}」，请刷新核对`)
        } else {
          ok(`已确认复核 +${formatQty(data?.qty ?? 0)}`)
        }
      } catch {
        if (currentTaskIdRef.current === tid) warn('复核扫码已确认，请刷新核对当前进度')
      }
    },
    resolveServerState: async () => {
      const tid = selectedTaskId ?? 0
      if (!tid) return { effective: false }
      const latest = await getTaskByIdApi(tid, { skipGlobalError: true })
      if (latest.id === tid && taskReachedStatus(latest, WT_STATUS.PACKING)) {
        return {
          effective: true,
          message: stateConfirmedMessage(`任务 ${latest.taskNo} 复核`, latest.statusName),
        }
      }
      return { effective: false }
    },
  })

  // 列表态：支持直接扫分拣格码或任务号快速打开对应待复核订单
  const handleSelectScan = useCallback(async (raw: string): Promise<PdaScanOutcome> => {
    const code = raw.trim().toUpperCase()
    if (!code) return 'ignored'
    const matched = checkingTasks.find((t) =>
      (t.sortingBinCode && t.sortingBinCode.toUpperCase() === code)
      || t.taskNo.toUpperCase() === code
      || (t.saleOrderNo && t.saleOrderNo.toUpperCase() === code),
    )
    if (!matched) {
      err(`未找到分拣格或任务「${raw.trim()}」对应的待复核订单`)
      return 'rejected'
    }
    clear()
    setDoneTask(null)
    onSelectTask(matched.id)
    ok(`已选中 ${matched.sortingBinCode ? `分拣格 ${matched.sortingBinCode} · ` : ''}${matched.taskNo}`)
    return 'accepted'
  }, [checkingTasks, clear, err, ok, onSelectTask])

  // 复核态：逐件扫整箱码或取货码确认商品无误
  const handleCheckScan = useCallback(async (raw: string): Promise<PdaScanOutcome> => {
    const barcode = raw.trim()
    const tid = selectedTaskId ?? 0
    if (!barcode || !tid || scanInFlight.current) return 'ignored'
    if (checkAction.submitBlocked) {
      err(checkAction.blockedReason || '上次复核结果待确认，请先确认后再继续')
      return 'ignored'
    }
    if (parseBarcode(barcode).type !== 'container') {
      err(PDA_INVENTORY_NOT_FOUND)
      return 'rejected'
    }

    scanInFlight.current = true
    setScanning(true)
    setPendingScanKey(null)
    setScanResolution(null)
    try {
      const submitted = await checkAction.run((requestKey, config) =>
        config
          ? submitCheckScanApi(tid, barcode, requestKey, config)
          : submitCheckScanApi(tid, barcode, requestKey),
      )
      if (submitted.kind === 'pending') {
        setPendingScanKey(submitted.requestKey)
        warn('网络中断，复核扫码结果待确认，请先确认后再继续')
        return { kind: 'pending', requestKey: submitted.requestKey }
      }
      const res = submitted.data
      await invalidateAfterCheck(tid)
      if (res?.allChecked) {
        setDoneTask({
          id: tid,
          taskNo: task?.taskNo ?? `#${tid}`,
          sortingBinCode: task?.sortingBinCode,
        })
        ok(`复核全部无误！任务 ${task?.taskNo ?? `#${tid}`} 已进入待打包，可以装箱`)
      } else {
        ok(`已确认条码 ${barcode}（+${formatQty(res?.qty ?? 0)}），请继续核对下一件`)
      }
      return 'accepted'
    } catch (error: unknown) {
      err(formatPdaActionError(error, '复核扫码失败，请核对条码是否属于本单'))
      return 'rejected'
    } finally {
      scanInFlight.current = false
      setScanning(false)
    }
  }, [checkAction, err, invalidateAfterCheck, ok, selectedTaskId, task?.sortingBinCode, task?.taskNo, warn])

  const items: WarehouseTaskItem[] = useMemo(() => task?.items ?? [], [task?.items])
  const checkBarcodes: WarehouseTaskCheckBarcode[] = useMemo(
    () => task?.checkBarcodes ?? [],
    [task?.checkBarcodes],
  )
  const hasBarcodeList = checkBarcodes.length > 0
  const checkRows: CheckRow[] = useMemo(() => {
    if (hasBarcodeList) {
      return checkBarcodes.map((b) => ({
        key: `${b.containerId}-${b.itemId}`,
        barcode: b.barcode,
        isPickLabel: b.isPickLabel,
        productCode: b.productCode,
        productName: b.productName,
        unit: b.unit,
        articleNumber: b.articleNumber,
        spec: b.spec,
        color: b.color,
        qty: Number(b.qty || 0),
        confirmed: Boolean(b.confirmed),
        checkerName: b.checkerName,
        checkedAt: b.checkedAt,
      }))
    }
    return items.map((item) => {
      const checked = Number(item.checkedQty || 0)
      const req = Number(item.requiredQty || 0)
      return {
        key: `item-${item.id}`,
        barcode: null,
        isPickLabel: false,
        productCode: item.productCode,
        productName: item.productName,
        unit: item.unit,
        articleNumber: item.articleNumber,
        spec: item.spec,
        color: item.color,
        qty: req,
        confirmed: req > 0 && checked + 1e-6 >= req,
        checkerName: null,
        checkedAt: null,
      }
    })
  }, [checkBarcodes, hasBarcodeList, items])

  const { unconfirmedRows, confirmedRows } = useMemo(() => {
    const unconfirmed: CheckRow[] = []
    const confirmed: CheckRow[] = []
    for (const row of checkRows) {
      if (row.confirmed) confirmed.push(row)
      else unconfirmed.push(row)
    }
    return { unconfirmedRows: unconfirmed, confirmedRows: confirmed }
  }, [checkRows])

  const totalCount = checkRows.length
  const confirmedCount = confirmedRows.length
  const totalReq = items.reduce((sum, i) => sum + Number(i.requiredQty || 0), 0)
  const totalChecked = items.reduce((sum, i) => sum + Number(i.checkedQty || 0), 0)
  const checkPct = hasBarcodeList
    ? (totalCount > 0 ? Math.min(100, Math.round((confirmedCount / totalCount) * 100)) : 0)
    : (totalReq > 0 ? Math.min(100, Math.round((totalChecked / totalReq) * 100)) : 0)

  // ── 复核全部完成视图 ───────────────────────────────────────────────────────
  if (doneTask && doneTask.id === selectedTaskId) {
    return (
      <>
        <div className="max-w-md mx-auto flex-1 px-4 py-4 pb-8 space-y-4 w-full">
          <PdaCard className="space-y-4 text-center py-6">
            <CircleCheck className="mx-auto h-14 w-14 text-success-ink" aria-hidden="true" />
            <div className="space-y-1">
              <p className="text-lg font-bold text-foreground">复核无误，可进行装箱</p>
              <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">
                {doneTask.sortingBinCode ? `分拣格 ${doneTask.sortingBinCode} · ` : ''}
                任务 {doneTask.taskNo} 已全部核对通过，已进入「待打包」
              </p>
            </div>
            <div className="space-y-2 pt-1 text-left">
              <PdaNextStep
                enabled={isOnline}
                required={[PERMISSIONS.WAREHOUSE_TASK_VIEW, PERMISSIONS.WAREHOUSE_TASK_PACK]}
                to={`/pda/pack/${doneTask.id}`}
                label="去打包装箱"
                hint="本单全部商品已确认无误，可直接装箱贴单。"
              />
              <Button
                type="button"
                variant="outline"
                size="pda"
                className="w-full"
                onClick={() => {
                  setDoneTask(null)
                  onSelectTask(null)
                  void refetchList()
                }}
              >
                继续复核下一单
              </Button>
            </div>
          </PdaCard>
        </div>
      </>
    )
  }

  // ── 未选中订单：待复核任务与分拣格列表 ──────────────────────────────────────
  if (!selectedTaskId) {
    return (
      <>
        <div className="max-w-md mx-auto flex-1 px-4 py-3 pb-8 space-y-3 w-full">
          {listLoading && <PdaListSkeleton />}
          {listError && <PdaQueryError onRetry={() => { void refetchList() }} />}
          {!listLoading && !listError && checkingTasks.length === 0 && (
            <PdaEmptyCard
              icon={<ClipboardCheck className="h-12 w-12 text-muted-foreground" />}
              title="暂无待复核订单"
              description="拣货员将货品全部放入分拣格后，订单会自动出现在这里等待复核确认"
            />
          )}
          {!listLoading && !listError && checkingTasks.length > 0 && (
            <>
              <div className="flex items-center justify-between px-0.5">
                <p className="text-xs font-semibold text-muted-foreground">{canCheck ? '待复核订单 · 点选或扫格号进入' : '待复核订单 · 点选查看进度'}</p>
                <span className="text-xs tabular-nums text-muted-foreground">{checkingTasks.length} 单</span>
              </div>
              <div className="space-y-2.5">
                {checkingTasks.map((t: WarehouseTask) => {
                  const totalReq = roundQuantity(t.totalRequired ?? 0)
                  const totalChecked = roundQuantity(t.totalChecked ?? 0)
                  const remaining = Math.max(0, roundQuantity(totalReq - totalChecked))
                  const pct = totalReq > 0 ? Math.min(100, Math.round((totalChecked / totalReq) * 100)) : 0
                  const itemCount = t.itemCount ?? 0
                  return (
                    <PdaTaskListCard
                      key={t.id}
                      prefixBadge={t.sortingBinCode ? (
                        <span className="rounded-md bg-success/15 px-2 py-0.5 font-mono text-xs font-bold text-success-ink">
                          {t.sortingBinCode}
                        </span>
                      ) : undefined}
                      code={t.taskNo}
                      badges={
                        <>
                          <SoftStatusLabel label="待复核" tone="active" className="shrink-0" />
                          {t.priority === 1 && <SoftStatusLabel label="加急" tone="danger" className="shrink-0" />}
                        </>
                      }
                      actionLabel={canCheck ? '核对确认 →' : '查看进度 →'}
                      title={t.customerName || '未知客户'}
                      meta={[t.warehouseName, t.saleOrderNo ? `销售单 ${t.saleOrderNo}` : null].filter(Boolean).join(' · ')}
                      remark={t.remark}
                      progress={totalReq > 0 ? {
                        summary: `已核 ${formatQty(totalChecked)} / 共 ${formatQty(totalReq)}`,
                        trailing: `待核 ${formatQty(remaining)}`,
                        trailingTone: remaining > 0 ? 'primary' : 'success',
                        pct,
                      } : null}
                      footerLeft={itemCount > 0 ? `${itemCount} 种商品` : undefined}
                      time={t.createdAt}
                      onClick={() => {
                        clear()
                        setDoneTask(null)
                        onSelectTask(t.id)
                      }}
                    />
                  )
                })}
              </div>
            </>
          )}
        </div>
        {canCheck ? (
          <PdaBottomBar>
            {flash && <div><PdaFlash flash={flash} inline /></div>}
            <PdaScanner
              onScan={handleSelectScan}
              placeholder="扫描分拣格码（如 S03）开始复核"
              disabled={listLoading || listError}
            />
          </PdaBottomBar>
        ) : (
          <div className="mx-auto w-full max-w-md px-4 pb-6">
            <p className="rounded-xl border border-border bg-muted/40 px-3 py-2 text-center text-xs text-muted-foreground">
              当前为同仓只读查看模式，请由复核员扫码复核。
            </p>
          </div>
        )}
      </>
    )
  }

  // ── 已选中订单：逐件扫条码确认商品无误 ──────────────────────────────────────
  return (
    <>
      <div className="flex-1 flex flex-col w-full pb-8">
        <div className="max-w-md mx-auto flex-1 px-4 pt-3 space-y-3 w-full">
          {!taskLoading && !taskError && task && (
            <div className="rounded-2xl border border-border bg-card px-3.5 py-3 space-y-2">
              <div className="flex min-w-0 items-start gap-2.5">
                {task.sortingBinCode && (
                  <div className="flex shrink-0 flex-col items-center justify-center rounded-xl border border-success/30 bg-success/10 px-2.5 py-1.5 text-center">
                    <span className="text-xs leading-tight text-success-ink">分拣格{' '}</span>
                    <span className="font-mono text-base font-bold leading-tight text-success-ink">
                      {task.sortingBinCode}
                    </span>
                  </div>
                )}
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <p className="font-mono text-sm font-semibold text-foreground [overflow-wrap:anywhere]">
                      {task.saleOrderNo || task.taskNo}
                    </p>
                    {task.priority === 1 && <SoftStatusLabel label="加急" tone="danger" />}
                  </div>
                  <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                    {[task.customerName, task.warehouseName].filter(Boolean).join(' · ')}
                  </p>
                  {task.saleOrderNo && task.saleOrderNo !== task.taskNo && (
                    <p className="font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">
                      {task.taskNo}
                    </p>
                  )}
                </div>
              </div>
              <div className="flex items-center justify-between border-t border-border/60 pt-2 text-xs tabular-nums text-muted-foreground">
                <span>复核确认进度</span>
                <span className="font-semibold text-foreground">
                  {hasBarcodeList
                    ? `${confirmedCount} / ${totalCount} 码 (${checkPct}%)`
                    : `${formatQty(totalChecked)} / ${formatQty(totalReq)} (${checkPct}%)`}
                </span>
              </div>
            </div>
          )}

          <PdaCriticalActionNotice
            blockedReason={checkAction.blockedReason}
            pendingRecord={checkAction.pendingRecord}
            confirming={checkAction.confirming}
            phase={checkAction.phase}
            phaseMessage={checkAction.phaseMessage}
            lastErrorMessage={checkAction.lastErrorMessage}
            onConfirm={() => {
              void checkAction.confirmPending().then((status) => {
                if (!status) return
                if (status.status === 'pending') warn(formatPdaErrorMessage(status.message, '系统还未确认结果，请稍后再查'))
                if (status.status === 'state_unconfirmed') warn(formatPdaErrorMessage(status.message, '任务状态还未确认，请稍后再查'))
                if (status.status === 'not_found') warn(formatPdaErrorMessage(status.message, '未找到上次复核记录，请先刷新核对'))
                if (status.status === 'failed') err(formatPdaErrorMessage(status.message, '复核扫码失败，请重试'))
              })
            }}
            onClear={() => checkAction.clearPending()}
            onDismissError={() => checkAction.clearError()}
          />

          {taskLoading && <PdaLoading className="h-32" />}
          {taskError && <PdaQueryError onRetry={() => { void refetchTask() }} />}

          {!taskLoading && !taskError && task && (
            <>
              {task.status !== WT_STATUS.CHECKING ? (
                <PdaCard className="space-y-3">
                  <p className="text-sm font-semibold text-foreground">
                    当前状态：{task.statusName}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {task.status === WT_STATUS.PACKING
                      ? (canPack ? '本单已复核，可以装箱。' : '本单已复核，等待装箱。')
                      : '仅「待复核」状态的订单需要复核扫码。'}
                  </p>
                  {task.status === WT_STATUS.PACKING && (
                    <Button size="pda" className="w-full" onClick={() => navigate(`/pda/pack/${task.id}`)}>
                      {canPack ? '去打包装箱 →' : '查看装箱进度 →'}
                    </Button>
                  )}
                </PdaCard>
              ) : (
                <div className="space-y-3">
                  {/* 默认仅展示未确认条码，消除二层筛选 tab 占位 */}
                  <section className="space-y-1.5" aria-label="未确认">
                    <div className="flex items-center justify-between px-1">
                      <p className="text-xs font-semibold text-destructive-ink">未确认</p>
                      <span className="text-xs tabular-nums text-muted-foreground">
                        {unconfirmedRows.length} {hasBarcodeList ? '码' : '项'}
                      </span>
                    </div>
                    {unconfirmedRows.length === 0 ? (
                      <div className="rounded-2xl border border-border bg-card px-3.5 py-3 text-xs text-muted-foreground">
                        全部条码已确认
                      </div>
                    ) : (
                      <div className="overflow-hidden rounded-2xl border border-destructive/30 bg-card divide-y divide-border/60">
                        {unconfirmedRows.map((row) => (
                          <div key={row.key} className="p-3.5 space-y-2">
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0 flex-1 space-y-0.5">
                                {row.barcode && (
                                  <p className="font-mono text-xs font-semibold text-muted-foreground [overflow-wrap:anywhere]">
                                    {row.isPickLabel ? '取货码' : '整箱'} {row.barcode}
                                  </p>
                                )}
                                <PdaProductIdentity code={row.productCode} name={row.productName} view="detail" />
                                {(row.articleNumber || row.spec || row.color) && (
                                  <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                                    {[row.articleNumber, row.spec, row.color].filter(Boolean).join(' / ')}
                                  </p>
                                )}
                              </div>
                              <span className="shrink-0 rounded-md bg-destructive/10 px-2 py-0.5 text-xs font-semibold tabular-nums text-destructive-ink">
                                未确认 · {formatQty(row.qty)} {row.unit}
                              </span>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </section>

                  {confirmedRows.length > 0 && (
                    <div className="space-y-2">
                      <button
                        type="button"
                        aria-expanded={confirmedOpen}
                        onClick={() => setConfirmedOpen(v => !v)}
                        className="flex min-h-11 w-full items-center justify-between rounded-xl border border-border/70 bg-muted/40 px-3.5 py-2 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <span className="tabular-nums">已确认（{confirmedRows.length} {hasBarcodeList ? '码' : '项'}）· 展开查看</span>
                        {confirmedOpen
                          ? <ChevronUp className="h-4 w-4 shrink-0" aria-hidden="true" />
                          : <ChevronDown className="h-4 w-4 shrink-0" aria-hidden="true" />}
                      </button>
                      {confirmedOpen && (
                        <section className="space-y-1.5" aria-label="已确认">
                          <div className="overflow-hidden rounded-2xl border border-success/30 bg-card divide-y divide-border/60">
                            {confirmedRows.map((row) => (
                              <div key={row.key} className="p-3.5 space-y-2">
                                <div className="flex items-start justify-between gap-2">
                                  <div className="min-w-0 flex-1 space-y-0.5">
                                    {row.barcode && (
                                      <p className="font-mono text-xs font-semibold text-muted-foreground [overflow-wrap:anywhere]">
                                        {row.isPickLabel ? '取货码' : '整箱'} {row.barcode}
                                      </p>
                                    )}
                                    <PdaProductIdentity code={row.productCode} name={row.productName} view="detail" />
                                    {(row.articleNumber || row.spec || row.color) && (
                                      <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                                        {[row.articleNumber, row.spec, row.color].filter(Boolean).join(' / ')}
                                      </p>
                                    )}
                                  </div>
                                  <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-success/10 px-2 py-0.5 text-xs font-semibold tabular-nums text-success-ink">
                                    <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                                    已确认 · {formatQty(row.qty)} {row.unit}
                                  </span>
                                </div>
                                {(row.checkerName || row.checkedAt) && (
                                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                                    {row.checkerName && <span>复核人：{row.checkerName}</span>}
                                    {row.checkedAt && <span className="tabular-nums">{formatShortTime(row.checkedAt)}</span>}
                                  </div>
                                )}
                              </div>
                            ))}
                          </div>
                        </section>
                      )}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {canCheck ? (
        <PdaBottomBar>
          {flash && <div><PdaFlash flash={flash} inline /></div>}
          <PdaScanner
            onScan={handleCheckScan}
            resolution={pendingScanKey && checkAction.phase === 'failed'
              ? { requestKey: pendingScanKey, outcome: 'rejected' } : scanResolution}
            placeholder="扫整箱码或取货码确认商品无误"
            busy={scanning}
            disabled={taskLoading || taskError || !task || task.status !== WT_STATUS.CHECKING || scanning || checkAction.submitBlocked}
            onDuplicate={() => err('重复扫码，请稍候')}
          />
        </PdaBottomBar>
      ) : (
        <div className="mx-auto w-full max-w-md px-4 pb-6">
          <p className="rounded-xl border border-border bg-muted/40 px-3 py-2 text-center text-xs text-muted-foreground">
            当前为同仓只读查看模式，请由复核员扫码确认。
          </p>
        </div>
      )}
    </>
  )
}
