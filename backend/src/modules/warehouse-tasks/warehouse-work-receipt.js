'use strict'

const AppError = require('../../utils/AppError')
const { assertInScope } = require('../../utils/warehouseScope')

// 只识别已有的写入动作。扫码结果中的 id 是扫描记录或包裹，作业范围以原任务为准。
const resources = {
  'stock_init.verify': ['stock_init_item', 'itemId'],
  'stock_init.complete': ['stock_init_batch', 'id'],
  'inbound.receive': ['inbound_task', 'taskId'],
  'inbound.putaway': ['inbound_task', 'taskId'],
  'return.receive': ['return_task', 'taskId'],
  'return.check': ['return_task', 'taskId'],
  'return.putaway': ['return_task', 'taskId'],
  'scan-log.pick': ['warehouse_task', 'taskId'],
  'scan-log.check': ['warehouse_task', 'taskId'],
  'scan-log.cancel-return': ['warehouse_task', 'taskId'],
  'scan-log.cancel-return-box': ['warehouse_task', 'taskId'],
  'warehouse.check-done': ['warehouse_task', 'taskId'],
  'warehouse.pack-done': ['warehouse_task', 'taskId'],
  'warehouse.ready-to-ship': ['warehouse_task', 'taskId'],
  'warehouse.ship': ['warehouse_task', 'taskId'],
  'warehouse.sort': ['warehouse_task', 'taskId'],
  'warehouse.assignSortingBin': ['warehouse_task', 'taskId'],
  'warehouse.releaseSortingBin': ['sorting_bin', 'binId'],
  'warehouse.autoAssignSortingBins': ['warehouse', 'warehouseId'],
  'stock_outbound.create': ['stock_outbound_order', 'id'],
  'stock_outbound.execute': ['stock_outbound_order', 'id'],
}

const queries = {
  stock_init_item: 'SELECT i.batch_id, b.warehouse_id FROM stock_init_items i JOIN stock_init_batches b ON b.id = i.batch_id WHERE i.id = ? AND b.deleted_at IS NULL',
  stock_init_batch: 'SELECT warehouse_id FROM stock_init_batches WHERE id = ? AND deleted_at IS NULL',
  inbound_task: 'SELECT warehouse_id FROM inbound_tasks WHERE id = ? AND deleted_at IS NULL',
  return_task: 'SELECT warehouse_id FROM return_tasks WHERE id = ? AND deleted_at IS NULL',
  warehouse_task: 'SELECT warehouse_id FROM warehouse_tasks WHERE id = ? AND deleted_at IS NULL',
  warehouse: 'SELECT id AS warehouse_id FROM inventory_warehouses WHERE id = ? AND deleted_at IS NULL',
  stock_outbound_order: 'SELECT warehouse_id FROM stock_outbound_orders WHERE id = ? AND deleted_at IS NULL',
}

const invalid = () => new AppError('原作业结果与业务记录不一致，请核对原操作', 409, 'WAREHOUSE_WORK_RECEIPT_INVALID')

function positiveId(value) {
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) value = Number(value)
  if (!Number.isSafeInteger(value) || value <= 0) throw invalid()
  return value
}

// 宽前缀只用于查找，权限检查使用实际命中的完整动作。旧固定动作仍以资源列为准。
function actionBase(action, definitions) {
  const name = String(action ?? '')
  if (Object.hasOwn(definitions, name)) return name
  const base = name.replace(/[.:][^.:]*$/, '')
  return Object.hasOwn(definitions, base) ? base : null
}

function receiptAction(receipt, context, definitions) {
  const action = actionBase(context.matchedAction, definitions)
  if (!action || receipt.status === 'success') return action
  // 待确认、未命中和失败只应带状态与提示，不能携带未经复核的业务快照。
  if (receipt.data != null) throw invalid()
  return null
}

function assertResource(receipt, context, action, type, field, creation = false) {
  const id = positiveId(receipt.resourceId)
  if (receipt.resourceType !== type) throw invalid()
  const { matchedAction, requestedAction } = context
  if (matchedAction !== action) {
    const tail = matchedAction.slice(action.length)
    if (creation ? !/^\.[a-f0-9]{16}$/.test(tail) : (tail !== '.' + id && tail !== ':' + id)) throw invalid()
  }
  const requested = String(requestedAction ?? '').trim()
  const explicit = /[.:]([1-9]\d*)$/.exec(requested)
  // 创建类末尾可能恰好是十六位纯数字指纹。
  if (explicit && !(creation && requested === action + '.' + explicit[1] && explicit[1].length === 16)
    && positiveId(explicit[1]) !== id) throw invalid()
  const snapshot = receipt.data?.[field]
  if ((snapshot != null || context.replayWarehouseId !== undefined) && positiveId(snapshot) !== id) throw invalid()
  return id
}

function assertWarehouse(value, data, scopeIds, { isPda, pdaWarehouseId, replayWarehouseId }) {
  const warehouseId = positiveId(value)
  if (data?.warehouseId != null && positiveId(data.warehouseId) !== warehouseId) throw invalid()
  assertInScope(scopeIds, warehouseId, '作业回执')
  if (replayWarehouseId !== undefined && positiveId(replayWarehouseId) !== warehouseId) throw invalid()
  if ((isPda || pdaWarehouseId != null) && pdaWarehouseId !== warehouseId && pdaWarehouseId !== String(warehouseId)) {
    throw new AppError('当前作业仓库与原操作仓库不一致', 403, 'PDA_WAREHOUSE_MISMATCH')
  }
}

const isWorkAction = action => actionBase(action, resources) != null
async function assertWorkReceipt(db, receipt, scopeIds, context = {}) {
  const action = receiptAction(receipt, context, resources)
  if (!action) {
    if (receipt.status === 'failed') await checkInitFailure(db, receipt, scopeIds, context)
    return
  }
  const [type, field] = resources[action]
  const id = assertResource(receipt, context, action, type, field, action === 'stock_outbound.create')
  if (type === 'sorting_bin') {
    // 释放后空格可删除，原任务仍能证明当时的仓库。绝不按格号查后来重建的格。
    if (positiveId(receipt.data?.binId) !== id) throw invalid()
    const taskId = positiveId(receipt.data?.taskId)
    const [[original]] = await db.query(
      `SELECT wt.warehouse_id, sb.warehouse_id AS bin_warehouse_id
         FROM warehouse_tasks wt LEFT JOIN sorting_bins sb ON sb.id=?
        WHERE wt.id=? AND wt.deleted_at IS NULL`,
      [id, taskId],
    )
    if (original?.bin_warehouse_id != null && Number(original.warehouse_id) !== Number(original.bin_warehouse_id)) throw invalid()
    assertWarehouse(original?.warehouse_id, receipt.data, scopeIds, context)
    return
  }
  const sql = context.replayWarehouseId !== undefined ? queries[type] + ' FOR SHARE' : queries[type]
  const [[row]] = await db.query(sql, [id])
  if (type === 'stock_init_item' && receipt.data?.batchId != null
    && positiveId(receipt.data.batchId) !== positiveId(row?.batch_id)) throw invalid()
  assertWarehouse(row?.warehouse_id, receipt.data, scopeIds, context)
}

async function checkInitFailure(db, receipt, scopeIds, context) {
  const matched = /^(stock_init\.(?:verify|complete))\.([1-9]\d*)$/.exec(context.matchedAction)
  if (!matched) {
    // 无编号的历史失败只保留原状态，不补造可以解除待确认的资源和内容证明。
    if (/^stock_init\.(?:verify|complete)[.:]/.test(context.matchedAction)) throw invalid()
    return
  }
  const id = positiveId(matched[2])
  const [type, field] = resources[matched[1]]
  const resource = { resourceType: type, resourceId: id }
  assertResource(resource, context, matched[1], type, field)
  const [[original]] = await db.query(queries[type], [id])
  assertWarehouse(original?.warehouse_id, null, scopeIds, context)
  const [[proof]] = await db.query(
    `SELECT resource_type, resource_id, request_fingerprint FROM operation_requests
      WHERE request_key=? AND action=? AND user_id=? AND status=2`,
    [String(context.requestedKey ?? '').trim(), context.matchedAction, positiveId(context.requestedUserId)],
  )
  if (!proof || proof.resource_type !== type || positiveId(proof.resource_id) !== id
    || typeof proof.request_fingerprint !== 'string' || !/^[a-f0-9]{16}$/.test(proof.request_fingerprint)) throw invalid()
  Object.assign(receipt, resource, { stockInitFailureFingerprint: proof.request_fingerprint })
}

module.exports = { isWorkAction, assertWorkReceipt, actionBase, receiptAction, assertResource, assertWarehouse, positiveId, invalid }
