'use strict'

const AppError = require('../../utils/AppError')
const { assertSaleDocumentInScope } = require('../../utils/saleDocumentScope')

const actionPattern = /^credit\.(approve|reject)(?:\.([1-9]\d*))?$/
const isDocumentAction = action => actionPattern.test(String(action ?? ''))
const invalid = () => new AppError('信用放行回执与原申请不一致，请核对原操作', 409, 'CREDIT_RECEIPT_INVALID')

async function assertDocumentReceipt(db, receipt, scopeIds, { matchedAction, requestedAction } = {}) {
  const matched = actionPattern.exec(String(matchedAction ?? ''))
  if (!matched) return
  if (receipt.status !== 'success') {
    if (receipt.data != null) throw invalid()
    return
  }
  const requested = actionPattern.exec(String(requestedAction ?? '').trim())
  const id = receipt.resourceId
  if (receipt.resourceType !== 'credit_override' || !Number.isSafeInteger(id) || id <= 0 || receipt.data?.id !== id
    || (matched[2] && Number(matched[2]) !== id)
    || (requested && (requested[1] !== matched[1] || (requested[2] && Number(requested[2]) !== id)))) throw invalid()

  // 原申请可能已审批或撤销。只复核归属，不要求当前节点仍待该用户处理。
  const [[row]] = await db.query('SELECT sale_order_id FROM sale_credit_overrides WHERE id = ?', [id])
  const saleId = Number(row?.sale_order_id)
  if (!Number.isSafeInteger(saleId) || saleId <= 0) throw invalid()
  await assertSaleDocumentInScope(db, scopeIds, saleId, { entityName: '信用放行回执' })
}

module.exports = { isDocumentAction, assertDocumentReceipt }
