import { pdaWorkRead } from '@/hooks/usePdaWorkResume'
import { progressPercent } from '@/lib/progressPercent'
import { ArrowDownToLine } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import PdaHeader, { PdaRefreshButton } from '@/components/pda/PdaHeader'
import PdaTaskListCard from '@/components/pda/PdaTaskListCard'
import { PdaListSkeleton, PdaEmptyCard, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import type { StatusTone } from '@/lib/statusTone'
import { qty as formatQty } from '@/lib/format'
import { roundQuantity } from '@/lib/qtyStep'
import { getPdaReturnTasksApi, type ReturnTask } from '@/api/returns'
import { usePdaWriteAccess } from '@/hooks/usePdaWriteAccess'
import { PERMISSIONS } from '@/lib/permission-codes'

/** return_tasks 内联状态机：1待收货 2收货中 3待质检 4待上架 5已完成 6已取消 */
const STATUS_TONE: Record<number, StatusTone> = {
  1: 'draft', 2: 'active', 3: 'warning', 4: 'active', 5: 'success', 6: 'danger',
}

function deriveReturnProgress(task: ReturnTask) {
  const expected = roundQuantity(task.totalExpected ?? 0)
  const received = roundQuantity(task.totalReceived ?? 0)
  const checked = roundQuantity(task.totalChecked ?? 0)
  const rejected = roundQuantity(task.totalRejected ?? 0)
  const qualified = Math.max(0, roundQuantity(checked - rejected))
  const putaway = roundQuantity(task.totalPutaway ?? 0)

  if (task.status === 4) {
    const remaining = Math.max(0, roundQuantity(qualified - putaway))
    const pct = progressPercent(putaway, qualified)
    return {
      summary: `已上架 ${formatQty(putaway)} / 合格 ${formatQty(qualified)}`,
      trailing: remaining > 0 ? `待上 ${formatQty(remaining)}` : '待收口',
      extra: rejected > 0 ? `不合格 ${formatQty(rejected)}` : null,
      pct,
    }
  }
  if (task.status === 3) {
    const remaining = Math.max(0, roundQuantity(received - checked))
    const pct = progressPercent(checked, received)
    return {
      summary: `已收 ${formatQty(received)} · 合格 ${formatQty(qualified)}${rejected > 0 ? ` · 不合格 ${formatQty(rejected)}` : ''}`,
      trailing: `待检 ${formatQty(remaining)}`,
      extra: null,
      pct,
    }
  }
  const remaining = Math.max(0, roundQuantity(expected - received))
  const pct = progressPercent(received, expected)
  return {
    summary: `已收 ${formatQty(received)} / 应退 ${formatQty(expected)}`,
    trailing: `待收 ${formatQty(remaining)}`,
    extra: null,
    pct,
  }
}

function TaskCard({ task, canExecute }: { task: ReturnTask; canExecute: boolean }) {
  const nav = useNavigate()
  const canEnter = [1, 2, 3, 4].includes(task.status)
  const actionLabel = task.status === 4 ? '去上架 →' : task.status === 3 ? '去质检 →' : '去收货 →'
  const itemCount = task.itemCount ?? 0
  const progress = itemCount > 0 ? deriveReturnProgress(task) : null

  return (
    <PdaTaskListCard
      code={task.taskNo}
      badges={(!canEnter || !canExecute || task.status === 2) && <SoftStatusLabel label={task.statusName} tone={STATUS_TONE[task.status] ?? 'draft'} className="shrink-0" />}
      actionLabel={canEnter ? (canExecute ? actionLabel : '查看进度 →') : undefined}
      title={task.partyName || task.returnNo}
      meta={[task.warehouseName, task.returnNo ? `退货单 ${task.returnNo}` : null].filter(Boolean).join(' · ')}
      remark={task.remark}
      progress={progress ? {
        summary: progress.summary,
        trailing: progress.trailing,
        pct: progress.pct > 0 ? progress.pct : undefined,
      } : null}
      footerLeft={progress?.extra || (itemCount > 0 ? `${itemCount} 种商品` : '退货作业')}
      time={task.submittedAt || task.createdAt}
      onClick={canEnter ? () => {
        if (task.status <= 3) nav(`/pda/sale-return/${task.id}/receive`)
        else nav(`/pda/sale-return/${task.id}/putaway`)
      } : undefined}
    />
  )
}

export default function PdaSaleReturnListPage() {
  const nav = useNavigate()
  const canExecute = usePdaWriteAccess(PERMISSIONS.RETURN_ORDER_EXECUTE)
  const isOnline = useNetworkStatus() === 'online'
  const { data: tasks, isLoading, isFetching, isError, refetch } = useQuery({
    queryKey: ['pda-return-tasks'],
    // 重进列表必须立刻取最新数据（2026-09-17 验收 ISSUE-017）
    refetchOnMount: 'always',
    ...pdaWorkRead,
    queryFn: getPdaReturnTasksApi,
    refetchInterval: isOnline ? 15_000 : false,
  })

  return (
    <div className="flex min-h-screen flex-col bg-background">
      <PdaHeader
        title="销售退货"
        onBack={() => nav('/pda')}
        right={<PdaRefreshButton loading={isFetching} onRefresh={() => refetch()} />}
      />
      <div className="flex-1 overflow-y-auto px-4 py-4 pb-[max(1.5rem,var(--pda-padding-bottom,0px))] max-w-md mx-auto w-full space-y-3">
        {!isLoading && !isError && tasks && tasks.length > 0 && (
          <p className="text-xs text-muted-foreground tabular-nums">{tasks.length} 个待处理退货任务</p>
        )}
        {isLoading && <PdaListSkeleton />}
        {isError && <PdaQueryError onRetry={() => { void refetch() }} />}
        {!isLoading && !isError && (!tasks || tasks.length === 0) && (
          <PdaEmptyCard icon={<ArrowDownToLine className="h-12 w-12 text-muted-foreground" />} title="暂无退货任务" description="请在 ERP 端确认退货单并提交到 PDA" />
        )}
        {!isError && tasks?.map(t => <TaskCard key={t.id} task={t} canExecute={canExecute} />)}
      </div>
    </div>
  )
}
