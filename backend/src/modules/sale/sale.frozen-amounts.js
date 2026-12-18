'use strict'

// A frozen source is immutable. Only the two quantity vectors change when the warehouse executes an order.
const AppError = require('../../utils/AppError')
const { assertSqlIdentifier } = require('../../utils/sqlIdentifier')
const { cashNumber } = require('../../utils/cashMoney')
const { decimalUnits } = require('../accounting/voucher-sale-money')
const { parseSnapshot, cashTarget, REVIEW } = require('./sale.ordinary-return-money')

// Join by the unique order id. Keep the ordinary source proof internal, never spread it into a response.
function frozenAmountJoin(alias = 'so') {
  const so = assertSqlIdentifier(alias, 'sale order')
  return `LEFT JOIN sale_ordinary_return_bases frozen_basis ON frozen_basis.order_id=${so}.id
    AND ${so}.cash_policy='cash-cents-v1' AND COALESCE(${so}.commercial_model,'')<>'kit-v1'`
}

// Credit and aggregate reports need only changed orders. A lower quantity can round to the
// same gross, and an earlier adjustment may have been undone. Compare source rows by id, not
// sale events. The guard is a transport optimization. JS validates the full basis on a hit.
function changedSource(so) {
  return ` AND (
    frozen_basis.gross_basis <> ${so}.total_amount
    OR COALESCE(JSON_LENGTH(frozen_basis.source_snapshot,'$.items'),0) <>
       (SELECT COUNT(*) FROM sale_order_items quantity_line WHERE quantity_line.order_id=${so}.id)
    OR EXISTS (
      SELECT 1 FROM JSON_TABLE(frozen_basis.source_snapshot,'$.items[*]' COLUMNS(
        id BIGINT UNSIGNED PATH '$.id', qty DECIMAL(14,2) PATH '$.quantity',
        product_id BIGINT UNSIGNED PATH '$.productId', warehouse_id BIGINT UNSIGNED PATH '$.warehouseId',
        price DECIMAL(18,8) PATH '$.unitPrice'
      )) original_line
      LEFT JOIN sale_order_items current_line ON current_line.id=original_line.id
      WHERE NOT (current_line.order_id <=> ${so}.id)
        OR NOT (current_line.quantity <=> original_line.qty)
        OR NOT (current_line.product_id <=> original_line.product_id)
        OR NOT (COALESCE(current_line.warehouse_id,${so}.warehouse_id) <=> original_line.warehouse_id)
        OR NOT (current_line.unit_price <=> original_line.price)
    )
  )`
}

// A scalar indexed lookup runs only for a frozen source. Decimal strings preserve high precision unit prices.
function frozenAmountColumns(alias = 'so', { adjustedOnly = false } = {}) {
  const so = assertSqlIdentifier(alias, 'sale order')
  return `CASE WHEN frozen_basis.order_id IS NOT NULL${adjustedOnly ? changedSource(so) : ''} THEN JSON_OBJECT(
    'order_id', frozen_basis.order_id, 'warehouse_id', ${so}.warehouse_id,
    'basis_origin', frozen_basis.basis_origin, 'source_snapshot', frozen_basis.source_snapshot,
    'gross_basis', CAST(frozen_basis.gross_basis AS CHAR),
    'discount_basis', CAST(frozen_basis.discount_basis AS CHAR),
    'net_basis', CAST(frozen_basis.net_basis AS CHAR),
    'lines', (SELECT JSON_ARRAYAGG(JSON_OBJECT(
        'id', frozen_line.id, 'product_id', frozen_line.product_id, 'warehouse_id', frozen_line.warehouse_id,
        'unit_price', CAST(frozen_line.unit_price AS CHAR), 'quantity', CAST(frozen_line.quantity AS CHAR),
        'shipped_qty', CAST(frozen_line.shipped_qty AS CHAR)))
      FROM sale_order_items frozen_line WHERE frozen_line.order_id=${so}.id)
  ) END AS _frozenAmount`
}

function review() {
  throw new AppError('销售单明细与原成交依据不一致，请核对原单和已发数量', 409, REVIEW)
}

function projectedAmounts(basis, lines, warehouseId) {
  if (!basis || basis.snapshot.version === 1) return null
  if (!Array.isArray(lines) || !lines.length) review()
  const original = new Map(basis.snapshot.items.map(line => [line.id, line]))
  let adjusted = original.size !== lines.length
  const ordered = new Map()
  const shipped = new Map()
  for (const item of lines) {
    const id = Number(item.id)
    const source = original.get(id)
    if (!source || ordered.has(id) || Number(item.product_id) !== source.productId ||
        Number(item.warehouse_id ?? warehouseId) !== source.warehouseId ||
        decimalUnits(item.unit_price, 8) !== decimalUnits(source.unitPrice, 8)) review()
    const qty = decimalUnits(item.quantity, 2)
    const done = decimalUnits(item.shipped_qty ?? 0, 2)
    const originalQty = decimalUnits(source.quantity, 2)
    if (done > qty || qty > originalQty) review()
    if (qty !== originalQty) adjusted = true
    ordered.set(id, qty)
    shipped.set(id, done)
  }
  // cashTarget contributes zero for an original line removed before shipment. Round each whole-order
  // endpoint once, then subtract. AR balance, payments and returned amounts do not measure unshipped goods.
  const targetCents = cashTarget(basis, ordered)
  const earnedCents = cashTarget(basis, shipped)
  return { targetCents, earnedCents, openCents: targetCents - earnedCents, adjusted }
}

function readFrozenAmounts(row) {
  if (row?._frozenAmount == null) return null
  let projection
  try { projection = typeof row._frozenAmount === 'string' ? JSON.parse(row._frozenAmount) : row._frozenAmount }
  catch { review() }
  if (!projection || Number(projection.order_id) !== Number(row.order_id ?? row.id ?? projection.order_id)) review()
  try {
    const basis = parseSnapshot(projection)
    return projectedAmounts(basis, projection.lines, projection.warehouse_id)
  } catch (error) {
    // Customer credit spans warehouses. Never relay raw legacy values from an unrelated order.
    if (error.code === 'CASH_LEGACY_PRECISION_REVIEW_REQUIRED') {
      throw new AppError(error.message, error.statusCode, error.code)
    }
    throw error
  }
}

function viewFrozenAmounts(row, { adjustedOnly = false } = {}) {
  try {
    const amounts = readFrozenAmounts(row)
    if (!amounts || (adjustedOnly && !amounts.adjusted)) return {}
    return {
      frozenNetAmount: cashNumber(amounts.targetCents),
      shippedNetAmount: cashNumber(amounts.earnedCents),
      unshippedNetAmount: cashNumber(amounts.openCents),
    }
  } catch (error) {
    // Existing historical documents stay readable. Do not publish an unverified projection.
    if (error.statusCode === 409 || error.code === REVIEW) return {}
    throw error
  }
}

module.exports = { frozenAmountJoin, frozenAmountColumns, readFrozenAmounts, viewFrozenAmounts, projectedAmounts }
