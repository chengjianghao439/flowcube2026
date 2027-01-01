import { pdaWorkRead } from '@/hooks/usePdaWorkResume'
import { PdaTaskCount } from '@/components/pda/PdaTaskCount'
/**
 * PDA 收货任务列表
 * 路由：/pda/inbound
 */
import { waitingBoxSummary } from './waitingBoxSummary'
import { progressPercent } from '@/lib/progressPercent'
import { Inbox } from 'lucide-react'
import { useMemo } from 'react'
import { useNavigate } from 'react-router-dom'
import { useInfiniteQuery } from '@tanstack/react-query'
import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import { getInboundTasksApi } from '@/api/inbound-tasks'
import { usePdaWriteAccess } from '@/hooks/usePdaWriteAccess'
import { PERMISSIONS } from '@/lib/permission-codes'
import type { InboundTask } from '@/types/inbound-tasks'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import type { StatusTone } from '@/lib/statusTone'
import { Button } from '@/components/ui/button'
import PdaHeader, { PdaRefreshButton } from '@/components/pda/PdaHeader'
import PdaTaskListCard from '@/components/pda/PdaTaskListCard'
import { PdaEmptyCard, PdaListSkeleton, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { qty as formatQty } from '@/lib/format'
import { roundQuantity } from '@/lib/qtyStep'

const INBOUND_PAGE_SIZE = 100

/** 1待收货 2收货中 3待上架 4已完成 5已取消 */
const STATUS_TONE: Record<number, StatusTone> = {
  1: 'draft', 2: 'active', 3: 'active', 4: 'success', 5: 'danger',
}

function InboundCard({ task, canReceive, canPutaway, onTap, onPutaway }: {
  task: InboundTask
  canReceive: boolean
  canPutaway: boolean
  onTap: () => void
  onPutaway: () => void
}) {
  const totalOrdered = roundQuantity(task.orderedQty ?? task.items?.reduce((s, i) => s + i.orderedQty, 0) ?? 0)
  const totalReceived = roundQuantity(task.receivedQty ?? task.items?.reduce((s, i) => s + i.receivedQty, 0) ?? 0)
  const remaining = Math.max(0, roundQuantity(totalOrdered - totalReceived))
  const pct = progressPercent(totalReceived, totalOrdered)
  const lineCount = task.lineCount ?? task.items?.length ?? 0
  const waitingContainers = task.putawaySummary?.waitingContainers ?? 0

  const isWaitingPutaway = task.status === 3
  const putawayLabel = canPutaway ? '扫码上架' : '查看上架进度'
  const receiveLabel = !canReceive ? '查看收货进度' : task.status === 2 ? '继续收货' : '开始收货'

  return (
    <PdaTaskListCard
      code={task.taskNo}
      badges={
        <SoftStatusLabel
          label={task.receiptStatus?.label ?? task.statusName}
          tone={STATUS_TONE[task.status] ?? 'draft'}
          className="shrink-0"
        />
      }
      actionLabel={`${isWaitingPutaway ? putawayLabel : receiveLabel} →`}
      title={task.supplierName ?? '未知供应商'}
      meta={[task.warehouseName, task.purchaseOrderNo ? `采购单 ${task.purchaseOrderNo}` : null].filter(Boolean).join(' · ')}
      extraMeta={
        <>
          <p className="text-muted-foreground tabular-nums">
            标签 · {task.printStatus?.label ?? '—'}
            {(isWaitingPutaway || task.exceptionFlags?.hasException) && ` · ${task.putawayStatus?.label ?? '—'}`}
            {isWaitingPutaway && waitingContainers > 0 && ` · ${waitingBoxSummary(task)}`}
          </p>
          {task.exceptionFlags?.hasException && (
            <p className="text-destructive-ink">有打印或上架异常，请查看详情；收货阶段不变</p>
          )}
        </>
      }
      remark={task.remark}
      progress={{
        summary: `已收 ${formatQty(totalReceived)} / 应到 ${formatQty(totalOrdered)}`,
        trailing: `未收 ${formatQty(remaining)}`,
        trailingTone: remaining > 0 ? 'primary' : 'success',
        pct,
      }}
      footerLeft={lineCount > 0 ? `${lineCount} 种商品` : undefined}
      time={task.submittedAt || task.createdAt}
      onClick={isWaitingPutaway ? onPutaway : onTap}
      secondaryAction={
        task.status === 2 && waitingContainers > 0
          ? { label: `${putawayLabel} · ${waitingBoxSummary(task)} →`, onClick: onPutaway }
          : undefined
      }
    />
  )
}

export default function PdaInboundPage() {
  const navigate = useNavigate()
  const canReceive = usePdaWriteAccess(PERMISSIONS.INBOUND_RECEIVE_EXECUTE)
  const canPutaway = usePdaWriteAccess(PERMISSIONS.INBOUND_PUTAWAY_EXECUTE)
  const isOnline = useNetworkStatus() === 'online'
  const {
    data,
    isLoading,
    isFetching,
    isFetchingNextPage,
    isError,
    isFetchNextPageError,
    hasNextPage,
    fetchNextPage,
    refetch,
  } = useInfiniteQuery({
    queryKey: ['pda-inbound-tasks'],
    // 重进列表必须立刻取最新数据（2026-09-17 验收 ISSUE-017：新派发单据长时间看不到）
    refetchOnMount: 'always',
    ...pdaWorkRead,
    initialPageParam: 1,
    // 仅查已下发到 PDA 的待收货/收货中（status 1、2，submittedOnly=1），避免草稿挤占分页配额
    queryFn: ({ pageParam }) =>
      getInboundTasksApi(
        { page: pageParam, pageSize: INBOUND_PAGE_SIZE, status: [1, 2], submittedOnly: 1 },
        { listMode: 'paged', skipGlobalError: true },
      ),
    getNextPageParam: (lastPage, allPages) => {
      const total = Number(lastPage?.pagination?.total ?? 0)
      const loaded = allPages.reduce((sum, page) => sum + (page?.list?.length ?? 0), 0)
      const lastLen = lastPage?.list?.length ?? 0
      if (lastLen === 0 || loaded >= total) return undefined
      return allPages.length + 1
    },
    refetchInterval: isOnline ? 30_000 : false,
  })
  const tasks = useMemo(() => {
    const seen = new Set<number>()
    const out: InboundTask[] = []
    for (const page of data?.pages ?? []) {
      for (const task of page?.list ?? []) {
        if (!task.submittedAt || seen.has(task.id)) continue
        seen.add(task.id)
        out.push(task)
      }
    }
    return out
  }, [data?.pages])
  const totalCount = useMemo(() => {
    const serverTotal = data?.pages?.[0]?.pagination?.total
    if (typeof serverTotal === 'number' && Number.isFinite(serverTotal) && serverTotal >= tasks.length) {
      return serverTotal
    }
    return tasks.length
  }, [data?.pages, tasks.length])
  const initialLoadError = isError && tasks.length === 0
  const nextPageError = isFetchNextPageError && tasks.length > 0
  const refetchError = isError && !isFetchNextPageError && tasks.length > 0

  return (
    <div className="min-h-screen bg-background">
      <PdaHeader title="收货订单" onBack={() => navigate('/pda')} right={<PdaRefreshButton loading={isFetching && !isFetchingNextPage} onRefresh={() => refetch()} />} />
      <div className="max-w-md mx-auto px-4 py-4 pb-[max(1.5rem,var(--pda-padding-bottom,0px))] space-y-3">
        {!isLoading && !initialLoadError && tasks.length > 0 && (
          <PdaTaskCount label="待收货" total={totalCount} unit="个任务" shown={hasNextPage ? tasks.length : undefined} />
        )}
        {isLoading && <PdaListSkeleton />}
        {initialLoadError && <PdaQueryError onRetry={() => { void refetch() }} />}
        {!isLoading && !initialLoadError && tasks.length === 0 && (
          <PdaEmptyCard
            icon={<Inbox className="h-12 w-12 text-muted-foreground" />}
            title="暂无待收货订单"
            description="已收完的订单会自动转入「扫码上架」；新收货单请在 ERP 下发并提交到 PDA"
          />
        )}
        {!initialLoadError && refetchError && (
          <div role="alert" className="rounded-2xl border border-destructive/35 bg-destructive/10 px-3.5 py-3 flex items-center justify-between gap-3 text-xs text-destructive-ink">
            <span className="min-w-0">刷新失败，已保留当前 {tasks.length} 个任务</span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={isFetching && !isFetchingNextPage}
              onClick={() => { void refetch() }}
            >
              {isFetching && !isFetchingNextPage ? '刷新中…' : '重新刷新'}
            </Button>
          </div>
        )}
        {!initialLoadError && tasks.map((t: InboundTask) => (
          <InboundCard
            key={t.id}
            task={t}
            canReceive={canReceive}
            canPutaway={canPutaway}
            onPutaway={() => navigate(`/pda/putaway/${t.id}`)}
            onTap={() => navigate(`/pda/receive/${t.id}`)}
          />
        ))}
        {!initialLoadError && nextPageError && (
          <div role="alert" className="rounded-2xl border border-destructive/35 bg-destructive/10 px-3.5 py-3 flex items-center justify-between gap-3 text-xs text-destructive-ink">
            <span className="min-w-0">下一页加载失败，已保留当前 {tasks.length} 个任务</span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={isFetchingNextPage}
              onClick={() => { void fetchNextPage() }}
            >
              {isFetchingNextPage ? '加载中…' : '重试下一页'}
            </Button>
          </div>
        )}
        {!initialLoadError && !nextPageError && hasNextPage && (
          <Button
            type="button"
            variant="outline"
            size="pda"
            className="w-full"
            disabled={isFetchingNextPage}
            onClick={() => { void fetchNextPage() }}
          >
            {isFetchingNextPage ? '加载中…' : `加载更多（已显示 ${tasks.length} / 共 ${totalCount}）`}
          </Button>
        )}
      </div>
    </div>
  )
}
