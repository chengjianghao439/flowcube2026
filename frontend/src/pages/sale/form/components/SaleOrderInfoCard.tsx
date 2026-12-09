import { SectionCard } from '@/components/shared/SectionCard'
import { OrderFact, OrderFacts } from '@/components/shared/OrderFacts'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { formatDisplayDateTime } from '@/lib/dateTime'
import type { SaleOrder } from '@/types/sale'

export function SaleOrderInfoCard({ order }: { order: SaleOrder }) {
  return <SectionCard title="基础信息" compact contentClassName="p-3">
    <OrderFacts>
      <OrderFact label="客户">{order.customerName}</OrderFact>
      <OrderFact label="仓库">{order.warehouseName}</OrderFact>
      <OrderFact label="优先级">{order.isUrgent ? <SoftStatusLabel label="加急" tone="danger" /> : '普通'}</OrderFact>
      <OrderFact label="时间"><span className="tabular-nums">{formatDisplayDateTime(order.createdAt)}</span></OrderFact>
      <OrderFact label="经办人">{order.operatorName}</OrderFact>
      <OrderFact label="承运商">{order.carrier || '—'}</OrderFact>
      <OrderFact label="发货产品">{order.shippingProduct || '沿用承运商配置'}</OrderFact>
      <OrderFact label="运费方式">{order.freightTypeName || '—'}</OrderFact>
      <OrderFact label="收货人">{order.receiverName || '—'}</OrderFact>
      <OrderFact label="联系电话"><span className="tabular-nums">{order.receiverPhone || '—'}</span></OrderFact>
      <OrderFact label="收货地址" className="sm:col-span-2">{order.receiverAddress || '—'}</OrderFact>
      <OrderFact label="备注">{order.remark || '—'}</OrderFact>
    </OrderFacts>
  </SectionCard>
}
