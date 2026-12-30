'use strict'

const { actionBase, receiptAction, assertResource, assertWarehouse, positiveId, invalid } = require('./warehouse-work-receipt')

const resources = {
  'warehouse.shortage-report': ['warehouse_task', 'taskId'],
  'warehouse.shortage-dismiss': ['warehouse_task_shortage', 'id'],
  'shortage.to-stockcheck-draft': ['stockcheck', 'stockcheckId'],
}

const isWorkAction = action => actionBase(action, resources) != null
async function assertRejectedReport(db, receipt, scopeIds, context) {
  const match = /^warehouse\.shortage-report\.([1-9]\d*)$/.exec(context.matchedAction)
  if (!match) return
  const id = positiveId(match[1])
  const resource = { resourceType: 'warehouse_task', resourceId: id }
  assertResource(resource, context, 'warehouse.shortage-report', 'warehouse_task', 'taskId')
  const [[task]] = await db.query('SELECT warehouse_id FROM warehouse_tasks WHERE id = ? AND deleted_at IS NULL', [id])
  assertWarehouse(task?.warehouse_id, null, scopeIds, context)
  const [[row]] = await db.query(
    `SELECT resource_type, resource_id, request_fingerprint FROM operation_requests
     WHERE request_key=? AND action=? AND user_id=? AND status=2`,
    [String(context.requestedKey ?? '').trim(), context.matchedAction, positiveId(context.requestedUserId)],
  )
  if (!row) throw invalid()
  // 历史失败只给原提示。缺少可核对内容时不能通知设备解除待确认。
  if (row.resource_type == null && row.resource_id == null && row.request_fingerprint == null) return
  if (row.resource_type !== resource.resourceType || positiveId(row.resource_id) !== id ||
    !/^[a-f0-9]{16}$/.test(row.request_fingerprint)) throw invalid()
  Object.assign(receipt, resource, { shortageFailureFingerprint: row.request_fingerprint })
}

async function assertWorkReceipt(db, receipt, scopeIds, context = {}) {
  const action = receiptAction(receipt, context, resources)
  if (receipt.status === 'failed') return assertRejectedReport(db, receipt, scopeIds, context)
  if (!action) return
  const [type, field] = resources[action]
  const id = assertResource(receipt, context, action, type, field, type === 'stockcheck')
  const { data } = receipt
  let row
  if (type === 'stockcheck') {
    const lock = context.replayWarehouseId !== undefined ? ' FOR SHARE' : ''
    ;[[row]] = await db.query('SELECT warehouse_id FROM inventory_checks WHERE id = ? AND deleted_at IS NULL' + lock, [id])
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
