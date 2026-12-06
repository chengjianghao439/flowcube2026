import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useNavigate } from 'react-router-dom'
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip } from 'recharts'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { ChartContainer } from '@/components/shared/ChartContainer'
import { ChartTooltipContent } from '@/components/shared/ChartPresentation'
import { chartGrid, CHART_TONES, axisTick, money as chartMoney } from '@/components/dashboard/chartTheme'
import { Button } from '@/components/ui/button'
import { getProductSupplyOverviewApi } from '@/api/products'
import { getPurchasePriceTrendApi } from '@/api/reports'
import { useWorkspaceStore } from '@/store/workspaceStore'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { formatDisplayDate } from '@/lib/dateTime'
import { money, qty as formatQty, unitPrice } from '@/lib/format'
import { PURCHASE_STATUS_NAME, SALE_STATUS_NAME } from '@/generated/status'

function ProductSupplyOverviewBody({ productId, unit }: { productId: number; unit: string }) {
  const navigate = useNavigate()
  const addTab = useWorkspaceStore(s => s.addTab)
  const { can } = usePermission()
  const canReport = can(PERMISSIONS.REPORT_VIEW)

  const overviewQ = useQuery({
    queryKey: ['product-supply-overview', productId],
    queryFn: ({ signal }) => getProductSupplyOverviewApi(productId, signal),
    enabled: productId > 0,
  })

  const priceTrendQ = useQuery({
    queryKey: ['product-price-trend', productId],
    queryFn: () => getPurchasePriceTrendApi({ productId }),
    enabled: productId > 0 && canReport,
  })

  const data = overviewQ.data
  const openDoc = (path: string, title: string) => {
    addTab({ key: path, title, path })
    navigate(path)
  }

  const byWarehouse = data?.byWarehouse ?? []
  const incomingPurchases = data?.incomingPurchases ?? []
  const pendingSales = data?.pendingSales ?? []
  const perms = data?.permissions ?? { canInventory: false, canPurchase: false, canSale: false }

  const totalOnHand = byWarehouse.reduce((s, r) => s + r.onHand, 0)
  const totalAvailable = byWarehouse.reduce((s, r) => s + r.available, 0)
  const totalInTransit = byWarehouse.reduce((s, r) => s + r.inTransitTotal, 0)
  const totalSaleDemand = byWarehouse.reduce((s, r) => s + r.saleDemand, 0)

  if (overviewQ.isLoading) {
    return <p role="status" className="py-4 text-sm text-muted-foreground">正在加载采销与库存总览…</p>
  }
  if (overviewQ.isError) {
    return (
      <div className="flex items-center justify-between gap-2 py-3 text-sm text-destructive-ink">
        <p role="alert">采销与库存总览读取失败，请重试。</p>
        <Button type="button" size="sm" variant="outline" onClick={() => void overviewQ.refetch()}>重试</Button>
      </div>
    )
  }
  if (!data) return null

  return (
    <div className="space-y-4">
      <div className="flex justify-end">
        <Button type="button" size="sm" variant="outline" disabled={overviewQ.isFetching} onClick={() => void overviewQ.refetch()}>
          {overviewQ.isFetching ? '刷新中…' : '刷新总览'}
        </Button>
      </div>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
        <div className="rounded-md border border-border bg-muted/20 px-3 py-2">
          <p className="text-xs text-muted-foreground">不含税移动均价</p>
          <p className="mt-1 text-base font-semibold tabular-nums">
            {data.avgCost != null && data.avgCost > 0 ? unitPrice(data.avgCost) : '—'}
          </p>
        </div>
        <div className="rounded-md border border-border bg-muted/20 px-3 py-2">
          <p className="text-xs text-muted-foreground">总在库</p>
          <p className="mt-1 text-base font-semibold tabular-nums">{perms.canInventory ? `${formatQty(totalOnHand)} ${unit}` : '—'}</p>
        </div>
        <div className="rounded-md border border-border bg-muted/20 px-3 py-2">
          <p className="text-xs text-muted-foreground">总可用</p>
          <p className="mt-1 text-base font-semibold tabular-nums text-success-ink">{perms.canInventory ? `${formatQty(totalAvailable)} ${unit}` : '—'}</p>
        </div>
        <div className="rounded-md border border-border bg-muted/20 px-3 py-2">
          <p className="text-xs text-muted-foreground">总在途供给</p>
          <p className="mt-1 text-base font-semibold tabular-nums text-primary">{(perms.canInventory || perms.canPurchase) ? `${formatQty(totalInTransit)} ${unit}` : '—'}</p>
        </div>
        <div className="rounded-md border border-border bg-muted/20 px-3 py-2">
          <p className="text-xs text-muted-foreground">未发销售需求</p>
          <p className="mt-1 text-base font-semibold tabular-nums text-warning-ink">{perms.canSale ? `${formatQty(totalSaleDemand)} ${unit}` : '—'}</p>
        </div>
      </div>

      {perms.canInventory && (
        <div className="space-y-2">
          <h4 className="text-xs font-medium text-muted-foreground">分仓库存与在途分布</h4>
          {byWarehouse.length === 0 ? (
            <p className="text-xs text-muted-foreground">授权仓库内暂无库存、在途或待发需求。</p>
          ) : (
            <div className="overflow-x-auto rounded-md border border-border">
              <table className="w-full text-xs">
                <thead className="bg-muted/40 text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 text-left font-medium">仓库</th>
                    <th className="px-3 py-2 text-right font-medium">在库</th>
                    <th className="px-3 py-2 text-right font-medium">已预占</th>
                    <th className="px-3 py-2 text-right font-medium">可用</th>
                    <th className="px-3 py-2 text-right font-medium">采购在途</th>
                    <th className="px-3 py-2 text-right font-medium">调拨在途</th>
                    <th className="px-3 py-2 text-right font-medium">销退待上架</th>
                    <th className="px-3 py-2 text-right font-medium">待发销售</th>
                    <th className="px-3 py-2 text-right font-medium">采退待发</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {byWarehouse.map(w => (
                    <tr key={w.warehouseId} className="hover:bg-muted/20">
                      <td className="px-3 py-2 font-medium">{w.warehouseName}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{formatQty(w.onHand)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{formatQty(w.reserved)}</td>
                      <td className="px-3 py-2 text-right tabular-nums font-medium">{formatQty(w.available)}</td>
                      <td className="px-3 py-2 text-right tabular-nums text-primary">{formatQty(w.poInTransit)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{formatQty(w.transferInTransit)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{formatQty(w.returnPendingPutaway)}</td>
                      <td className="px-3 py-2 text-right tabular-nums text-warning-ink">{perms.canSale ? formatQty(w.saleDemand) : '—'}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{formatQty(w.purchaseReturnDemand)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        {perms.canPurchase && (
          <div className="space-y-2">
            <h4 className="text-xs font-medium text-muted-foreground">在途采购单（最多 10 单）</h4>
            {incomingPurchases.length === 0 ? (
              <p className="rounded-md border border-border px-3 py-3 text-xs text-muted-foreground">暂无在途采购单。</p>
            ) : (
              <ul className="divide-y divide-border rounded-md border border-border">
                {incomingPurchases.map((po, idx) => (
                  <li key={`${po.id}-${idx}`}>
                    <button
                      type="button"
                      onClick={() => openDoc(`/purchase/${po.id}`, po.orderNo)}
                      className="flex w-full flex-wrap items-center justify-between gap-2 px-3 py-2 text-left text-xs hover:bg-muted/30"
                    >
                      <span className="min-w-0">
                        <span className="font-medium text-primary">{po.orderNo}</span>
                        <span className="ml-2 text-muted-foreground">{po.supplierName} · {po.warehouseName}</span>
                      </span>
                      <span className="flex items-center gap-2 tabular-nums">
                        <SoftStatusLabel label={(PURCHASE_STATUS_NAME as Record<string, string>)[String(po.status)] ?? String(po.status)} tone="info" />
                        <span>在途 {formatQty(po.openQty)}{po.boundQty > 0 ? `（已绑 ${formatQty(po.boundQty)}）` : ''}</span>
                        <span className="text-muted-foreground">{po.expectedDate ? formatDisplayDate(po.expectedDate) : '未填到货日'}</span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {perms.canSale && (
          <div className="space-y-2">
            <h4 className="text-xs font-medium text-muted-foreground">待发销售单（最多 10 单）</h4>
            {pendingSales.length === 0 ? (
              <p className="rounded-md border border-border px-3 py-3 text-xs text-muted-foreground">暂无待发销售单。</p>
            ) : (
              <ul className="divide-y divide-border rounded-md border border-border">
                {pendingSales.map((so, idx) => (
                  <li key={`${so.id}-${idx}`}>
                    <button
                      type="button"
                      onClick={() => openDoc(`/sale/${so.id}`, so.orderNo)}
                      className="flex w-full flex-wrap items-center justify-between gap-2 px-3 py-2 text-left text-xs hover:bg-muted/30"
                    >
                      <span className="min-w-0">
                        <span className="font-medium text-primary">{so.orderNo}</span>
                        <span className="ml-2 text-muted-foreground">{so.customerName} · {so.warehouseName}</span>
                      </span>
                      <span className="flex items-center gap-2 tabular-nums">
                        <SoftStatusLabel label={(SALE_STATUS_NAME as Record<string, string>)[String(so.status)] ?? String(so.status)} tone="warning" />
                        <span>待发 {formatQty(so.remainingQty)}</span>
                        <span className="text-muted-foreground">{money(so.unitPrice)}</span>
                        {so.promisedDate && <span className="text-muted-foreground">交期 {formatDisplayDate(so.promisedDate)}</span>}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>

      {canReport && (priceTrendQ.data?.length ?? 0) > 0 && (
        <div className="space-y-2">
          <h4 className="text-xs font-medium text-muted-foreground">近期采购单价走势（按月均价）</h4>
          <div className="h-52 rounded-md border border-border p-3">
            <ChartContainer width="100%" height="100%">
              <LineChart data={priceTrendQ.data} margin={{ top: 8, right: 12, left: 4, bottom: 4 }}>
                <CartesianGrid {...chartGrid} />
                <XAxis axisLine={false} tickLine={false} tickMargin={8} dataKey="month" tick={axisTick} />
                <YAxis axisLine={false} tickLine={false} tick={axisTick} width={60} tickFormatter={v => chartMoney(Number(v))} domain={['auto', 'auto']} />
                <Tooltip formatter={v => [chartMoney(Number(v ?? 0)), '月均采购价']} content={<ChartTooltipContent />} />
                <Line type="monotone" dataKey="avgPrice" name="月均采购价" stroke={CHART_TONES.warning} strokeWidth={2} dot={{ r: 2.5 }} />
              </LineChart>
            </ChartContainer>
          </div>
        </div>
      )}
    </div>
  )
}

export function ProductSupplyOverviewSection({ productId, unit }: { productId: number; unit: string }) {
  const [open, setOpen] = useState(false)
  return (
    <details
      className="rounded-md border bg-card"
      onToggle={event => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer rounded-md px-4 py-3 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset">
        采销与库存总览（分仓在途 / 待发销售 / 采购均价走势）
      </summary>
      {open && (
        <div className="px-4 pb-4">
          <ProductSupplyOverviewBody productId={productId} unit={unit} />
        </div>
      )}
    </details>
  )
}
