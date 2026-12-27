import type { SaleOrder } from '@/types/sale'
import { SaleOrderDetailItemsCard } from '../form/components/SaleOrderDetailItemsCard'

/** 客户成交行保留服务端量价，仓库组件金额不参与订单汇总；统一复用 SaleOrderDetailItemsCard。 */
export function CommercialOrderItems({ order }: { order: SaleOrder }) {
  return <SaleOrderDetailItemsCard order={order} />
}
