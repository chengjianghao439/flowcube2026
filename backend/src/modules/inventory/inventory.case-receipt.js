'use strict'

const { assertQtyScale } = require('../../utils/qtyPrecision')
const { roundQty } = require('../../utils/unitConversion')
const {
  actionBase, receiptAction, assertResource, assertWarehouse, positiveId, invalid,
} = require('../warehouse-tasks/warehouse-work-receipt')

const actions = {
  'inventory.batch-move': 'location',
  'inventory.container.split-cases': 'inventory_container',
  'inventory.container.merge-cases': 'inventory_container',
}

const isWorkAction = action => actionBase(action, actions) != null
const barcode = value => typeof value === 'string' && Boolean(value.trim()) && value.length <= 64

function containerIds(items, min, max) {
  if (!Array.isArray(items) || items.length < min || items.length > max) throw invalid()
  const ids = items.map(item => {
    if (!barcode(item?.barcode)) throw invalid()
    return positiveId(item.containerId)
  })
  if (new Set(ids).size !== ids.length) throw invalid()
  return ids
}

function checkSources(ids, requested) {
  if (requested == null) return
  const set = new Set(requested.map(positiveId))
  if (ids.length !== set.size || ids.some(id => !set.has(id))) throw invalid()
}

function caseProof(action, id, data, context) {
  const merge = action === 'inventory.container.merge-cases'
  const items = merge ? data.sources : data.created
  // 最多拆 100 箱，另有一个自动生成的余量箱。
  const ids = containerIds(items, merge ? 2 : 1, merge ? 50 : 101)
  if (items.some(item => !Number.isFinite(item.qty) || item.qty <= 0)) throw invalid()
  if (merge) {
    // 幂等资源取最小来源编号。合箱流水按用户扫描的首箱关联，二者不一定相同。
    if (Math.min(...ids) !== id || !barcode(data.newBarcode) || ids.includes(positiveId(data.newContainerId))) throw invalid()
    checkSources(ids, context.sourceIds)
    return {
      kind: 'container_merge', ref: ids[0],
      entries: [...items, { containerId: data.newContainerId, barcode: data.newBarcode, qty: data.totalQty }],
    }
  }
  if (positiveId(data.sourceContainerId) !== id || !barcode(data.sourceBarcode) || ids.includes(id)) throw invalid()
  if (context.qtys) {
    const requested = items.filter(item => !item.isRemainder)
    // 与首次拆箱保持一致，先校验原值，再按两位精度消除浮点运算噪声。
    for (const qty of context.qtys) assertQtyScale(qty, '拆箱数量')
    if (requested.length !== context.qtys.length || requested.some((item, i) => item.qty !== roundQty(context.qtys[i]))) throw invalid()
  }
  return {
    kind: 'container_split', ref: id,
    entries: [...items, ...items.map(item => ({ containerId: id, barcode: data.sourceBarcode, qty: item.qty }))],
  }
}

async function assertWorkReceipt(db, receipt, scopeIds, context = {}) {
  const action = receiptAction(receipt, context, actions)
  if (!action) return
  const { data } = receipt
  const id = assertResource(receipt, context, action, actions[action], action === 'inventory.batch-move' ? 'locationId' : 'resourceId')
  const warehouseId = positiveId(data?.warehouseId)
  assertWarehouse(warehouseId, data, scopeIds, context)
  if (action === 'inventory.batch-move') {
    // 移库不改数量也不写拆分流水。库位可在移空后改仓，旧回执以原仓和当时的箱号为准。
    const ids = containerIds(data.containers, 1, 100)
    if (positiveId(data.locationId) !== id || ids.length !== data.movedCount) throw invalid()
    checkSources(ids, context.sourceIds)
    return
  }
  const proof = caseProof(action, id, data, context)
  const productId = positiveId(data.productId)
  const ids = [...new Set(proof.entries.map(item => item.containerId))]
  // 查回核原始条码。写事务已锁来源容器，只当前读流水，不再反向锁其它容器。
  const source = context.currentRead
    ? 'SELECT l.container_id,l.quantity,l.product_id,l.warehouse_id FROM inventory_logs l FORCE INDEX (idx_inv_logs_container)'
    : 'SELECT l.container_id,l.quantity,l.product_id,l.warehouse_id,c.barcode FROM inventory_logs l JOIN inventory_containers c ON c.id=l.container_id'
  const [rows] = await db.query(
    source + " WHERE l.ref_type=? AND l.ref_id=? AND l.log_source_type='container_split' AND l.log_source_ref_id=?" +
    ' AND l.product_id=? AND l.warehouse_id=? AND l.container_id IN (?)' + (context.currentRead ? ' FOR SHARE' : ''),
    [proof.kind, proof.ref, proof.ref, productId, warehouseId, ids],
  )
  const found = new Map()
  for (const row of rows) {
    if (Number(row.product_id) !== productId || Number(row.warehouse_id) !== warehouseId) continue
    const key = [Number(row.container_id), Number(row.quantity), context.currentRead ? '' : row.barcode].join(':')
    found.set(key, (found.get(key) || 0) + 1)
  }
  for (const item of proof.entries) {
    const key = [item.containerId, item.qty, context.currentRead ? '' : item.barcode].join(':')
    if (!found.get(key)) throw invalid()
    found.set(key, found.get(key) - 1)
  }
}

// beginResourceOperationRequest 的返回值不带原资源列。仅在同键重放时按本人和回执主键复核。
async function assertReplay(db, state, scopeIds, context) {
  const [[row]] = await db.query(
    'SELECT action,resource_type,resource_id,status,response_json FROM operation_requests WHERE id=? AND user_id <=> ? FOR SHARE',
    [state.id, state.userId],
  )
  if (!row || Number(row.status) !== 1 || row.action !== state.action || !isWorkAction(row.action)) throw invalid()
  let data
  try { data = JSON.parse(row.response_json) } catch { throw invalid() }
  if (JSON.stringify(data) !== JSON.stringify(state.responseData)) throw invalid()
  await assertWorkReceipt(db, {
    status: 'success', resourceType: row.resource_type, resourceId: Number(row.resource_id), data,
  }, scopeIds, { ...context, matchedAction: row.action, currentRead: true })
}

module.exports = { isWorkAction, assertWorkReceipt, assertReplay }
