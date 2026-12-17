const AppError = require('../../utils/AppError')
const { assertSaleDocumentInScope } = require('../../utils/saleDocumentScope')

function positiveId(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null
  if (typeof value === 'string' && !/^[1-9]\d*$/.test(value)) return null
  const id = Number(value)
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

const create = /^refund\.order\.create(?:\.([a-f0-9]{16}))?$/
const execute = /^refund\.execute(?:\.([1-9]\d*))?$/

function receiptKind(action) {
  const name = String(action ?? '').trim()
  return create.test(name) ? 'create' : execute.test(name) ? 'execute' : null
}

function invalid() {
  return new AppError('原退款结果身份不完整，请核对原退款单', 409, 'REFUND_RECEIPT_INVALID')
}

/** 本人查回按实际命中资源读取，不新增模块 VIEW 授权。 */
async function assertRefundReceipt(db, receipt, scopeWarehouseIds, receiptContext = {}) {
  const action = String(receiptContext.matchedAction ?? '')
  const kind = receiptKind(action)
  if (!kind) {
    if (action.startsWith('refund.') || receipt?.status === 'success' && !action) throw invalid()
    return
  }
  if (receipt?.status !== 'success') {
    if (receipt?.data != null) throw invalid()
    return
  }
  const requested = String(receiptContext.requestedAction ?? '').trim()
  const requestedKind = receiptKind(requested)
  const id = positiveId(receipt.resourceId)
  const originalId = execute.exec(action)?.[1], requestedId = execute.exec(requested)?.[1]
  const fingerprint = create.exec(requested)?.[1]
  if (receipt.resourceType !== 'refund_order' || !id
      || positiveId(receipt.data?.id) !== id || (requestedKind && kind !== requestedKind)
      || (originalId && positiveId(originalId) !== id) || (requestedId && positiveId(requestedId) !== id)
      || (fingerprint && fingerprint !== create.exec(action)?.[1])) throw invalid()
  const [[refund]] = await db.query('SELECT id, refund_no, sale_order_id FROM refund_orders WHERE id=?', [id])
  if (positiveId(refund?.id) !== id || !positiveId(refund?.sale_order_id)) throw new AppError('原退款结果关联不存在，请核对原退款单', 409, 'REFUND_RECEIPT_INVALID')
  await assertSaleDocumentInScope(db, scopeWarehouseIds, refund.sale_order_id, { entityName: '退款单' })
  if (!refund.refund_no || refund.refund_no !== receipt.data.refundNo) throw invalid()
}

module.exports = { assertRefundReceipt, receiptKind }
