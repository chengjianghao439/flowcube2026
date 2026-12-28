'use strict'

const AppError = require('../../utils/AppError')
const { assertInScope } = require('../../utils/warehouseScope')
const { assertSaleDocumentInScope } = require('../../utils/saleDocumentScope')

const actionPattern = /^(sale\.urgent|purchase\.expectedDate):([1-9]\d*)$/
const isDocumentAction = action => /^(sale\.urgent|purchase\.expectedDate):/.test(String(action ?? ''))
const invalid = () => { throw new AppError('操作结果与原单不符，请核对原操作', 409, 'ORDER_CHANGE_RECEIPT_INVALID') }

function validateResult(action, data) {
  const match = actionPattern.exec(action)
  if (!match || !Number.isSafeInteger(data?.id) || data.id !== Number(match[2])) invalid()
  if (match[1] === 'sale.urgent') {
    if (typeof data.isUrgent !== 'boolean' || !Number.isSafeInteger(data.syncedTaskCount) || data.syncedTaskCount < 0) invalid()
  } else if (data.expectedDate !== null && (typeof data.expectedDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(data.expectedDate))) {
    invalid()
  }
  return match[1]
}

// 调用方已锁定原单并检查当前仓库。固定动作和单号，正文指纹另存，改内容不能变成第二个请求。
async function beginOrderChange(conn, { action, requestKey, userId, payload }) {
  const { beginOperationRequest, creationFingerprint } = require('../../utils/operationRequest')
  const { bindChangeRequest } = require('./document-change-audit')
  const state = await beginOperationRequest(conn, { action, requestKey, userId })
  if (!state.enabled) return state
  await bindChangeRequest(conn, state, creationFingerprint(payload))
  if (state.replay) {
    const name = validateResult(action, state.responseData)
    const field = name === 'sale.urgent' ? 'isUrgent' : 'expectedDate'
    if (state.responseData[field] !== payload[field]) invalid()
  }
  return state
}

async function assertDocumentReceipt(db, receipt, scopeIds, { requestedAction, matchedAction } = {}) {
  if (!isDocumentAction(matchedAction)) return
  if (receipt.status !== 'success') {
    if (receipt.data != null) invalid()
    return
  }
  const name = validateResult(matchedAction, receipt.data)
  const id = receipt.resourceId
  const sale = name === 'sale.urgent'
  if (receipt.resourceType !== (sale ? 'sale_order' : 'purchase_order') || id !== receipt.data.id) invalid()
  const requested = String(requestedAction ?? '').trim()
  if (requested && ![name.split('.')[0], name, matchedAction, name + '.' + id].includes(requested)) invalid()
  if (sale) return assertSaleDocumentInScope(db, scopeIds, id, { entityName: '销售单回执' })
  const [[order]] = await db.query('SELECT id, warehouse_id FROM purchase_orders WHERE id=?', [id])
  if (!order || Number(order.id) !== id) invalid()
  assertInScope(scopeIds, order.warehouse_id, '采购单回执')
}

module.exports = { beginOrderChange, assertDocumentReceipt, isDocumentAction }
