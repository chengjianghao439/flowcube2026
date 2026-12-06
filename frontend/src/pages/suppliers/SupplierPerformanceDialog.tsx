import { useNavigate } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { getSupplierPerformanceApi } from '@/api/suppliers'
import { money } from '@/lib/format'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { useWorkspaceStore } from '@/store/workspaceStore'
import type { Supplier } from '@/types/suppliers'

interface Props {
  supplier: Supplier | null
  onClose: () => void
}

export function SupplierPerformanceDialog({ supplier, onClose }: Props) {
  const navigate = useNavigate()
  const { can } = usePermission()
  const canViewPurchase = can(PERMISSIONS.PURCHASE_ORDER_VIEW)
  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['supplier-performance', supplier?.id],
    queryFn: () => getSupplierPerformanceApi(supplier!.id),
    enabled: !!supplier,
  })

  function openPurchase(id: number, orderNo: string) {
    const path = `/purchase/${id}`
    useWorkspaceStore.getState().addTab({ key: path, path, title: orderNo })
    onClose()
    navigate(path)
  }

  return (
    <Dialog open={!!supplier} onOpenChange={open => { if (!open) onClose() }}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>供应商履约绩效 — {supplier?.name}</DialogTitle>
          <DialogDescription>
            基于当前可见仓库的已提交/已完成采购单、收货上架记录与已执行采购退货统计；默认提前期 {data?.leadTimeDays ?? supplier?.leadTimeDays ?? 0} 天。
          </DialogDescription>
        </DialogHeader>

        {isLoading ? (
          <p className="py-8 text-center text-sm text-muted-foreground">正在统计履约绩效…</p>
        ) : isError ? (
          <QueryErrorState compact error={error} title="绩效数据加载失败" onRetry={() => void refetch()} />
        ) : data ? (
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div className="rounded-lg border bg-muted/20 p-3">
                <div className="text-xs text-muted-foreground">累计有效采购单</div>
                <div className="mt-1 text-lg font-semibold tabular-nums">{data.orderCount} 单</div>
                {canViewPurchase && data.totalOrderAmount != null && (
                  <div className="mt-0.5 text-xs text-muted-foreground tabular-nums">合计 {money(data.totalOrderAmount)}</div>
                )}
              </div>
              <div className="rounded-lg border bg-muted/20 p-3">
                <div className="text-xs text-muted-foreground">准时交付率</div>
                <div className="mt-1 text-lg font-semibold tabular-nums">
                  {data.onTimeRate != null ? `${data.onTimeRate}%` : '—'}
                </div>
                <div className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                  {data.evaluatedDeliveryCount > 0
                    ? `准时 ${data.onTimeCount}/${data.evaluatedDeliveryCount}${data.avgDelayDays ? ` · 延误均 ${data.avgDelayDays} 天` : ''}`
                    : '暂无可考核交期'}
                </div>
              </div>
              <div className="rounded-lg border bg-muted/20 p-3">
                <div className="text-xs text-muted-foreground">短装结案率</div>
                <div className="mt-1 text-lg font-semibold tabular-nums">
                  {data.shortCloseRate != null ? `${data.shortCloseRate}%` : '—'}
                </div>
                <div className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                  短装 {data.shortCloseCount} / 已完成 {data.completedCount}
                </div>
              </div>
              <div className="rounded-lg border bg-muted/20 p-3">
                <div className="text-xs text-muted-foreground">采购退货率</div>
                <div className="mt-1 text-lg font-semibold tabular-nums">
                  {data.returnRate != null ? `${data.returnRate}%` : '—'}
                </div>
                <div className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                  {data.returnCount} 单{canViewPurchase && data.returnAmount != null ? ` · ${money(data.returnAmount)}` : ''}
                </div>
              </div>
            </div>

            <div className="space-y-2">
              <h4 className="text-sm font-medium">最近采购履约记录</h4>
              {data.recentOrders.length === 0 ? (
                <p className="rounded-md border border-dashed py-6 text-center text-sm text-muted-foreground">暂无已提交或已完成采购单</p>
              ) : (
                <div className="max-h-64 overflow-auto rounded-md border">
                  <table className="w-full text-sm">
                    <thead className="sticky top-0 bg-muted/60 text-xs text-muted-foreground">
                      <tr className="border-b">
                        <th className="px-3 py-2 text-left font-medium">采购单号</th>
                        <th className="px-3 py-2 text-left font-medium">下单日</th>
                        <th className="px-3 py-2 text-left font-medium">预计到货</th>
                        <th className="px-3 py-2 text-left font-medium">首次实收</th>
                        <th className="px-3 py-2 text-left font-medium">履约判定</th>
                        {canViewPurchase && <th className="px-3 py-2 text-right font-medium">订单金额</th>}
                      </tr>
                    </thead>
                    <tbody>
                      {data.recentOrders.map(po => (
                        <tr key={po.id} className="border-b last:border-b-0">
                          <td className="px-3 py-2 font-mono text-xs">
                            {canViewPurchase ? (
                              <Button variant="link" size="sm" className="h-auto p-0 font-mono text-xs" onClick={() => openPurchase(po.id, po.orderNo)}>
                                {po.orderNo}
                              </Button>
                            ) : po.orderNo}
                          </td>
                          <td className="px-3 py-2 text-xs tabular-nums">{po.orderDate}</td>
                          <td className="px-3 py-2 text-xs tabular-nums">{po.expectedDate || '—'}</td>
                          <td className="px-3 py-2 text-xs tabular-nums">{po.firstArrivalDate || '未收货'}</td>
                          <td className="px-3 py-2">
                            <div className="flex flex-wrap items-center gap-1">
                              {po.onTime === true && <SoftStatusLabel label="准时" tone="success" />}
                              {po.onTime === false && <SoftStatusLabel label={`延误 ${po.delayDays} 天`} tone="danger" />}
                              {po.onTime == null && <SoftStatusLabel label={po.status === 3 ? '已完成' : '待到货'} tone="draft" />}
                              {po.closedReason === 'short_close' && <SoftStatusLabel label="短装结案" tone="warning" />}
                            </div>
                          </td>
                          {canViewPurchase && (
                            <td className="px-3 py-2 text-right text-xs font-medium tabular-nums">{po.totalAmount != null ? money(po.totalAmount) : '—'}</td>
                          )}
                        </tr>
                      ))}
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
