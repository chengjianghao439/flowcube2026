'use strict'

const AppError = require('../../utils/AppError')
const { assertQtyPrecisionWith } = require('../../utils/qtyPrecision')
const { round8 } = require('../../utils/unitConversion')
const { purchaseEntryQuote } = require('./purchase.price-history')

// 旧资料缺单位时不猜测；单位名称和服务端换算一样精确匹配。
function unitChanged(unit, current) {
  return !!(unit?.trim() && current?.trim() && unit !== current)
}

function changedError(name, fromPlan = false) {
  const subject = name ? `商品「${name}」` : '商品'
  if (fromPlan) {
    return new AppError(`${subject}的基本单位已变化，本次未转单。请核对后重新生成计划或取消勾选该行`, 409, 'PROCUREMENT_BASE_UNIT_CHANGED')
  }
  return new AppError(`${subject}的基本单位已变化，请重新选择商品，核对数量和单价后再办理`, 409, 'PURCHASE_BASE_UNIT_CHANGED')
}

// 只保留锁内可逐笔匹配的原行。这里的检索键不是权限凭据，也不采信客户端传来的换算率。
function rowKey(productId, code, name, unit, entry, qty, article, spec, color, remark) {
  return JSON.stringify([Number(productId), code, name, unit, entry || unit, Number(qty),
    article || null, spec || null, color || null, remark || null])
}

function unchangedDraftRows(items, previous, products, fromPlan) {
  const retained = new Map()
  const candidates = new Map()
  for (const row of previous) {
    if (!unitChanged(row.unit, products.get(Number(row.product_id))?.unit)) continue
    const key = rowKey(row.product_id, row.product_code, row.product_name, row.unit, row.entry_unit,
      row.entry_qty ?? row.quantity, row.article_number, row.spec, row.color, row.remark)
    if (!candidates.has(key)) candidates.set(key, [])
    candidates.get(key).push(row)
  }
  items.forEach((item, index) => {
    const product = products.get(Number(item.productId))
    if (!unitChanged(item.unit, product.unit)) return
    const key = rowKey(item.productId, item.productCode, item.productName, item.unit, item.entryUnit,
      item.quantity, item.articleNumber, item.spec, item.color, item.remark)
    const rows = candidates.get(key) || []
    const pos = rows.findIndex(row => {
      const rate = Number(row.conversion_rate ?? 1)
      if (!(rate > 0) || Math.abs(item.quantity * rate - Number(row.quantity)) >= 1e-9) return false
      const base = Number(row.unit_price)
      if (rate === 1) return item.unitPrice === base
      // 高换算率时多个录入价可能对应同一基本价，需再核对原行可回显的四位值。
      return round8(item.unitPrice / rate) === base && item.unitPrice === purchaseEntryQuote(row.unit_price, rate)
    })
    if (pos < 0) throw changedError(product.name, fromPlan)
    const [row] = rows.splice(pos, 1)
    const policy = { name: product.name, allowDecimal: product.allow_decimal_qty == null || Number(product.allow_decimal_qty) === 1 }
    assertQtyPrecisionWith(policy, item.quantity, `第 ${index + 1} 行录入数量`)
    assertQtyPrecisionWith(policy, row.quantity, `第 ${index + 1} 行数量`)
    // 保留原行，包括已经不在商品主档的辅助换算、报价和金额。
    retained.set(index, {
      ...item, quantity: row.quantity, entryQty: row.entry_qty, entryUnit: row.entry_unit,
      conversionRate: row.conversion_rate, unitPrice: row.unit_price, amount: row.amount,
    })
  })
  return retained
}

// 提交和审批通过先锁单验仓，再在同一事务当前读商品。驳回、撤回和取消不调用。
async function lockOrderUnits(conn, id) {
  const [rows] = await conn.query(
    `SELECT i.product_name, i.unit_price, i.unit, p.unit AS current_unit
       FROM purchase_order_items i LEFT JOIN product_items p ON p.id=i.product_id AND p.deleted_at IS NULL
      WHERE i.order_id = ? ORDER BY i.product_id, i.id FOR SHARE`, [id],
  )
  for (const row of rows) {
    if (unitChanged(row.unit, row.current_unit)) throw changedError(row.product_name)
  }
  return rows
}

module.exports = { unchangedDraftRows, lockOrderUnits }
