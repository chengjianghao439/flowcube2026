import { money } from '@/lib/format'
import { hasFrozenSaleAmount, saleOrderNetAmount, saleOrderShipmentAmounts } from '@/lib/saleCommercialDisplay'
import { formatDisplayDate } from '@/lib/dateTime'
import { Building2, CircleDollarSign, PackageOpen, Warehouse } from 'lucide-react'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { getReceivableStatus } from '@/lib/receivableStatus'
import type { SaleOrder } from '@/types/sale'
import { OrderOverviewStrip } from '@/components/shared/OrderOverviewStrip'

export function SaleOrderOverview({ order }: { order: SaleOrder }) {
  const receivable = getReceivableStatus(order)
  const net = money(saleOrderNetAmount(order))
  const shipment = saleOrderShipmentAmounts(order)
  const commercial = order.commercialModel === 'kit-v1'
  const lineCount = commercial ? (order.commercialGroups?.filter(group => group.targetQty > 0).length ?? 0) : (order.items?.length ?? 0)
  const cells = [
    { label: '客户', value: order.customerName || '—', icon: Building2 },
    { label: '出库仓库', value: order.isMultiWarehouse ? '多仓履约' : (order.warehouseName || '—'), icon: Warehouse },
    { label: '商品明细', value: `${lineCount} 行`, icon: PackageOpen },
    {
      label: hasFrozenSaleAmount(order) ? '成交净额' : '订单金额',
      icon: CircleDollarSign,
      value: shipment ? (
        <span className="tabular-nums">
          {net}
          <span className="mt-1 flex flex-wrap gap-x-2 text-xs font-normal text-muted-foreground">
            <span>已发{money(shipment.shipped)}</span>
            <span>未发{money(shipment.unshipped)}</span>
          </span>
        </span>
      ) : net,
    },
  ]
  return (
    <OrderOverviewStrip cells={cells}>
          <div><p className="text-xs text-muted-foreground">回款状态</p><div className="mt-1"><SoftStatusLabel label={receivable.label} tone={receivable.tone} className="whitespace-nowrap" /></div></div>
          {receivable.dueDate && <span className="text-xs text-muted-foreground tabular-nums">至 {formatDisplayDate(receivable.dueDate)}</span>}
    </OrderOverviewStrip>
  )
}
