/**
 * PDA 收货任务列表
 * 路由：/pda/inbound
 */
import { Inbox } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import { getInboundTasksApi } from '@/api/inbound-tasks'
import type { InboundTask } from '@/types/inbound-tasks'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import type { StatusTone } from '@/lib/statusTone'
import PdaHeader, { PdaRefreshButton } from '@/components/pda/PdaHeader'
import PdaTaskListCard from '@/components/pda/PdaTaskListCard'
import { PdaEmptyCard, PdaListSkeleton, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { qty as formatQty } from '@/lib/format'
import { roundQuantity } from '@/lib/qtyStep'

/** 1待收货 2收货中 3待上架 4已完成 5已取消 */
const STATUS_TONE: Record<number, StatusTone> = {
  1: 'draft', 2: 'active', 3: 'active', 4: 'success', 5: 'danger',
}

function InboundCard({ task, onTap, onPutaway }: { task: InboundTask; onTap: () => void; onPutaway: () => void }) {
  const totalOrdered = roundQuantity(task.orderedQty ?? task.items?.reduce((s, i) => s + i.orderedQty, 0) ?? 0)
  const totalReceived = roundQuantity(task.receivedQty ?? task.items?.reduce((s, i) => s + i.receivedQty, 0) ?? 0)
  const remaining = Math.max(0, roundQuantity(totalOrdered - totalReceived))
  const pct = totalOrdered > 0 ? Math.min(100, Math.round((totalReceived / totalOrdered) * 100)) : 0
  const lineCount = task.lineCount ?? task.items?.length ?? 0
  const waitingContainers = task.putawaySummary?.waitingContainers ?? 0

  const isWaitingPutaway = task.status === 3
  const actionLabel = isWaitingPutaway ? '扫码上架 →' : task.status === 2 ? '继续收货 →' : '开始收货 →'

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
      actionLabel={actionLabel}
      title={task.supplierName ?? '未知供应商'}
      meta={[task.warehouseName, task.purchaseOrderNo ? `采购单 ${task.purchaseOrderNo}` : null].filter(Boolean).join(' · ')}
      extraMeta={
        <>
          <p className="text-muted-foreground tabular-nums">
            打印 {task.printStatus?.label ?? '—'} · 上架 {task.putawayStatus?.label ?? '—'} · 待上架 {formatQty(task.putawaySummary?.waitingQty ?? 0)}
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
          ? { label: `扫码上架（${waitingContainers} 箱待上） →`, onClick: onPutaway }
          : undefined
      }
    />
  )
}

export default function PdaInboundPage() {
  const navigate = useNavigate()
  const isOnline = useNetworkStatus() === 'online'
  const { data, isLoading, isFetching, isError, refetch } = useQuery({
    queryKey: ['pda-inbound-tasks'],
    // 重进列表必须立刻取最新数据（2026-09-17 验收 ISSUE-017：新派发单据长时间看不到）
    refetchOnMount: 'always',
    // 仅查待收货/收货中（status 1、2）；收货完毕进入待上架（status 3）后立即转入「扫码上架」页，不再滞留收货列表
    queryFn: () => getInboundTasksApi({ page: 1, pageSize: 500, status: [1, 2] }).then(r => r?.list ?? []),
    refetchInterval: isOnline ? 30_000 : false,
  })
  const tasks = (data ?? []).filter((t: InboundTask) => !!t.submittedAt)

  return (
    <div className="min-h-screen bg-background">
      <PdaHeader title="收货订单" onBack={() => navigate('/pda')} right={<PdaRefreshButton loading={isFetching} onRefresh={() => refetch()} />} />
      <div className="max-w-md mx-auto px-4 py-4 pb-[max(1.5rem,var(--pda-padding-bottom,0px))] space-y-3">
        {!isLoading && !isError && tasks.length > 0 && (
          <p className="text-xs text-muted-foreground tabular-nums">{tasks.length} 个待收货任务</p>
        )}
        {isLoading && <PdaListSkeleton />}
        {isError && <PdaQueryError onRetry={() => { void refetch() }} />}
        {!isLoading && !isError && tasks.length === 0 && (
          <PdaEmptyCard
            icon={<Inbox className="h-12 w-12 text-muted-foreground" />}
            title="暂无待收货订单"
            description="已收完的订单会自动转入「扫码上架」；新收货单请在 ERP 下发并提交到 PDA"
          />
        )}
        {!isError && tasks.map((t: InboundTask) => (
          <InboundCard
            key={t.id}
            task={t}
            onPutaway={() => navigate(`/pda/putaway/${t.id}`)}
            onTap={() => navigate(`/pda/receive/${t.id}`)}
          />
        ))}
      </div>
    </div>
  )
}
