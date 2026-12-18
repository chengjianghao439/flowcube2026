'use strict'

const AppError = require('../../utils/AppError')
const { assertInScope, assertTransferInScope } = require('../../utils/warehouseScope')
const { assertSaleDocumentInScope } = require('../../utils/saleDocumentScope')

const actionPattern = /^fulfillment\.(sale|purchase|inbound|transfer)\.([1-9]\d*)\.(dates|create|issue\.([1-9]\d*))$/
const isDocumentAction = action => actionPattern.test(String(action ?? ''))
const invalid = () => new AppError('履约处理结果与原单据或事项不一致，请核对原操作', 409, 'FULFILLMENT_RECEIPT_INVALID')
const positive = id => Number.isSafeInteger(id) && id > 0
const sources = {
  purchase: 'SELECT warehouse_id FROM purchase_orders WHERE id = ?',
  inbound: 'SELECT warehouse_id FROM inbound_tasks WHERE id = ?',
  transfer: 'SELECT from_warehouse_id,to_warehouse_id FROM transfer_orders WHERE id = ?',
}

async function assertDocumentReceipt(db, receipt, scopeIds, { matchedAction, requestedAction } = {}) {
  const match = actionPattern.exec(String(matchedAction ?? ''))
  if (!match) return
  if (receipt.status !== 'success') {
    if (receipt.data != null) throw invalid()
    return
  }
  const [, type, idText, command, issueId] = match
  const id = Number(idText)
  const resultId = receipt.data?.id
  const requested = String(requestedAction ?? '').trim()
  if (receipt.resourceType !== type || !positive(id) || receipt.resourceId !== id || !positive(resultId)
      || (command === 'dates' && (resultId !== id || !['sale', 'purchase'].includes(type)))
      || (issueId && Number(issueId) !== resultId)
      || (isDocumentAction(requested) && requested !== matchedAction)) throw invalid()

  // 与履约写入的 authorize 一致，销售查所有行，调拨双方仓库均可查看原事项。
  if (type === 'sale') {
    await assertSaleDocumentInScope(db, scopeIds, id, { entityName: '销售履约回执' })
  } else {
    const [[head]] = await db.query(sources[type], [id])
    if (type === 'transfer') {
      if (!positive(Number(head?.from_warehouse_id)) || !positive(Number(head?.to_warehouse_id))) throw invalid()
      assertTransferInScope(scopeIds, head.from_warehouse_id, head.to_warehouse_id)
    } else {
      if (!positive(Number(head?.warehouse_id))) throw invalid()
      assertInScope(scopeIds, head.warehouse_id, '履约回执')
    }
  }
  if (command !== 'dates') {
    const [[issue]] = await db.query(
      'SELECT id FROM order_fulfillment_issues WHERE id = ? AND document_type = ? AND document_id = ?',
      [resultId, type, id],
    )
    if (Number(issue?.id) !== resultId) throw invalid()
  }
}

module.exports = { isDocumentAction, assertDocumentReceipt }
