'use strict'

const { lockStatusRow, compareAndSetStatus } = require('../../utils/statusTransition')
const { assertStatusAction } = require('../../constants/documentStatusRules')
const { SALE_STATUS_NAME } = require('../../constants/saleOrderStatus')
const { appendSaleEvent } = require('./sale.events')
const { fmt } = require('./sale.format')

// 仓储先锁销售单再锁任务。这里只在调用方的事务内重读销售状态、推进并记录事件。
async function syncPickingByWarehouseTaskWithinTransaction(conn, id, { taskId = null, taskNo = null } = {}) {
  const orderRow = await lockStatusRow(conn, {
    table: 'sale_orders',
    id,
    columns: 'id, order_no, status, task_id, task_no',
    entityName: '销售单',
  })
  if (Number(orderRow.status) === 3) return fmt(orderRow)
  const rule = assertStatusAction('sale', 'ship', orderRow.status)
  await compareAndSetStatus(conn, {
    table: 'sale_orders',
    id,
    fromStatus: rule.from,
    toStatus: rule.to,
    entityName: '销售单',
    extraSet: {
      ...(taskId ? { task_id: Number(taskId) } : {}),
      ...(taskNo ? { task_no: String(taskNo) } : {}),
    },
  })
  await appendSaleEvent(
    conn,
    id,
    'warehouse_ready_to_sort',
    '拣货完成',
    `销售单 ${orderRow.order_no} 已进入待分拣阶段`,
    null,
    { taskId: taskId != null ? Number(taskId) : null, taskNo: taskNo || null },
  )
  return {
    ...fmt(orderRow),
    status: rule.to,
    statusName: SALE_STATUS_NAME[rule.to],
    taskId: taskId != null ? Number(taskId) : (orderRow.task_id || null),
    taskNo: taskNo || orderRow.task_no || null,
  }
}

module.exports = { syncPickingByWarehouseTaskWithinTransaction }
