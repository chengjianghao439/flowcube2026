import type { ReactNode } from 'react'
import KeepAliveSection from '@/components/shared/KeepAliveSection'
import { ActionBar } from '@/components/shared/ActionBar'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { OrderFulfillmentPanel } from '@/components/shared/OrderFulfillmentPanel'
import { DocumentActivityPanel } from '@/components/shared/DocumentActivityPanel'
import { getSaleWorkflowStatus } from '@/lib/saleWorkflowStatus'
import { SaleOrderDetailTabs, type SaleDetailTab } from './SaleOrderDetailTabs'
import { SaleOrderInfoCard } from './SaleOrderInfoCard'
import { SaleOrderClosureCard } from './SaleOrderClosureCard'
import { SaleOrderDetailItemsCard } from './SaleOrderDetailItemsCard'
import { SaleOrderPackingDetails, SaleOrderScanDetails } from './SaleOrderWarehouseViews'
import type { KitReadOwner } from '@/api/kits'
import type { SaleOrder } from '@/types/sale'

export interface SaleOrderDetailShellProps {
  order: SaleOrder
  detailTab: SaleDetailTab
  onDetailTabChange: (tab: SaleDetailTab) => void
  rightActions: ReactNode
  topNotices?: ReactNode
  afterActionBar?: ReactNode
  fulfillmentContent?: ReactNode
  saleSupplyActions?: ReactNode
  progressContent: ReactNode
  scanNote?: ReactNode
  onOpenPackingList?: () => void
  activityReadOwner?: KitReadOwner
  dialogs?: ReactNode
}

/** 统一销售单详情容器：普通订单与成套/混合订单共用同一头栏、页签、概览闭环与明细结构。 */
export function SaleOrderDetailShell({
  order,
  detailTab,
  onDetailTabChange,
  rightActions,
  topNotices,
  afterActionBar,
  fulfillmentContent,
  saleSupplyActions,
  progressContent,
  scanNote,
  onOpenPackingList,
  activityReadOwner,
  dialogs,
}: SaleOrderDetailShellProps) {
  const workflow = getSaleWorkflowStatus(order)
  return (
    <div className="flex flex-col gap-2.5">
      {topNotices}
      <ActionBar
        title={order.orderNo}
        description="查看销售明细、回款与仓库作业进度。"
        subtitle={
          <div className="flex flex-wrap items-center gap-1.5">
            <SoftStatusLabel label={workflow.label} tone={workflow.tone} title={workflow.detail} />
            {order.isUrgent && <SoftStatusLabel label="加急" tone="danger" />}
          </div>
        }
        rightActions={rightActions}
      />
      {afterActionBar}
      <SaleOrderDetailTabs value={detailTab} onChange={onDetailTabChange} />

      <KeepAliveSection active={detailTab === 'info'} className="space-y-3">
        <SaleOrderInfoCard order={order} />
        <SaleOrderClosureCard order={order} />
        <SaleOrderDetailItemsCard order={order} />
      </KeepAliveSection>

      <KeepAliveSection active={detailTab === 'fulfillment'} className="space-y-3">
        {fulfillmentContent ?? (
          <OrderFulfillmentPanel type="sale" id={order.id} shipDate={order.shipDate} orderStatus={order.status} saleActions={saleSupplyActions} />
        )}
      </KeepAliveSection>

      <KeepAliveSection active={detailTab === 'progress'} className="space-y-3">
        <div className="card-base space-y-4 p-4">
          {progressContent}
        </div>
      </KeepAliveSection>

      <KeepAliveSection active={detailTab === 'scan'} className="space-y-3">
        {scanNote}
        <SaleOrderScanDetails order={order} />
      </KeepAliveSection>

      <KeepAliveSection active={detailTab === 'pack'} className="space-y-3">
        <SaleOrderPackingDetails order={order} onOpenPackingList={onOpenPackingList} />
      </KeepAliveSection>

      <KeepAliveSection active={detailTab === 'log'} className="space-y-3">
        <DocumentActivityPanel type="sale" id={order.id} view="log" readOwner={activityReadOwner} />
      </KeepAliveSection>

      <div className="h-4" />
      {dialogs}
    </div>
  )
}
