import PdaOverviewText from '@/components/pda/PdaOverviewText'
import PdaProductIdentity from '@/components/pda/PdaProductIdentity'
/**
 * PDA 复核作业
 * 路由：/pda/check  或  /pda/check?taskId=X
 *
 * 须扫描拣货阶段使用过的库存条码 / 塑料盒条码（I/B，兼容旧版 CNT），由后端按库存单元累加 checked_qty；禁止手填。
 */
import { CircleCheck, ClipboardList } from 'lucide-react'
import { useState, useCallback, useRef, useEffect } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { parseBarcode } from '@/utils/barcode'
import PdaScanner, { type PdaScanOutcome } from '@/components/pda/PdaScanner'
import PdaHeader, { PdaRefreshButton } from '@/components/pda/PdaHeader'
import PdaCard from '@/components/pda/PdaCard'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaFlash from '@/components/pda/PdaFlash'
import { PdaEmptyCard, PdaLoading, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { Button } from '@/components/ui/button'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { getTasksApi, getTaskByIdApi, submitCheckScanApi } from '@/api/warehouse-tasks'
import { WT_PRIORITY_TONE, WT_STATUS } from '@/constants/warehouseTaskStatus'
import type { WarehouseTask, WarehouseTaskItem } from '@/api/warehouse-tasks'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import { useCriticalPdaAction } from '@/hooks/useCriticalPdaAction'
import PdaCriticalActionNotice from '@/components/pda/PdaCriticalActionNotice'
import { PdaTaskState } from '@/components/pda/PdaTaskState'
import { stateConfirmedMessage, taskReachedStatus } from '@/lib/pdaCriticalState'
import PdaNextStep from '@/components/pda/PdaNextStep'
import { PERMISSIONS } from '@/lib/permission-codes'

interface CheckItem extends WarehouseTaskItem {
  checkedQty: number
}

type Step = 'select-task' | 'checking' | 'done'

function readPositiveId(value: string | undefined | null): number {
  const n = Number(value)
  return Number.isInteger(n) && n > 0 ? n : 0
}

function TaskSelectStep({
  onSelect,
}: {
  onSelect: (task: WarehouseTask) => void
}) {
  const navigate = useNavigate()
  const isOnline = useNetworkStatus() === 'online'
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['pda-check-tasks'],
    // 重进列表必须立刻取最新数据（2026-09-17 验收 ISSUE-017：新派发单据长时间看不到）
    refetchOnMount: 'always',
    refetchInterval: isOnline ? 20_000 : false,
    queryFn: () => getTasksApi({ status: WT_STATUS.CHECKING, pageSize: 200 }),
  })

  const tasks = data?.list ?? []

  return (
    <div className="flex min-h-screen flex-col bg-background">
      <PdaHeader
        title="选择复核任务"
        onBack={() => navigate('/pda')}
        right={
          <div className="flex items-center gap-2">
            <span className="text-xs text-muted-foreground">{tasks.length} 个待复核</span>
            <PdaRefreshButton onRefresh={() => { void refetch() }} />
          </div>
        }
      />
      <div className="flex-1 overflow-y-auto">
        <div className="max-w-md mx-auto px-4 py-4 space-y-3">

          {isLoading && <PdaLoading className="h-40" />}
          {isError && <PdaQueryError onRetry={() => { void refetch() }} />}
          {!isLoading && !isError && tasks.length === 0 && (
            <PdaEmptyCard icon={<CircleCheck className="h-12 w-12 text-muted-foreground" />} title="暂无待复核任务" description="分拣完成后自动出现在这里" />
          )}

          {!isError && tasks.map(task => {
            const total   = task.items?.reduce((s, i) => s + i.requiredQty, 0) ?? 0
            const checked = task.items?.reduce((s, i) => s + ((i as CheckItem).checkedQty ?? 0), 0) ?? 0
            const pct = total > 0 ? Math.round(checked / total * 100) : 0
            return (
              <PdaCard key={task.id} onClick={() => onSelect(task)} className="w-full text-left space-y-2">
                <div className="flex items-center justify-between">
                  <p className="font-mono text-sm font-semibold text-foreground">{task.taskNo}</p>
                  <SoftStatusLabel label={task.priorityName} tone={WT_PRIORITY_TONE[task.priority] ?? 'draft'} />
                </div>
                <PdaOverviewText>{task.customerName || '未知客户'}</PdaOverviewText>
                <p className="text-xs text-muted-foreground">{task.warehouseName}</p>
                {pct > 0 && (
                  <div>
                    <div className="flex justify-between text-xs text-muted-foreground mb-1"><span>已复核</span><span>{pct}%</span></div>
                    <div className="h-1 rounded-full bg-muted"><div className="h-1 rounded-full bg-primary transition-all motion-reduce:transition-none" style={{ width: `${pct}%` }} /></div>
                  </div>
                )}
              </PdaCard>
            )
          })}
        </div>
      </div>
    </div>
  )
}

function CheckItemRow({ item }: { item: CheckItem }) {
  const checkedQty = item.checkedQty ?? 0
  const matchPick  = checkedQty === item.pickedQty && item.pickedQty > 0
  const done       = matchPick

  return (
    <div className={`rounded-2xl border p-4 transition-all motion-reduce:transition-none ${
      done ? 'border-success/30 bg-success/10' : 'border-border bg-card'
    }`}>
      <div className="flex items-start justify-between mb-2">
        <div className="flex-1 min-w-0">
          <PdaProductIdentity code={item.productCode} name={item.productName} view="detail" />
        </div>
        {done
          ? <SoftStatusLabel label="✓ 已核齐" tone="success" className="ml-2 shrink-0" />
          : null}
      </div>

      <div className="flex items-center gap-3 text-sm">
        <div className="text-center">
          <p className="text-xs text-muted-foreground">需求</p>
          <p className="font-bold text-foreground">{item.requiredQty}</p>
        </div>
        <div className="h-6 w-px bg-border" />
        <div className="text-center">
          <p className="text-xs text-muted-foreground">已拣</p>
          <p className="font-semibold text-foreground">{item.pickedQty}</p>
        </div>
        <div className="h-6 w-px bg-border" />
        <div className="text-center flex-1">
          <p className="text-xs text-muted-foreground">已核</p>
          <p className="font-bold text-primary">{checkedQty}</p>
        </div>
        <span className="text-xs text-muted-foreground shrink-0">{item.unit}</span>
      </div>
    </div>
  )
}

export default function PdaCheckPage() {
  const navigate   = useNavigate()
  const [params]   = useSearchParams()
  const routeParams = useParams()
  const qc         = useQueryClient()
  const routeTaskId = readPositiveId(routeParams.id) || readPositiveId(params.get('taskId'))

  const [step, setStep]           = useState<Step>(
    routeTaskId ? 'checking' : 'select-task',
  )
  const [selectedTask, setSelectedTask] = useState<WarehouseTask | null>(null)
  const [allChecked, setAllChecked]     = useState(false)
  const taskId = routeTaskId || selectedTask?.id || 0
  const currentTaskId = useRef(taskId)
  currentTaskId.current = taskId
  const [confirmedTaskId, setConfirmedTaskId] = useState<number | null>(null)
  const [packTaskId, setPackTaskId] = useState<number | null>(null)

  const goSelectTask = useCallback(() => {
    setSelectedTask(null)
    setAllChecked(false)
    setConfirmedTaskId(null)
    setPackTaskId(null)
    setStep('select-task')
    navigate('/pda/check')
  }, [navigate])

  useEffect(() => {
    if (!routeTaskId) {
      setSelectedTask(null)
      setAllChecked(false)
      setConfirmedTaskId(null)
      setPackTaskId(null)
      setStep('select-task')
      return
    }
    setSelectedTask(prev => (prev && prev.id !== routeTaskId ? null : prev))
    setAllChecked(false)
    setStep('checking')
  }, [routeTaskId])

  const { flash, ok, err, warn } = usePdaFeedback()
  const checkAction = useCriticalPdaAction<{
    allChecked: boolean
  }>({
    action: `warehouse.check-scan.${taskId}`,
    requestAction: 'scan-log.check',
    label: `复核任务 ${taskId}`,
    onConfirmed: async (payload) => {
      await qc.invalidateQueries({ queryKey: ['pda-check-task', taskId] })
      await qc.invalidateQueries({ queryKey: ['pda-check-tasks'] })
      if (payload.allChecked) {
        if (currentTaskId.current !== taskId) return
        setConfirmedTaskId(taskId)
        setPackTaskId(null)
        setAllChecked(true)
        setStep('done')
        ok('✓ 复核完成')
        // 回执确认与目标阶段读取各自独立；读取失败不能从离线缓存提供交接。
        try {
          const latest = await getTaskByIdApi(taskId, { skipGlobalError: true })
          if (currentTaskId.current === taskId && latest.id === taskId && latest.status === WT_STATUS.PACKING) setPackTaskId(taskId)
        } catch { /* 原复核结果保持，下一步等待服务端重新核对。 */ }
      } else {
        ok('✓ 已复核，继续扫下一件')
      }
    },
    resolveServerState: async () => {
      const latest = await getTaskByIdApi(taskId, { skipGlobalError: true })
      if (taskReachedStatus(latest, WT_STATUS.PACKING)) {
        return {
          effective: true,
          data: { allChecked: true },
          message: stateConfirmedMessage(`复核任务 ${taskId}`, latest.statusName),
        }
      }
      return { effective: false }
    },
  })

  const { data: taskDetail, isLoading: taskLoading, isError: taskError, error: taskLoadError } = useQuery({
    queryKey: ['pda-check-task', taskId],
    queryFn: () => getTaskByIdApi(taskId),
    enabled: taskId > 0,
  })

  const items: CheckItem[] = (taskDetail?.items ?? []) as CheckItem[]

  const scanMut = useMutation({
    mutationFn: async (barcode: string) => {
      if (!taskDetail) throw new Error('任务数据仍在加载，请稍后重试')
      if (taskDetail.status !== WT_STATUS.CHECKING) throw new Error('当前任务不是待复核状态，不能执行复核扫码')
      const result = await checkAction.run((requestKey, config) =>
        submitCheckScanApi(taskId, barcode, requestKey, config).then((res) => res!),
      )
      return result
    },
    onSuccess: (result) => {
      if (result.kind === 'pending') {
        warn('网络中断，复核结果待确认。请先确认结果，避免重复扫码。')
      }
    },
    onError: (e: unknown) => {
      err((e as { message?: string })?.message ?? '复核扫码失败')
    },
  })

  const handleScan = useCallback(async (raw: string): Promise<PdaScanOutcome> => {
    const b = raw.trim()
    if (!b) return 'ignored'
    if (taskLoading) {
      err('任务数据加载中，请稍后扫码')
      return 'rejected'
    }
    if (!taskDetail) {
      err('任务不存在或加载失败，请返回任务列表重新选择')
      return 'rejected'
    }
    if (taskDetail.status !== WT_STATUS.CHECKING) {
      err(`当前任务状态为「${taskDetail.statusName}」，不能执行复核`)
      return 'rejected'
    }
    if (parseBarcode(b).type !== 'container') {
      err('扫描库存条码')
      return 'rejected'
    }
    try {
      const res = await scanMut.mutateAsync(b)
      return res.kind === 'pending' ? 'ignored' : 'accepted'
    } catch {
      return 'rejected'
    }
  }, [err, scanMut, taskDetail, taskLoading])

  const totalPick   = items.reduce((s, i) => s + i.pickedQty, 0)
  const totalChecked = items.reduce((s, i) => s + (i.checkedQty ?? 0), 0)
  const pct         = totalPick > 0 ? Math.min(100, Math.round(totalChecked / totalPick * 100)) : 0
  const linesDone   = items.length > 0 && items.every(i => (i.checkedQty ?? 0) === i.pickedQty)

  const recoveryNotice = (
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
          if (status.status === 'pending') warn(status.message || '系统还未确认结果，请稍后再查')
          if (status.status === 'state_unconfirmed') warn(status.message)
          if (status.status === 'not_found') warn(status.message || '未找到上次复核记录；请刷新任务后再决定是否重扫')
          if (status.status === 'failed') err(status.message || '上次复核未成功，请检查后重试')
        })
      }}
      onClear={() => checkAction.clearPending()}
      onDismissError={() => checkAction.clearError()}
    />
  )

  if (step === 'select-task') {
    return (
      <>{recoveryNotice}<TaskSelectStep
        onSelect={task => {
          setSelectedTask(task)
          navigate(`/pda/check/${task.id}`)
          setStep('checking')
        }}
      /></>
    )
  }

  if (taskId <= 0) {
    return (
      <PdaTaskState
        notice={recoveryNotice}
        title="缺少复核任务"
        description="未找到复核任务信息，请返回列表重新选择。"
        actionText="选择任务"
        onAction={goSelectTask}
        secondaryText="返回工作台"
        onSecondary={() => navigate('/pda')}
      />
    )
  }

  if (taskLoading) {
    return (
      <div className="flex min-h-screen flex-col bg-background">
        <PdaHeader title="复核作业" onBack={goSelectTask} />
        {recoveryNotice}
        <div className="flex flex-1 items-center justify-center">
          <div className="space-y-3 text-center">
            <PdaLoading className="h-10" />
            <p className="text-sm text-muted-foreground">正在加载任务数据…</p>
          </div>
        </div>
      </div>
    )
  }

  if (taskError || !taskDetail) {
    return (
      <PdaTaskState
        notice={recoveryNotice}
        title="复核任务不存在"
        description={(taskLoadError as { message?: string })?.message || `未找到任务 #${taskId}，请确认任务是否已被删除或状态已变化。`}
        actionText="选择其他任务"
        onAction={goSelectTask}
        secondaryText="返回工作台"
        onSecondary={() => navigate('/pda')}
      />
    )
  }

  const currentDone = step === 'done' && confirmedTaskId === taskId
  if (!currentDone && taskDetail.status !== WT_STATUS.CHECKING) {
    return (
      <PdaTaskState
        notice={recoveryNotice}
        title="当前任务不能复核"
        description={`任务 ${taskDetail.taskNo} 当前状态为「${taskDetail.statusName}」。复核页只允许处理「待复核」任务，请选择其他待复核任务。`}
        actionText="选择其他任务"
        onAction={goSelectTask}
        secondaryText="返回工作台"
        onSecondary={() => navigate('/pda')}
      />
    )
  }

  if (currentDone) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center bg-background px-6 text-center">
        {recoveryNotice}
        {allChecked
          ? <CircleCheck className="mx-auto mb-6 h-20 w-20 text-success-ink" />
          : <ClipboardList className="mx-auto mb-6 h-20 w-20 text-muted-foreground" />}
        <h2 className="text-2xl font-bold text-foreground">
          {allChecked ? '复核完成！' : '已保存'}
        </h2>
        <p className="text-muted-foreground mt-2 mb-1">
          任务号：<span className="font-mono font-semibold text-foreground">{taskDetail?.taskNo}</span>
        </p>
        <p className="text-muted-foreground mb-8">
          {allChecked ? '任务已进入待打包' : `进度约 ${pct}%`}
        </p>
        <div className="flex flex-col gap-3 w-full max-w-xs">
          <PdaNextStep
            enabled={allChecked && packTaskId === taskId && taskDetail.id === taskId && !checkAction.submitBlocked && checkAction.networkStatus === 'online'}
            required={[PERMISSIONS.WAREHOUSE_TASK_VIEW, PERMISSIONS.WAREHOUSE_TASK_PACK]}
            to={`/pda/pack/${taskId}`} label="去打包"
          />
          {!allChecked && (
            <Button size="lg" variant="outline" className="px-3 flex-1" onClick={() => setStep('checking')}>
              继续复核
            </Button>
          )}
          <Button size="lg" variant="outline" className="px-3 flex-1" onClick={goSelectTask}>
            选择任务
          </Button>
          <Button size="lg" variant="outline" className="px-3 flex-1" onClick={() => navigate('/pda')}>
            返回工作台
          </Button>
        </div>
      </div>
    )
  }

  return (
    <div className="flex min-h-screen flex-col bg-background">

      <PdaHeader
        title={taskDetail?.taskNo ?? '…'}
        subtitle={taskDetail?.customerName}
        onBack={() => step === 'checking' ? goSelectTask() : navigate('/pda')}
        right={<SoftStatusLabel label="复核中" tone="active" />}
        progress={{ current: totalChecked, total: totalPick || 1, label: '复核进度（按已拣数量）' }}
      />

      <PdaFlash flash={flash} />

      <div className="flex-1 overflow-y-auto">
        <div className="max-w-md mx-auto px-4 py-4 space-y-3">
          {recoveryNotice}

          {taskLoading && (
            <div className="flex h-40 items-center justify-center">
              <div className="h-7 w-7 motion-safe:animate-spin rounded-full border-2 border-primary border-t-transparent" />
            </div>
          )}
          {items.map(item => (
            <CheckItemRow key={item.id} item={item} />
          ))}
          {!taskLoading && items.length > 0 && linesDone && (
            <p className="text-center text-xs text-success-ink font-medium">✓ 各明细实核数量与拣货数量一致</p>
          )}
        </div>
      </div>

      <PdaBottomBar>
        <PdaScanner onScan={handleScan} placeholder="扫描库存条码" busy={scanMut.isPending} disabled={scanMut.isPending || checkAction.submitBlocked} onDuplicate={() => err('重复扫码，请稍候')} />
      </PdaBottomBar>

    </div>
  )
}
