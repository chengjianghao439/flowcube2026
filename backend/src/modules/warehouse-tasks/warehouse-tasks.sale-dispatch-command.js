'use strict'

const { assertQtyPrecision } = require('../../utils/qtyPrecision')
const AppError = require('../../utils/AppError')
const { WT_STATUS } = require('../../constants/warehouseTaskStatus')
const { WT_EVENT, record: recordEvent } = require('./warehouse-task-events.service')
const { genTaskNo, logSideEffectFailure } = require('./warehouse-tasks.helpers')

/**
 * 销售派发在原订单事务中借用连接创建任务
 * 原单事务成功提交后按仓库队列分配分拣格
 * status=2 拣货中（跳过待拣货，直接可拣）
 */
async function createForSaleOrder({ saleOrderId, saleOrderNo, customerId, customerName, warehouseId, warehouseName, items, priority = 2, conn: extConn }) {
  if (!extConn) throw new AppError('销售出库任务须在原单事务中生成',500,'WAREHOUSE_TASK_TRANSACTION_REQUIRED')
  const useConn = extConn
  await assertQtyPrecision(useConn, items.map(item => ({productId:item.productId,qty:item.quantity,label:'仓库任务数量'})))
  const taskNo = await genTaskNo(useConn)
  const taskPriority = [1, 2, 3].includes(Number(priority)) ? Number(priority) : 2
  const [r] = await useConn.query(
    `INSERT INTO warehouse_tasks (task_no,sale_order_id,sale_order_no,customer_id,customer_name,warehouse_id,warehouse_name,status,priority) VALUES (?,?,?,?,?,?,?,${WT_STATUS.PICKING},?)`,
    [taskNo, saleOrderId, saleOrderNo, customerId, customerName, warehouseId, warehouseName, taskPriority]
  )
  const taskId = r.insertId
  for (const item of items) {
    await useConn.query(
      `INSERT INTO warehouse_task_items (task_id,product_id,product_code,product_name,unit,article_number,spec,color,required_qty,allow_decimal_qty_snapshot,picked_qty) VALUES (?,?,?,?,?,?,?,?,?,?,0)`,
      [taskId, item.productId, item.productCode, item.productName, item.unit, item.articleNumber || null, item.spec || null, item.color || null, item.quantity, item.allowDecimalQtySnapshot ?? null]
    )
  }
  // 记录任务创建事件
  try {
    await recordEvent(useConn, {
      taskId, taskNo,
      eventType:  WT_EVENT.TASK_CREATED,
      toStatus:   WT_STATUS.PICKING,
      detail:     { itemCount: items.length },
    })
  } catch (eventErr) {
    logSideEffectFailure('仓库任务事件写入失败：任务创建事件', eventErr, {
      taskId,
      taskNo,
      eventType: WT_EVENT.TASK_CREATED,
    })
  }
  return { taskId, taskNo }
}

module.exports = { createForSaleOrder }
