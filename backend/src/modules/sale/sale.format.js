'use strict'

const { SALE_STATUS_NAME } = require('../../constants/saleOrderStatus')
const { WT_STATUS_NAME } = require('../../constants/warehouseTaskStatus')
const { beijingTodayYmd } = require('../../utils/backendTime')

const RECEIVABLE_STATUS_NAME = { 1: '未付', 2: '部分付', 3: '已付清' }
const FREIGHT_TYPE = { 1:'寄付', 2:'到付', 3:'第三方付' }
const fmt = row => ({
  id:row.id, orderNo:row.order_no,
  commercialModel:row.commercial_model || null, commercialRevision:row.commercial_revision == null ? null : Number(row.commercial_revision),
  customerId:row.customer_id, customerName:row.customer_name,
  warehouseId:row.warehouse_id, warehouseName:row.warehouse_name,
  status:row.status, statusName:SALE_STATUS_NAME[row.status],
  isUrgent: Boolean(row.is_urgent),
  saleDate:row.sale_date,
  shipDate: row.ship_date ? beijingTodayYmd(new Date(row.ship_date)) : null,
  totalAmount:Number(row.total_amount), remark:row.remark,
  discountAmount: Number(row.discount_amount || 0),
  taskId:row.warehouse_task_id||row.task_id||null,
  taskNo:row.warehouse_task_no||row.task_no||null,
  executionAdjustmentBlocked: Number(row.execution_task_count || 0) > 1 || (Boolean(row.task_id) && Number(row.incomplete_dispatch_count || 0) > 0),
  warehouseTaskStatus: row.warehouse_task_status != null ? Number(row.warehouse_task_status) : null,
  warehouseTaskStatusName: row.warehouse_task_status != null
    ? (WT_STATUS_NAME[Number(row.warehouse_task_status)] || null)
    : null,
  warehouseTaskCancelRequestedAt: row.warehouse_task_cancel_requested_at || null,
  warehouseTaskAdjustmentRequestedAt: row.warehouse_task_adjustment_requested_at || null,
  // 发货进度（分仓/分批）：老单/未发货订单 shipped=0，isMultiWarehouse=false，展示与旧版一致
  orderedTotalQty: row.ordered_total_qty != null ? Number(row.ordered_total_qty) : null,
  shippedTotalQty: row.shipped_total_qty != null ? Number(row.shipped_total_qty) : null,
  warehouseCount: row.warehouse_count != null ? Number(row.warehouse_count) : null,
  isMultiWarehouse: row.warehouse_count != null ? Number(row.warehouse_count) > 1 : false,
  // 分批：仍有未派发到仓库任务的明细行 → 履约中可「继续发货」
  hasUndispatchedItems: row.undispatched_count != null ? Number(row.undispatched_count) > 0 : false,
  hasUnreservedItems: row.unreserved_count != null ? Number(row.unreserved_count) > 0 : false,
  closedReason: row.closed_reason || null,
  // 回款：独立于订单状态展示（月结/现结账期不同，混进状态徽章看不清）。
  // receivableStatus 为 null 表示还没生成应收记录（订单还没发过货）。
  receivableStatus: row.receivable_status != null ? Number(row.receivable_status) : null,
  receivableStatusName: row.receivable_status != null ? (RECEIVABLE_STATUS_NAME[Number(row.receivable_status)] || null) : null,
  receivableDueDate: row.receivable_due_date || null,
  receivableBalance: row.receivable_balance != null ? Number(row.receivable_balance) : null,
  // 应收结算方式：应收快照优先，未出库回退客户主数据（COALESCE 兜底为月结），恒非 null。
  receivableSettlementType: row.receivable_settlement_type != null ? Number(row.receivable_settlement_type) : null,
  // 逾期 = 未付清（status 非 3，含未出库 null）且到期日严格早于北京今天（当天到期算最后付款日，不算逾期）。
  // 统一口径：对账页 SQL 用 pr.due_date < CURDATE()（当天不算逾期），之前这里用
  // new Date(due_date).getTime() < Date.now() 会把「今天到期」从凌晨就误判逾期。
  // due_date 是 DATE 列，mysql2 在 timezone=+08:00 下解析成北京午夜（UTC 前一天 16:00Z），
  // beijingTodayYmd 能把两边都还原成北京 YYYY-MM-DD 再做字符串比较。
  receivableOverdue: Number(row.receivable_status) !== 3
    && row.receivable_due_date != null
    && beijingTodayYmd(new Date(row.receivable_due_date)) < beijingTodayYmd(),
  carrierId:row.carrier_id||null,
  shippingProduct: row.shipping_product || null,
  carrier: row.carrier_name || row.carrier || null,   // 优先承运商表名称，回退文本字段
  freightType:row.freight_type||null,
  freightTypeName:row.freight_type ? (FREIGHT_TYPE[row.freight_type]||null) : null,
  receiverName:row.receiver_name||null, receiverPhone:row.receiver_phone||null,
  receiverAddress:row.receiver_address||null,
  operatorId:row.operator_id, operatorName:row.operator_name, createdAt:row.created_at,
})

module.exports = { fmt }
