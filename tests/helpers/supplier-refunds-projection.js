'use strict'

const assert = require('node:assert/strict')

// 两个离线退款库沿用相同的列投影。只额外解释采购单上这三条确定写法。
const flag = ', cash_basis IS NOT NULL AS has_cash_basis'
const purchaseColumns = new Set([
  '*' + flag,
  'id, order_no, supplier_id, warehouse_id, total_amount, cash_basis' + flag,
  'id, order_no, supplier_id, warehouse_id, total_amount, cash_basis, tax_included, tax_rate' + flag,
])

function refundRows(table, projection, rows) {
  const withFlag = table === 'purchase_orders' && purchaseColumns.has(projection)
  const fields = withFlag ? projection.slice(0, -flag.length) : projection
  const columns = fields === '*' ? null : fields.split(',').map(v => v.trim())
  if (columns) assert.ok(columns.every(c => /^[a-z_]+$/.test(c)), 'explicit fixture projection ' + projection)
  if (!columns && !withFlag) return rows
  return rows.map(row => {
    const result = columns ? Object.fromEntries(columns.map(c => [c, row[c]])) : { ...row }
    if (withFlag) result.has_cash_basis = Number(row.has_cash_basis ?? (row.cash_basis != null))
    return result
  })
}

module.exports = { refundRows }
