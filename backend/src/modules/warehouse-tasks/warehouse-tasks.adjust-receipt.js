'use strict'

const AppError = require('../../utils/AppError')
const { assertTaskScope } = require('./warehouse-tasks.helpers')

function isAdjustmentReceipt(action) {
  return /^warehouse\.adjustment-(?:void|return)(?:\.[1-9]\d*)?$/.test(String(action ?? ''))
}

async function assertInterceptReceipt(conn, receipt, action, scope) {
  const invalid = () => new AppError('现场截停回报与原申请或仓库任务不一致，请人工核对', 409, 'INTERCEPT_RECEIPT_INVALID')
  const id = receipt.resourceId
  const data = receipt.data
  const base = 'warehouse.adjustment-request.report-intercept'
  if (receipt.resourceType !== 'sale_order_adjustment_request' || !Number.isSafeInteger(id) || id <= 0 || data?.id !== id
    || (action !== base && action !== `${base}.${id}`)) throw invalid()

  const [[row]] = await conn.query(
    `SELECT r.id,r.request_no,r.sale_order_id,r.warehouse_task_id,r.warehouse_id,wt.warehouse_id AS task_warehouse_id
       FROM sale_order_adjustment_requests r
       JOIN warehouse_tasks wt ON wt.id=r.warehouse_task_id AND wt.sale_order_id=r.sale_order_id
      WHERE r.id=?`, [id],
  )
  if (!row || Number(row.id) !== id || Number(row.warehouse_task_id) !== data.warehouseTaskId
    || Number(row.sale_order_id) !== data.saleOrderId || (data.requestNo != null && row.request_no !== data.requestNo)
    || !(Number(row.warehouse_id) > 0) || !(Number(row.task_warehouse_id) > 0)) throw invalid()
  // 和现场报告入口一样，只核本申请、原任务及设备仓，不要求掌握销售单其他仓。
  assertTaskScope(row, scope)
  assertTaskScope({ warehouse_id: row.task_warehouse_id }, scope)
  if (Number(row.warehouse_id) !== Number(row.task_warehouse_id)) throw invalid()
}

async function assertAdjustmentReceipt(conn, receipt, matchedAction, scope) {
  if (receipt.status === 'success' && /^warehouse\.adjustment-request\.report-intercept(?:[.:]|$)/.test(matchedAction)) {
    return assertInterceptReceipt(conn, receipt, matchedAction, scope)
  }
  if (!isAdjustmentReceipt(matchedAction) || receipt.status !== 'success') return
  const isReturn = matchedAction.startsWith('warehouse.adjustment-return.')
  const table = isReturn ? 'sale_order_adjustment_container_returns' : 'sale_order_adjustment_package_voids'
  const type = isReturn ? 'adjustment_container_return' : 'adjustment_package_void'
  if (receipt.resourceType !== type || !matchedAction.endsWith(`.${receipt.resourceId}`)) {
    throw new AppError('原改单的处理结果与明细不一致，请核对', 409)
  }
  const [[task]] = await conn.query(
    `SELECT wt.warehouse_id FROM ${table} e
     JOIN sale_order_adjustment_items i ON i.id=e.adjustment_item_id
     JOIN sale_order_adjustments a ON a.id=i.adjustment_id
     JOIN warehouse_tasks wt ON wt.id=a.warehouse_task_id WHERE e.id=?`, [receipt.resourceId],
  )
  if (!task) throw new AppError('原改单作业不存在，请核对', 409)
  assertTaskScope(task, scope)
}

module.exports = { isAdjustmentReceipt, assertAdjustmentReceipt }
