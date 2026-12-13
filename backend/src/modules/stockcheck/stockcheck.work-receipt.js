'use strict'

const AppError = require('../../utils/AppError')

// 兼容原固定动作与带盘点单号的动作。宽前缀查询按实际命中动作鉴权。
const workAction = /^stockcheck\.(scan|loc-scan|surplus|submit|refresh|approve|reject|cancel|cancel-draft)(?:[.:]([1-9]\d*))?$/
const isStockcheckWorkAction = action => workAction.test(String(action ?? ''))
const positiveId = id => Number.isSafeInteger(id) && id > 0
const inconsistent = () => new AppError('原盘点结果与单据不一致，请核对原操作', 409, 'STOCKCHECK_RECEIPT_INVALID')

async function assertStockcheckWorkReceipt(db, receipt, scopeWarehouseIds, { matchedAction, pdaWarehouseId } = {}) {
  const match = workAction.exec(String(matchedAction ?? ''))
  if (!match) return
  // 版本冲突的失败回执无 resource_id，单据号由服务端的资源级 action 提供。
  const actionId = match[2] == null ? null : Number(match[2])
  const id = actionId ?? receipt.resourceId
  if (!positiveId(id)) throw inconsistent()
  if (receipt.status === 'success' && (receipt.resourceType !== 'stockcheck' || receipt.resourceId !== id)) {
    throw inconsistent()
  }
  if (['surplus', 'refresh', 'approve', 'reject'].includes(match[1]) && receipt.status === 'success' && receipt.data?.checkId !== id) throw inconsistent()
  const [[check]] = await db.query('SELECT warehouse_id FROM inventory_checks WHERE id = ? AND deleted_at IS NULL', [id])
  const warehouseId = Number(check?.warehouse_id)
  if (!positiveId(warehouseId)) throw inconsistent()
  require('../../utils/warehouseScope').assertInScope(scopeWarehouseIds, warehouseId, '盘点单')
  if (pdaWarehouseId != null && Number(pdaWarehouseId) !== warehouseId) {
    throw new AppError('当前作业仓库与盘点单仓库不一致', 403, 'PDA_WAREHOUSE_MISMATCH')
  }
}

module.exports = { isStockcheckWorkAction, assertStockcheckWorkReceipt }
