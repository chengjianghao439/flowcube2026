'use strict'
const AppError = require('../../utils/AppError')
const { assertInScope } = require('../../utils/warehouseScope')

const invalid = () => new AppError('原退货创建结果与单据不一致，请保留原请求并人工核对', 409, 'RETURN_CREATE_RECEIPT_INVALID')
function id(value) {
  if (typeof value !== 'number' && typeof value !== 'string') throw invalid()
  if (!/^[1-9]\d*$/.test(String(value)) || !Number.isSafeInteger(Number(value))) throw invalid()
  return Number(value)
}

async function assertResult(db, receipt, type, scope, currentRead) {
  const returnId = id(receipt.resourceId)
  if (receipt.resourceType !== type || id(receipt.data?.id) !== returnId || !receipt.data.returnNo) throw invalid()
  // 同一条语句核对退单、来源单和所有来源仓。无准确来源 ID 的历史退单只核退单本仓。
  const sql = type === 'purchase_return'
    ? `SELECT r.id,r.return_no,r.warehouse_id,r.purchase_order_id AS source_id,
              p.id AS order_id,p.warehouse_id AS order_warehouse_id
         FROM purchase_returns r
         LEFT JOIN purchase_orders p ON p.id=r.purchase_order_id
        WHERE r.id=?`
    : `SELECT r.id,r.return_no,r.warehouse_id,r.sale_order_id AS source_id,
              s.id AS order_id,s.warehouse_id AS order_warehouse_id,i.warehouse_id AS item_warehouse_id
         FROM sale_returns r
         LEFT JOIN sale_orders s ON s.id=r.sale_order_id
         LEFT JOIN sale_order_items i ON i.order_id=s.id
        WHERE r.id=?`
  // 重复占键可能等到另一笔事务提交，旧 RR 快照看不到新退单。持回执时不反向等业务锁。
  const [rows] = await db.query(sql + (currentRead ? ' FOR SHARE NOWAIT' : ''), [returnId])
  if (!rows.length) throw invalid()
  for (const row of rows) {
    if (id(row.id) !== returnId || row.return_no !== receipt.data.returnNo) throw invalid()
    assertInScope(scope, id(row.warehouse_id), '退货单')
    if (row.source_id === null) continue
    if (id(row.source_id) !== id(row.order_id)) throw invalid()
    assertInScope(scope, id(row.order_warehouse_id), '退货来源单')
    if (type === 'sale_return') assertInScope(scope, id(row.item_warehouse_id ?? row.order_warehouse_id), '原销售单')
  }
}

async function assertReturnCreateReplay(conn, requestState, type, scope) {
  const [[saved]] = await conn.query('SELECT resource_type,resource_id FROM operation_requests WHERE id=? FOR SHARE', [id(requestState.id)])
  try {
    await assertResult(conn, { resourceType: saved?.resource_type, resourceId: saved?.resource_id, data: requestState.responseData }, type, scope, true)
  } catch (error) {
    if (error.code === 'ER_LOCK_NOWAIT') throw new AppError('原退货单正在处理，请稍后使用原请求重试', 409, 'REQUEST_IN_PROGRESS')
    throw error
  }
}

async function assertReturnCreateReceipt(db, receipt, scope, context = {}) {
  if (receipt?.status !== 'success') return
  const action = String(context.matchedAction ?? '')
  if (!/^(purchase|sale)Return\.create(?:[.:]|$)/.test(action)) return
  const match = /^(purchase|sale)Return\.create(?:\.[a-f0-9]{16})?$/.exec(action)
  if (!match) throw invalid()
  await assertResult(db, receipt, match[1] === 'purchase' ? 'purchase_return' : 'sale_return', scope, false)
}

module.exports = { assertReturnCreateReceipt, assertReturnCreateReplay }
