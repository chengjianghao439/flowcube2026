const AppError = require('../../utils/AppError')
const { assertTransferInScope } = require('../../utils/warehouseScope')

const CREATE_ACTION = /^transfer\.create(?:\.[a-f0-9]{16})?$/
const invalid = () => new AppError('原创建结果与调拨单记录不一致，请联系管理员核对', 409, 'TRANSFER_CREATE_RECEIPT_INVALID')

function positiveId(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null
  if (typeof value === 'string' && !/^[1-9]\d*$/.test(value)) return null
  const id = Number(value)
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

async function assertTransferCreateResult(db, receipt, scopeWarehouseIds, { lock = false, fromWarehouseId, toWarehouseId } = {}) {
  const id = positiveId(receipt?.resourceId)
  if (receipt?.resourceType !== 'transfer_order' || !id || positiveId(receipt?.data?.id) !== id) throw invalid()
  const [[order]] = await db.query(
    'SELECT id, from_warehouse_id, to_warehouse_id FROM transfer_orders WHERE id = ?' + (lock ? ' FOR SHARE' : ''),
    [id],
  )
  if (positiveId(order?.id) !== id || !positiveId(order?.from_warehouse_id) || !positiveId(order?.to_warehouse_id)) {
    throw invalid()
  }
  assertTransferInScope(scopeWarehouseIds, order.from_warehouse_id, order.to_warehouse_id)
  if (fromWarehouseId !== undefined && positiveId(fromWarehouseId) !== positiveId(order.from_warehouse_id)) throw invalid()
  if (toWarehouseId !== undefined && positiveId(toWarehouseId) !== positiveId(order.to_warehouse_id)) throw invalid()
}

async function assertTransferCreateReceipt(db, receipt, scopeWarehouseIds, context = {}) {
  if (!CREATE_ACTION.test(String(context.matchedAction ?? '')) || receipt?.status !== 'success') return
  await assertTransferCreateResult(db, receipt, scopeWarehouseIds)
}

module.exports = { assertTransferCreateResult, assertTransferCreateReceipt }
