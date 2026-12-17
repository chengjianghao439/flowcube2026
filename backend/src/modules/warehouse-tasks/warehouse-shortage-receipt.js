'use strict'

const { actionBase, receiptAction, assertResource, assertWarehouse, positiveId, invalid } = require('./warehouse-work-receipt')

const resources = {
  'warehouse.shortage-report': ['warehouse_task', 'taskId'],
  'warehouse.shortage-dismiss': ['warehouse_task_shortage', 'id'],
  'shortage.to-stockcheck-draft': ['stockcheck', 'stockcheckId'],
}

const isWorkAction = action => actionBase(action, resources) != null
async function assertWorkReceipt(db, receipt, scopeIds, context = {}) {
  const action = receiptAction(receipt, context, resources)
  if (!action) return
  const [type, field] = resources[action]
  const id = assertResource(receipt, context, action, type, field, type === 'stockcheck')
  const { data } = receipt
  let row
  if (type === 'stockcheck') {
    ;[[row]] = await db.query('SELECT warehouse_id FROM inventory_checks WHERE id = ? AND deleted_at IS NULL', [id])
  } else if (type === 'warehouse_task_shortage') {
    ;[[row]] = await db.query('SELECT warehouse_id, task_id FROM warehouse_task_shortages WHERE id = ?', [id])
    if (data?.taskId != null && positiveId(data.taskId) !== positiveId(row?.task_id)) throw invalid()
  } else if (data?.id != null) {
    // 上报动作的 resource_id 指向任务，返回的 id 则指向新建的异常。
    ;[[row]] = await db.query(
      'SELECT wt.warehouse_id, s.warehouse_id AS shortage_warehouse_id FROM warehouse_tasks wt ' +
      'JOIN warehouse_task_shortages s ON s.task_id = wt.id WHERE wt.id = ? AND s.id = ? AND wt.deleted_at IS NULL',
      [id, positiveId(data.id)],
    )
    if (positiveId(row?.warehouse_id) !== positiveId(row?.shortage_warehouse_id)) throw invalid()
  } else {
    ;[[row]] = await db.query('SELECT warehouse_id FROM warehouse_tasks WHERE id = ? AND deleted_at IS NULL', [id])
  }
  assertWarehouse(row?.warehouse_id, data, scopeIds, context)
}

module.exports = { isWorkAction, assertWorkReceipt }
