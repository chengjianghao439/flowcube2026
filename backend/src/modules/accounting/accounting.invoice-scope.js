'use strict'

const AppError = require('../../utils/AppError')
const { assertSqlIdentifier } = require('../../utils/sqlIdentifier')
const { saleDocumentScopeFilter } = require('../../utils/saleDocumentScope')

// 发票整张展示。订单必须在授权范围内，分摊票的每一行都要满足同样的条件。
// 无来源的期初票沿用账套权限，只有单号的旧票在能匹配订单时检查该订单。
function invoiceVisibility(scope, alias = 'fin_invoices') {
  if (!Array.isArray(scope)) return { sql: '1=1', params: [] }
  if (!scope.length) return { sql: '1=0', params: [] }
  assertSqlIdentifier(alias, 'invoice alias')
  const head = saleDocumentScopeFilter(scope, alias + '.source_id')
  const line = saleDocumentScopeFilter(scope, 'scope_line.source_id')
  const legacy = saleDocumentScopeFilter(scope, 'legacy_order.id')
  const sql = `(
    (${alias}.source_type IN ('expense','freight')
     OR (${alias}.source_id IS NULL AND (
       ${alias}.source_no IS NULL OR
       (${alias}.invoice_type=1 AND NOT EXISTS (
         SELECT 1 FROM purchase_orders legacy_po WHERE legacy_po.order_no=${alias}.source_no
           AND (legacy_po.warehouse_id IS NULL OR legacy_po.warehouse_id NOT IN (?))
       )) OR
       (${alias}.invoice_type=2 AND NOT EXISTS (
         SELECT 1 FROM sale_orders legacy_order WHERE legacy_order.order_no=${alias}.source_no
           AND NOT (1=1${legacy.sql})
       ))
     ))
     OR (${alias}.source_id IS NOT NULL AND (
       (${alias}.invoice_type=1 AND EXISTS (
         SELECT 1 FROM purchase_orders scope_po WHERE scope_po.id=${alias}.source_id AND scope_po.warehouse_id IN (?)
       )) OR (${alias}.invoice_type=2${head.sql})
     )))
    AND NOT EXISTS (
      SELECT 1 FROM fin_invoice_allocations scope_line WHERE scope_line.invoice_id=${alias}.id
       AND NOT (
         scope_line.source_type IN ('expense','freight')
         OR (scope_line.source_type='purchase_order' AND EXISTS (
           SELECT 1 FROM purchase_orders scope_po WHERE scope_po.id=scope_line.source_id AND scope_po.warehouse_id IN (?)
         ))
         OR (scope_line.source_type='sale_order'${line.sql})
       )
    )
  )`
  return { sql, params: [scope, ...legacy.params, scope, ...head.params, scope, ...line.params] }
}

function forbid() {
  throw new AppError('无权访问该发票关联的仓库', 403, 'WAREHOUSE_SCOPE_DENIED')
}

// 一次读取发票、明细与授权结论。写入由调用方先锁账套、再锁发票，回执也按当前范围核验。
async function readInvoice(conn, id, companyId, scope, { lock = false, receipt = false } = {}) {
  const visibility = invoiceVisibility(scope, 'fi')
  const [rows] = await conn.query(
    `SELECT fi.*, ${visibility.sql} AS scope_visible,
            a.id AS line_id, a.source_type AS line_type, a.source_id AS line_source_id,
            a.source_no AS line_no, a.allocated_amount
       FROM fin_invoices fi
       LEFT JOIN fin_invoice_allocations a ON a.invoice_id=fi.id
      WHERE fi.id=? AND fi.company_id=? ${receipt ? '' : 'AND fi.deleted_at IS NULL'}
      ORDER BY a.id${lock ? ' FOR UPDATE OF fi' : ''}`,
    [...visibility.params, Number(id), Number(companyId) || 1],
  )
  if (!rows.length) throw new AppError('发票不存在', 404)
  if (Number(rows[0].scope_visible) !== 1) forbid()
  const allocations = rows.filter(r => r.line_id != null).map(r => ({
    id: Number(r.line_id), sourceType: r.line_type,
    sourceId: r.line_source_id == null ? null : Number(r.line_source_id),
    sourceNo: r.line_no || null, allocatedAmount: Number(r.allocated_amount),
  }))
  return { row: rows[0], allocations }
}

module.exports = { invoiceVisibility, readInvoice, forbid }
