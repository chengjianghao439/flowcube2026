const AppError = require('../../utils/AppError')
const { assertInScope } = require('../../utils/warehouseScope')

const CREATE_ACTION = /^stockcheck\.create(?:\.[a-f0-9]{16})?$/
const invalid = () => new AppError('原创建结果与盘点单记录不一致，请联系管理员核对', 409, 'STOCKCHECK_CREATE_RECEIPT_INVALID')

function positiveId(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null
  if (typeof value === 'string' && !/^[1-9]\d*$/.test(value)) return null
  const id = Number(value)
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

async function assertStockcheckCreateResult(db, receipt, scopeWarehouseIds, { lock = false, warehouseId } = {}) {
  const id = positiveId(receipt?.resourceId)
  if (receipt?.resourceType !== 'stockcheck' || !id || positiveId(receipt?.data?.id) !== id) throw invalid()
  const [[doc]] = await db.query(
    'SELECT id, warehouse_id FROM inventory_checks WHERE id = ?' + (lock ? ' FOR SHARE' : ''),
    [id],
  )
  if (positiveId(doc?.id) !== id || !positiveId(doc?.warehouse_id)) {
    throw invalid()
  }
  assertInScope(scopeWarehouseIds, doc.warehouse_id, '盘点单')
  if (warehouseId !== undefined && positiveId(warehouseId) !== positiveId(doc.warehouse_id)) throw invalid()
}

async function assertStockcheckCreateReceipt(db, receipt, scopeWarehouseIds, context = {}) {
  if (!CREATE_ACTION.test(String(context.matchedAction ?? '')) || receipt?.status !== 'success') return
  await assertStockcheckCreateResult(db, receipt, scopeWarehouseIds)
}

module.exports = { assertStockcheckCreateResult, assertStockcheckCreateReceipt }
