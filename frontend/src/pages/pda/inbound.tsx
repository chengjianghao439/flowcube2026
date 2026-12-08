import PdaOverviewText from '@/components/pda/PdaOverviewText'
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
import { Button } from '@/components/ui/button'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import type { StatusTone } from '@/lib/statusTone'
import PdaHeader, { PdaRefreshButton } from '@/components/pda/PdaHeader'
import PdaCard from '@/components/pda/PdaCard'
import { PdaEmptyCard, PdaListSkeleton, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { qty as formatQty } from '@/lib/format'
import { roundQuantity } from '@/lib/qtyStep'
/** 1待收货 2收货中 3待上架 4已完成 5已取消 */
const STATUS_TONE: Record<number, StatusTone> = {
  1:'draft', 2:'active', 3:'active', 4:'success', 5:'danger'
}

function InboundCard({ task, onTap, onPutaway }: { task:InboundTask; onTap:()=>void; onPutaway:()=>void }) {
  const totalOrdered  = roundQuantity(task.orderedQty ?? task.items?.reduce((s,i)=>s+i.orderedQty,0) ?? 0)
  const totalReceived = roundQuantity(task.receivedQty ?? task.items?.reduce((s,i)=>s+i.receivedQty,0) ?? 0)
  const pct = totalOrdered > 0 ? Math.min(100, Math.round(totalReceived/totalOrdered*100)) : 0
  const isReady = task.status === 3

  return (
    <PdaCard>
      <div className="space-y-3">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="font-mono font-semibold text-foreground whitespace-normal [overflow-wrap:anywhere]">{task.taskNo}</p>
            <PdaOverviewText>{task.supplierName ?? '未知供应商'}</PdaOverviewText>
            {/* 2026-09-17 验收修复（G-11）：列表接口为省流量不返回 items 明细，
                商品种类数要取后端聚合字段 lineCount，否则整列恒显示"0 种商品"
                （实测：IN20260917001 有 1 条明细却显示 0 种商品）。 */}
            <p className="text-sm text-muted-foreground mt-0.5 tabular-nums">{task.warehouseName} · {task.lineCount ?? task.items?.length ?? 0} 种商品</p>
            <p className="text-xs text-muted-foreground">采购单：{task.purchaseOrderNo ?? '—'}</p>
          </div>
          <SoftStatusLabel label={task.receiptStatus?.label ?? task.statusName} tone={STATUS_TONE[task.status] ?? 'draft'} className="shrink-0" />
        </div>
        <div className="tabular-nums">
          <p className="text-xs text-muted-foreground">应到 {formatQty(totalOrdered)}，已收 {formatQty(totalReceived)}，未收 {formatQty(Math.max(0, roundQuantity(totalOrdered - totalReceived)))}</p>
          <p className="text-xs text-muted-foreground mt-1">打印 {task.printStatus?.label ?? '—'} · 上架 {task.putawayStatus?.label ?? '—'} · 待上架 {task.putawaySummary?.waitingQty ?? 0}</p>
          {task.exceptionFlags?.hasException && <p className="text-xs text-destructive-ink">有打印或上架异常，请查看详情；收货阶段不变</p>}
        </div>
        {task.status !== 1 && (
          <div>
            <div className="flex justify-between text-xs text-muted-foreground mb-1"><span>收货进度</span><span className="tabular-nums">{pct}%</span></div>
            <div className="h-1.5 rounded-full bg-muted"><div className={`h-1.5 rounded-full transition-all motion-reduce:transition-none ${pct >= 100 ? 'bg-success' : 'bg-primary'}`} style={{ width: `${pct}%` }} /></div>
          </div>
        )}
        <Button size="pda" className="w-full" variant={isReady ? 'outline' : 'default'} onClick={onTap}>
          {isReady ? '扫码上架' : task.status === 2 ? '继续收货' : '开始收货'}
        </Button>
        {task.status === 2 && (task.putawaySummary?.waitingContainers ?? 0) > 0 && (
          <Button size="pda" className="w-full" variant="outline" onClick={onPutaway}>扫码上架</Button>
        )}
      </div>
    </PdaCard>
  )
}

export default function PdaInboundPage() {
  const navigate = useNavigate()
  const isOnline = useNetworkStatus() === 'online'
  const { data, isLoading, isFetching, isError, refetch } = useQuery({
    queryKey: ['pda-inbound-tasks'],
    // 重进列表必须立刻取最新数据（2026-09-17 验收 ISSUE-017：新派发单据长时间看不到）
    refetchOnMount: 'always',
    // 待收货/收货中/待上架三种状态走服务端过滤，不再拉全量历史订单回来前端筛
    queryFn: () => getInboundTasksApi({ page:1, pageSize:500, status:[1,2,3] }).then(r => r?.list ?? []),
    refetchInterval: isOnline ? 30_000 : false,
  })
  const tasks = (data ?? []).filter((t:InboundTask) => !!t.submittedAt)

  return (
    <div className="min-h-screen bg-background">
      <PdaHeader title="收货订单" onBack={() => navigate('/pda')} right={<PdaRefreshButton loading={isFetching} onRefresh={() => refetch()} />} />
      <div className="max-w-md mx-auto px-4 py-4 pb-[max(1.5rem,var(--pda-padding-bottom,0px))] space-y-3">
        {!isLoading && !isError && tasks.length > 0 && (
          <p className="text-xs text-muted-foreground tabular-nums">{tasks.length} 个待处理任务</p>
        )}
        {isLoading && <PdaListSkeleton />}
        {isError && <PdaQueryError onRetry={() => { void refetch() }} />}
        {!isLoading && !isError && tasks.length===0 && (
          <PdaEmptyCard
            icon={<Inbox className="h-12 w-12 text-muted-foreground" />}
            title="暂无收货任务"
            description="请在 ERP 端下发收货订单并提交到 PDA"
          />
        )}
        {!isError && tasks.map((t:InboundTask) => (
          <InboundCard key={t.id} task={t}
            onPutaway={() => navigate(`/pda/putaway/${t.id}`)}
            onTap={() => navigate(t.status === 3 ? `/pda/putaway/${t.id}` : `/pda/receive/${t.id}`)} />
        ))}
      </div>
    </div>
  )
}
