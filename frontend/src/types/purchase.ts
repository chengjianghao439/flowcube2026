import type { InboundStatusView } from './inbound-tasks'

export interface PurchaseOrderItem {
  id: number
  productId: number
  productCode: string
  productName: string
  unit: string
  entryUnit?: string        // 已保存单据的录入单位；quantity/unitPrice为基本单位口径，录入量用entryQty
  articleNumber?: string | null
  spec?: string | null
  color?: string | null
  quantity: number          // 基本单位量（= entryQty × conversionRate，后端折算权威）
  entryQty?: number         // 录入单位下的数量（回显用）
  conversionRate?: number   // 1 录入单位 = N 基本单位（回显用）
  unitPrice: number
  amount: number
  remark?: string
  assignedQty?: number
  receivedQty?: number
  putawayQty?: number
  remainingUnreceivedQty?: number
}
export interface PurchasePayableSummary {
  id: number
  totalAmount: number
  paidAmount: number
  balance: number
  status: number
  confirmStatus: number
  settlementType: number
  dueDate?: string | null
}
export interface PurchaseReturnLink {
  id: number
  returnNo: string
  status: number
  totalAmount: number
  createdAt: string
}
export interface PurchaseDemandSaleLink {
  saleOrderId: number
  orderNo: string
  customerName: string
  status: number
  demandQty: number
  planId: number | null
}
export interface PurchaseOrder {
  id: number
  orderNo: string
  /** 仅草稿详情提供，编辑时保留打开表单时的原值。 */
  editFingerprint?: string
  supplierId: number
  supplierName: string
  warehouseId: number
  warehouseName: string
  status: 1 | 2 | 3 | 4 | 5
  statusName: string
  expectedDate?: string
  taxIncluded?: boolean
  taxRate?: number
  waitingSaleCount?: number
  waitingSaleQty?: number
  demandSales?: PurchaseDemandSaleLink[]
  totalAmount: number
  totalOrderedQty?: number
  totalReceivedQty?: number
  totalAssignedQty?: number
  totalPutawayQty?: number
  remainingUnreceivedQty?: number
  remainingReceivableQty?: number
  availableToCreateQty?: number
  pendingPutawayQty?: number
  cancelledRemainingQty?: number
  closedReason?: string | null
  /** 是否满足"关闭剩余"的前提（相关收货订单均已上架完成 + 已有实收数量）；仅列表接口返回 */
  canCloseRemaining?: boolean
  /** 审计 4.7：是否需审批（金额超阈值），待审批单 status=5 */
  needApproval?: boolean
  approvedById?: number | null
  approvedByName?: string | null
  approvedAt?: string | null
  rejectReason?: string | null
  sourcePlanId?: number | null
  remark?: string
  operatorId: number
  operatorName: string
  createdAt: string
  items?: PurchaseOrderItem[]
  inboundTasks?: { id: number; taskNo: string; status: number; receiptStatus?: InboundStatusView }[]
  payableSummary?: PurchasePayableSummary | null
  purchaseReturns?: PurchaseReturnLink[]
}
export interface CreatePurchaseDemandLinkInput {
  saleOrderId: number
  saleOrderItemId?: number | null
  productId: number
  warehouseId: number
  demandQty: number
}
export interface CreatePurchaseParams {
  /** 仅编辑已有草稿时发送。 */
  expectedEditFingerprint?: string
  supplierId: number
  supplierName: string
  warehouseId: number
  warehouseName: string
  expectedDate?: string
  taxIncluded?: boolean
  taxRate?: number
  remark?: string
  demandLinks?: CreatePurchaseDemandLinkInput[]
  items: Omit<PurchaseOrderItem, 'id' | 'amount'>[]
}
