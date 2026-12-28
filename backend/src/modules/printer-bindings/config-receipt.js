'use strict'

const { positiveId, assertWarehouse, invalid } = require('../warehouse-tasks/warehouse-work-receipt')

const actionPattern = /^(area\.create|area\.edit|printer\.bind|printer\.uses)\.([1-9]\d*)$/
const isWorkAction = action => actionPattern.test(String(action ?? ''))

async function assertWorkReceipt(db, receipt, scopeIds, context = {}) {
  const match = actionPattern.exec(String(context.matchedAction ?? ''))
  if (!match) return
  const { data } = receipt
  if (receipt.status !== 'success') {
    if (data != null) throw invalid()
    return
  }
  const action = match[1]
  const actionId = positiveId(match[2])
  const id = positiveId(receipt.resourceId)
  const result = data?.result
  if (receipt.resourceType != null || positiveId(result?.id) !== id || !/^[a-f0-9]{64}$/.test(data.fingerprint)) throw invalid()
  const requested = String(context.requestedAction ?? '').trim()
  if (isWorkAction(requested) && requested !== context.matchedAction) throw invalid()

  // 旧建区结果有原仓。绑定已有打印机按机器编号，新建绑定则按仓号，二者相等时不可猜测。
  const area = action.startsWith('area.')
  const suffixWarehouse = action === 'area.create' || (action === 'printer.bind' && actionId !== id)
  if (!suffixWarehouse && actionId !== id) throw invalid()
  const origins = [data.warehouseId, context.verifiedWarehouseId]
  if (area) origins.push(positiveId(result.warehouseId))
  if (suffixWarehouse) origins.push(actionId)
  const warehouses = new Set(origins.filter(value => value != null).map(positiveId))
  if (warehouses.size > 1) throw invalid()
  const [original] = warehouses
  if (original != null) assertWarehouse(original, null, scopeIds, context)

  const sql = area
    ? 'SELECT warehouse_id FROM warehouse_areas WHERE id = ?'
    : 'SELECT warehouse_id,code FROM printers WHERE id = ?'
  const [[current]] = await db.query(sql, [id])
  const warehouseId = positiveId(current?.warehouse_id)
  assertWarehouse(warehouseId, null, scopeIds, context)
  if (area) {
    if (original !== warehouseId) throw invalid()
    return
  }

  // 解除绑定后打印机可以改仓、改编码。旧仓不可证时，仅不限仓的非 PDA 可查看原覆盖提示。
  const limited = Array.isArray(scopeIds) || context.isPda || context.pdaWarehouseId != null
  const changed = original == null ? limited : original !== warehouseId
  const visible = { id }
  if (action === 'printer.bind' && result.code && result.code === current.code) visible.code = result.code
  if (!changed && Object.hasOwn(result, 'warning')) visible.warning = result.warning
  receipt.data = { ...data, result: visible }
}

module.exports = { isWorkAction, assertWorkReceipt }
