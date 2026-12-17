'use strict'
const AppError = require('../../utils/AppError')
const { movementLines } = require('./sale.release-batches')
const { jsonObject } = require('../../utils/batch-receipts')
const { assertSaleDocumentInScope } = require('../../utils/saleDocumentScope')
const ordinaryName = action => /^sale\.(reserve|release|ship):/.test(String(action ?? ''))
const invalid = () => { throw new AppError('原销售操作结果与原单不一致，请保留原请求并核对', 409, 'SALE_OPERATION_RECEIPT_INVALID') }
const numericId = value => Number.isSafeInteger(value) && value > 0
const isSupplement = data => numericId(data?.releaseEventId) && numericId(data?.reservationEventId)
  && data.releaseEventId < data.reservationEventId && movementLines(data.reserved) && Object.keys(data).length === 3
const validReserveData = data => data === null || (data && numericId(data.reservationEventId)
  && (Object.keys(data).length === 1 || isSupplement(data)))

async function assertReserveEvent(db, receipt, scopeWarehouseIds) {
  if (receipt.status !== 'success') return
  if (!validReserveData(receipt.data) || receipt.resourceType !== 'sale_order'
    || !Number.isSafeInteger(receipt.resourceId) || receipt.resourceId <= 0) invalid()
  if (receipt.data === null) return
  const [[event]] = await db.query("SELECT id,payload_json FROM sale_order_events WHERE id=? AND sale_order_id=? AND event_type='reserved'",
    [receipt.data.reservationEventId, receipt.resourceId])
  if (Number(event?.id) !== receipt.data.reservationEventId) invalid()
  if (isSupplement(receipt.data)) {
    const payload = jsonObject(event.payload_json)
    if (Number(payload?.supplement?.releaseId) !== receipt.data.releaseEventId
      || JSON.stringify(movementLines(payload?.reserved)) !== JSON.stringify(movementLines(receipt.data.reserved))) invalid()
    if (Array.isArray(scopeWarehouseIds) && receipt.data.reserved.some(row =>
      !scopeWarehouseIds.some(id => Number(id) === Number(row.warehouseId)))) {
      throw new AppError('原补占记录中的发货仓不在当前权限范围', 403, 'WAREHOUSE_SCOPE_DENIED')
    }
  }
}
async function assertOrdinarySaleReceipt(db, receipt, scopeWarehouseIds, context = {}) {
  // Existing ordinary actions use a colon; Kit actions keep their separate dotted contract.
  if (!ordinaryName(context.matchedAction) || receipt.status !== 'success') return
  const match = /^sale\.(reserve|release|ship):([1-9]\d*)$/.exec(context.matchedAction)
  if (!match || !Number.isSafeInteger(Number(match[2])) || receipt.resourceType !== 'sale_order'
    || !Number.isSafeInteger(receipt.resourceId) || receipt.resourceId !== Number(match[2])) invalid()
  if (ordinaryName(context.requestedAction) && context.requestedAction !== context.matchedAction) invalid()
  if (match[1] === 'ship') {
    const result = receipt.data
    if (!result || !Array.isArray(result.tasks) || !result.tasks.length || typeof result.partial !== 'boolean'
      || !Number.isSafeInteger(result.remaining) || result.remaining < 0 || result.partial !== (result.remaining > 0)) invalid()
    const ids = new Set()
    for (const task of result.tasks) {
      if (!task || !Number.isSafeInteger(task.taskId) || task.taskId <= 0 || ids.has(task.taskId)
        || typeof task.taskNo !== 'string' || !task.taskNo.trim() || typeof task.warehouseName !== 'string') invalid()
      ids.add(task.taskId)
    }
  } else if (match[1] === 'reserve' ? !validReserveData(receipt.data) : receipt.data !== null) invalid()
  // A receipt confirms the original write; it does not reapply fresh-operation eligibility.
  await assertSaleDocumentInScope(db, scopeWarehouseIds, receipt.resourceId, { entityName: '销售操作回执' })
  if (match[1] === 'reserve') await assertReserveEvent(db, receipt, scopeWarehouseIds)
}

// 早期四个动作写入固定名称，后续普通销售单用冒号和单号。套单点号动作另有守卫。
const legacyActions = new Set(['sale.adjust', 'sale.reserve', 'sale.ship', 'sale.release'])
const documentPattern = /^sale\.(adjust|delivery-info|cancel|delete|rebind_expected|update):([1-9]\d*)(?:\.([a-f0-9]{16}))?$/
function isDocumentAction(action) {
  return legacyActions.has(action) || /^sale\.(adjust|delivery-info|cancel|delete|rebind_expected|update):/.test(String(action ?? ''))
}

async function assertAdjustmentSource(db, orderId, data, scopeIds) {
  if (data?.adjustmentId == null && data?.targetTaskId == null) return
  const { assertInScope } = require('../../utils/warehouseScope')
  const adjustment = data.adjustmentId != null
  const key = adjustment ? data.adjustmentId : data.targetTaskId
  if (!numericId(key)) invalid()
  const sql = adjustment
    ? 'SELECT wt.id,wt.warehouse_id,a.adjustment_no FROM sale_order_adjustments a ' +
      'JOIN warehouse_tasks wt ON wt.id=a.warehouse_task_id AND wt.sale_order_id=a.sale_order_id WHERE a.id=? AND a.sale_order_id=?'
    : 'SELECT id,warehouse_id FROM warehouse_tasks WHERE id=? AND sale_order_id=?'
  const [[task]] = await db.query(sql, [key, orderId])
  if (!numericId(Number(task?.warehouse_id)) || (data.targetTaskId != null && Number(task.id) !== data.targetTaskId)
    || (data.adjustmentNo != null && task.adjustment_no !== data.adjustmentNo)) invalid()
  assertInScope(scopeIds, task.warehouse_id, '原改单任务')
}

async function assertExpectedRebind(db, data, scopeIds, currentRead = false) {
  const { assertInScope } = require('../../utils/warehouseScope')
  if (!numericId(data?.warehouseId) || !numericId(data.fromPurchaseOrderId) || !numericId(data.toPurchaseOrderId)
    || data.fromPurchaseOrderId === data.toPurchaseOrderId) invalid()
  assertInScope(scopeIds, data.warehouseId, '原改绑结果')
  const ids = [data.fromPurchaseOrderId, data.toPurchaseOrderId].sort((a, b) => a - b)
  const [orders] = await db.query(
    'SELECT id,order_no,warehouse_id FROM purchase_orders WHERE id IN (?) ORDER BY id' + (currentRead ? ' FOR SHARE' : ''),
    [ids],
  )
  const from = orders.find(row => Number(row.id) === data.fromPurchaseOrderId)
  const to = orders.find(row => Number(row.id) === data.toPurchaseOrderId)
  if (!numericId(Number(from?.warehouse_id)) || !numericId(Number(to?.warehouse_id))
    || from.order_no !== data.fromOrderNo || to.order_no !== data.toOrderNo) invalid()
  assertInScope(scopeIds, from.warehouse_id, '原采购单')
  assertInScope(scopeIds, to.warehouse_id, '目标采购单')
}

async function assertDocumentReceipt(db, receipt, scopeIds, { matchedAction, requestedAction } = {}) {
  if (!isDocumentAction(matchedAction)) return
  if (receipt.status !== 'success') {
    if (receipt.data != null) invalid()
    return
  }
  const id = receipt.resourceId
  if (!numericId(id) || receipt.resourceType !== 'sale_order') invalid()
  const match = documentPattern.exec(matchedAction)
  if (!legacyActions.has(matchedAction) && (!match || Number(match[2]) !== id || (match[3] && match[1] !== 'update'))) invalid()
  const name = match ? match[1] : matchedAction.slice(5)
  const requested = documentPattern.exec(String(requestedAction ?? '').trim())
  if (requested && (requested[1] !== name || Number(requested[2]) !== id || (requested[3] && requested[3] !== match?.[3]))) invalid()
  if (name === 'delivery-info' && receipt.data?.id !== id) invalid()

  // 按原单头和全部明细核当前范围，已取消或软删除不影响本人确认当时的合法结果。
  await assertSaleDocumentInScope(db, scopeIds, id, { entityName: '销售单回执' })
  if (name === 'adjust') await assertAdjustmentSource(db, id, receipt.data, scopeIds)
  if (name === 'rebind_expected') await assertExpectedRebind(db, receipt.data, scopeIds)
}

module.exports = { assertOrdinarySaleReceipt, assertReserveEvent, isDocumentAction, assertDocumentReceipt, assertExpectedRebind }
