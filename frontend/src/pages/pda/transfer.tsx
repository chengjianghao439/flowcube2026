import PdaOverviewText from '@/components/pda/PdaOverviewText'
/**
 * PDA 调拨任务列表
 * 路由：/pda/transfer
 *
 * 两段：待出库（status=2，或 status=3 且仍有未出完明细） / 待入库（status=3）。
 * 库存变动全部经 PDA 扫码，ERP 端不再直接执行调拨。
 */
import { ArrowUpFromLine, ArrowDownToLine, ArrowLeftRight } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import { getTransferListApi } from '@/api/transfer'
import type { TransferOrder } from '@/api/transfer'
import { Button } from '@/components/ui/button'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import PdaHeader, { PdaRefreshButton } from '@/components/pda/PdaHeader'
import PdaCard from '@/components/pda/PdaCard'
import { PdaEmptyCard, PdaListSkeleton, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { qty as formatQty } from '@/lib/format'
import { roundQuantity } from '@/lib/qtyStep'
import { getDeviceSession } from '@/lib/pdaDeviceBinding'

function TransferCard({ order, phase, onTap }: { order: TransferOrder; phase: 'out' | 'in'; onTap: () => void }) {
  const lineCount = order.items?.length ?? 0
  const planned  = roundQuantity(order.items?.reduce((s, i) => s + (i.quantity ?? 0), 0) ?? 0)
  const deducted = roundQuantity(order.items?.reduce((s, i) => s + (i.deductedQty ?? 0), 0) ?? 0)
  const received = roundQuantity(order.items?.reduce((s, i) => s + (i.receivedQty ?? 0), 0) ?? 0)
  return (
    <PdaCard>
      <div className="space-y-3">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="font-mono font-semibold text-foreground whitespace-normal [overflow-wrap:anywhere]">{order.orderNo}</p>
            <PdaOverviewText>{`${order.fromWarehouseName} → ${order.toWarehouseName}`}</PdaOverviewText>
            <p className="text-sm text-muted-foreground mt-0.5 tabular-nums">{lineCount} 种商品 · 计划 {formatQty(planned)}</p>
          </div>
          <SoftStatusLabel label={phase === 'out' ? '待出库' : '在途'} tone={phase === 'out' ? 'active' : 'warning'} className="shrink-0" />
        </div>
        {phase === 'out'
          ? <p className="text-xs tabular-nums text-muted-foreground">已出库 {formatQty(deducted)}</p>
          : <p className="text-xs tabular-nums text-muted-foreground">已出库 {formatQty(deducted)} · 已入库 {formatQty(received)}</p>}
        <Button size="pda" className="w-full" variant={phase === 'out' ? 'default' : 'outline'} onClick={onTap}>
          {phase === 'out' ? '调出仓扫码出库' : '调入仓扫码入库'}
        </Button>
      </div>
    </PdaCard>
  )
}

export default function PdaTransferPage() {
  const navigate = useNavigate()
  const isOnline = useNetworkStatus() === 'online'
  const { data, isLoading, isFetching, isError, refetch } = useQuery({
    queryKey: ['pda-transfers'],
    // 重进列表必须立刻取最新数据（2026-09-17 验收 ISSUE-017：新派发单据长时间看不到）
    refetchOnMount: 'always',
    queryFn: () => getTransferListApi({ page: 1, pageSize: 200, status: '2,3' }).then(r => r?.list ?? []),
    refetchInterval: isOnline ? 30_000 : false,
  })
  const list = (data ?? []) as TransferOrder[]
  const deviceWh = getDeviceSession()?.warehouseId ?? null
  const outbound = list.filter(o =>
    (!deviceWh || Number(o.fromWarehouseId) === Number(deviceWh))
    && (o.status === 2 || (o.status === 3 && o.items?.some(item =>
      Math.round(item.quantity * 100) > Math.round((item.deductedQty ?? 0) * 100),
    ))),
  )
  const inbound = list.filter(o =>
    (!deviceWh || Number(o.toWarehouseId) === Number(deviceWh)) && o.status === 3,
  )

  return (
    <div className="min-h-screen bg-background">
      <PdaHeader title="调拨执行" onBack={() => navigate('/pda')} right={<PdaRefreshButton loading={isFetching} onRefresh={() => refetch()} />} />
      <div className="max-w-md mx-auto px-4 py-4 pb-[max(1.5rem,var(--pda-padding-bottom,0px))] space-y-4">
        {isLoading && <PdaListSkeleton />}
        {isError && <PdaQueryError onRetry={() => { void refetch() }} />}

        {!isLoading && !isError && outbound.length === 0 && inbound.length === 0 && (
          <PdaEmptyCard
            icon={<ArrowLeftRight className="h-12 w-12 text-muted-foreground" />}
            title="暂无待执行调拨"
            description="ERP 派发调拨单后，待出库和待入库任务会自动出现在这里"
          />
        )}

        {!isLoading && !isError && (outbound.length > 0 || inbound.length > 0) && (
          <section className="space-y-3">
            <p className="text-xs font-medium text-muted-foreground tabular-nums">待出库（调出仓扫码）· {outbound.length}</p>
            {outbound.length === 0
              ? <PdaEmptyCard compact icon={<ArrowUpFromLine className="h-12 w-12 text-muted-foreground" />} title="暂无待出库调拨" />
              : outbound.map(o => <TransferCard key={o.id} order={o} phase="out" onTap={() => navigate(`/pda/transfer-out/${o.id}`)} />)}
          </section>
        )}

        {!isLoading && !isError && (outbound.length > 0 || inbound.length > 0) && (
          <section className="space-y-3">
            <p className="text-xs font-medium text-muted-foreground tabular-nums">待入库（调入仓扫码）· {inbound.length}</p>
            {inbound.length === 0
              ? <PdaEmptyCard compact icon={<ArrowDownToLine className="h-12 w-12 text-muted-foreground" />} title="暂无待入库调拨" />
              : inbound.map(o => <TransferCard key={o.id} order={o} phase="in" onTap={() => navigate(`/pda/transfer-in/${o.id}`)} />)}
          </section>
        )}
      </div>
    </div>
  )
}
