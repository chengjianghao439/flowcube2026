import { useNavigate } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { getCustomerPerformanceApi } from '@/api/customers'
import { money } from '@/lib/format'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { useWorkspaceStore } from '@/store/workspaceStore'
import type { Customer } from '@/types/customers'

interface Props {
  customer: Customer | null
  onClose: () => void
}

const SALE_STATUS_LABEL: Record<number, { label: string; tone: 'draft' | 'active' | 'success' | 'warning' | 'danger' }> = {
  1: { label: '草稿', tone: 'draft' },
  2: { label: '已占库', tone: 'active' },
  3: { label: '执行中', tone: 'active' },
  4: { label: '已完成', tone: 'success' },
  5: { label: '已取消', tone: 'danger' },
  6: { label: '部分占库', tone: 'warning' },
}

export function CustomerPerformanceDialog({ customer, onClose }: Props) {
  const navigate = useNavigate()
  const { can } = usePermission()
  const canViewSale = can(PERMISSIONS.SALE_ORDER_VIEW)
  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['customer-performance', customer?.id],
    queryFn: () => getCustomerPerformanceApi(customer!.id),
    enabled: !!customer,
  })

  function openSale(id: number, orderNo: string) {
    const path = `/sale/${id}`
    useWorkspaceStore.getState().addTab({ key: path, path, title: orderNo })
    onClose()
    navigate(path)
  }

  return (
    <Dialog open={!!customer} onOpenChange={open => { if (!open) onClose() }}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>客户成交与回款绩效 — {customer?.name}</DialogTitle>
          <DialogDescription>
            基于当前可见仓库的有效销售单、已执行销售退货与应收账款统计；
            {data?.creditLimit != null ? ` 授信额度 ${money(data.creditLimit)}。` : ' 未启用授信额度控制。'}
          </DialogDescription>
        </DialogHeader>

        {isLoading ? (
          <p className="py-8 text-center text-sm text-muted-foreground">正在统计客户绩效…</p>
        ) : isError ? (
          <QueryErrorState compact error={error} title="客户绩效加载失败" onRetry={() => void refetch()} />
        ) : data ? (
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div className="rounded-lg border bg-muted/20 p-3">
                <div className="text-xs text-muted-foreground">累计有效销售单</div>
                <div className="mt-1 text-lg font-semibold tabular-nums">{data.orderCount} 单</div>
                {canViewSale && data.totalOrderAmount != null && (
                  <div className="mt-0.5 text-xs text-muted-foreground tabular-nums">折后合计 {money(data.totalOrderAmount)}</div>
                )}
              </div>
              <div className="rounded-lg border bg-muted/20 p-3">
                <div className="text-xs text-muted-foreground">回款完成率</div>
                <div className="mt-1 text-lg font-semibold tabular-nums">
                  {data.collectionRate != null ? `${data.collectionRate}%` : '—'}
                </div>
                <div className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                  {canViewSale && data.unpaidReceivableAmount != null
                    ? `未收 ${money(data.unpaidReceivableAmount)}`
                    : (data.overdueReceivableCount ?? 0) > 0 ? `逾期 ${data.overdueReceivableCount} 笔` : '无逾期应收'}
                </div>
              </div>
              <div className="rounded-lg border bg-muted/20 p-3">
                <div className="text-xs text-muted-foreground">销售退货率</div>
                <div className="mt-1 text-lg font-semibold tabular-nums">
                  {data.returnRate != null ? `${data.returnRate}%` : '—'}
                </div>
                <div className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                  {data.returnCount} 单{canViewSale && data.returnAmount != null ? ` · ${money(data.returnAmount)}` : ''}
                </div>
              </div>
              <div className="rounded-lg border bg-muted/20 p-3">
                <div className="text-xs text-muted-foreground">履约完成 / 逾期</div>
                <div className="mt-1 text-lg font-semibold tabular-nums">{data.completedCount} 单</div>
                <div className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                  部分结案 {data.partialCloseCount ?? 0} · 逾期 {data.overdueReceivableCount ?? 0} 笔
                </div>
              </div>
            </div>

            <div className="space-y-2">
              <h4 className="text-sm font-medium">最近销售订单记录</h4>
              {data.recentOrders.length === 0 ? (
                <p className="rounded-md border border-dashed py-6 text-center text-sm text-muted-foreground">暂无有效销售订单</p>
              ) : (
                <div className="max-h-64 overflow-auto rounded-md border">
                  <table className="w-full text-sm">
                    <thead className="sticky top-0 bg-muted/60 text-xs text-muted-foreground">
                      <tr className="border-b">
                        <th className="px-3 py-2 text-left font-medium">销售单号</th>
                        <th className="px-3 py-2 text-left font-medium">下单日</th>
                        <th className="px-3 py-2 text-left font-medium">订单状态</th>
                        {canViewSale && <th className="px-3 py-2 text-right font-medium">折后净额</th>}
                      </tr>
                    </thead>
                    <tbody>
                      {data.recentOrders.map(so => {
                        const st = SALE_STATUS_LABEL[so.status] ?? { label: String(so.status), tone: 'draft' as const }
                        return (
                          <tr key={so.id} className="border-b last:border-b-0">
                            <td className="px-3 py-2 font-mono text-xs">
                              {canViewSale ? (
                                <Button variant="link" size="sm" className="h-auto p-0 font-mono text-xs" onClick={() => openSale(so.id, so.orderNo)}>
                                  {so.orderNo}
                                </Button>
                              ) : so.orderNo}
                            </td>
                            <td className="px-3 py-2 text-xs tabular-nums">{so.orderDate}</td>
                            <td className="px-3 py-2">
                              <div className="flex flex-wrap items-center gap-1">
                                <SoftStatusLabel label={st.label} tone={st.tone} />
                                {so.closedReason === 'partial_ship_close' && <SoftStatusLabel label="实发结案" tone="warning" />}
                              </div>
                            </td>
                            {canViewSale && (
                              <td className="px-3 py-2 text-right text-xs font-medium tabular-nums">
                                {so.netAmount != null ? money(so.netAmount) : '—'}
                              </td>
                            )}
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  )
}
