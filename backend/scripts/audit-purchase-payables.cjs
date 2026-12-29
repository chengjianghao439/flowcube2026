'use strict'

const { isDeepStrictEqual } = require('node:util')
const { decimalUnits } = require('../src/modules/accounting/voucher-sale-money')
const { storedCashCents } = require('../src/utils/cashMoney')
const purchase = require('../src/modules/purchase/purchase.cash-money')
const { scanProjections, groupBy, verify, review } = require('./audit-cash-projections.cjs')

const headers = `SELECT o.id,o.order_no,o.supplier_id,o.supplier_id source_party_id,o.warehouse_id,o.total_amount,
    o.cash_basis,o.cash_basis IS NOT NULL AS has_cash_basis,o.deleted_at,p.id payment_id,p.order_no payment_no,
    p.party_id,p.total_amount recorded_amount,p.cash_projection
  FROM purchase_orders o LEFT JOIN payment_records p ON p.type=1 AND p.order_id=o.id
  WHERE o.id>? AND (o.cash_basis IS NOT NULL OR p.cash_projection IS NOT NULL)
    AND (o.deleted_at IS NULL OR p.id IS NOT NULL)
  ORDER BY o.id LIMIT ?`

// 混单以明细为准。采购编号或采购行任一侧错挂，都要把相关原单标为待核。
// 三个分支分别按行、任务和真实采购行定位，避免每页全表扫描跨表 OR。
const receiptRows = `SELECT linked.order_id,i.purchase_order_id,i.purchase_item_id id,i.product_id,
    p.order_id actual_order_id,p.product_id actual_product_id,t.warehouse_id,t.audit_status,
    i.received_qty,i.putaway_qty
  FROM (
    SELECT i.id,i.purchase_order_id order_id FROM inbound_task_items i WHERE i.purchase_order_id IN (?)
    UNION ALL
    SELECT i.id,t.purchase_order_id FROM inbound_tasks t JOIN inbound_task_items i ON i.task_id=t.id
      WHERE t.purchase_order_id IN (?) AND i.purchase_order_id IS NULL
    UNION ALL
    SELECT i.id,p.order_id FROM purchase_order_items p JOIN inbound_task_items i ON i.purchase_item_id=p.id
      WHERE p.order_id IN (?) AND (i.purchase_order_id IS NULL OR i.purchase_order_id<>p.order_id)
  ) linked
  JOIN inbound_task_items i ON i.id=linked.id JOIN inbound_tasks t ON t.id=i.task_id
  LEFT JOIN purchase_order_items p ON p.id=i.purchase_item_id
  WHERE t.deleted_at IS NULL AND t.status<>5`

function reviewedQuantities(order, basis, receipts) {
  const quantities = new Map()
  for (const line of receipts) {
    if (Number(line.purchase_order_id) !== Number(order.id) || Number(line.actual_order_id) !== Number(order.id)
        || Number(line.actual_product_id) !== Number(line.product_id)
        || Number(line.warehouse_id) !== Number(order.warehouse_id)) review('receipt_source')
    if (Number(line.audit_status) !== 1) continue
    const id = Number(line.id), quantity = decimalUnits(line.putaway_qty, 2)
    if (quantity !== decimalUnits(line.received_qty, 2)) review('receipt_source')
    quantities.set(id, (quantities.get(id) || 0n) + quantity)
  }
  return purchase.vectorText(basis, quantities)
}

// 同价不同来源也要能查出。退货按编号、冲减额和各原行数量比对，不要求出库顺序等于开单顺序。
function returnFacts(rows) {
  return new Map(rows.map(row => [Number(row.returnId), {
    credit: storedCashCents(row.credit),
    items: row.items.map(i => Number(i.purchaseItemId) + '/' + decimalUnits(i.quantity, 2)).sort(),
  }]))
}

function verifySaved(order, expected) {
  const proof = purchase.parseProof(order.cash_projection)
  const saved = purchase.validateProjection(order.cash_basis, proof, expected.payable)
  if (proof.auditedReceived.length !== expected.auditedReceived.length ||
      !isDeepStrictEqual(saved.auditedReceived, expected.auditedReceived) ||
      !isDeepStrictEqual(returnFacts(saved.executedReturns), returnFacts(expected.executedReturns))) {
    review('payment_projection')
  }
}

async function load(conn, ids) {
  const [original] = await conn.query(
    `SELECT id,order_id,product_id,unit,quantity,unit_price,amount
       FROM purchase_order_items WHERE order_id IN (?) ORDER BY order_id,id`, [ids])
  const [receipts] = await conn.query(receiptRows, [ids, ids, ids])
  const [untracked] = await conn.query(
    `SELECT DISTINCT source_ref_id FROM inventory_containers WHERE source_ref_type='purchase_order'
      AND source_ref_id IN (?) AND status<>3 AND inbound_task_item_id IS NULL AND deleted_at IS NULL`, [ids])
  const [returned] = await conn.query(
    `SELECT id,return_no,purchase_order_id,purchase_order_no,supplier_id,warehouse_id,total_amount,cash_execution_basis
       FROM purchase_returns WHERE purchase_order_id IN (?) AND deleted_at IS NULL AND status=3
       ORDER BY purchase_order_id,id`, [ids])
  const [returnedLines] = returned.length ? await conn.query(
    `SELECT id,return_id,purchase_item_id,product_id,unit,quantity,unit_price,amount
       FROM purchase_return_items WHERE return_id IN (?) ORDER BY return_id,id`,
    [returned.map(r => r.id)]) : [[]]
  const originalsFor = groupBy(original), receiptsFor = groupBy(receipts)
  const returnsFor = groupBy(returned, 'purchase_order_id'), itemsFor = groupBy(returnedLines, 'return_id')
  const incomplete = new Set(untracked.map(i => Number(i.source_ref_id)))
  return order => {
    if (!purchase.hasOrderBasis(order)) review('missing_basis')
    const basis = verify('cash_basis', () => purchase.assertOrderBasis(order, originalsFor(order.id)))
    if (incomplete.has(Number(order.id))) review('receipt_source')
    const audited = verify('receipt_source', () => reviewedQuantities(order, basis, receiptsFor(order.id)))
    const executed = verify('return_basis', () => returnsFor(order.id).map(header => {
      if (header.purchase_order_no !== order.order_no) review('return_basis')
      return purchase.validateReturn(order.cash_basis, header, itemsFor(header.id))
    }))
    const expected = verify('cash_basis', () => purchase.payableProjection(order.cash_basis, audited, executed))
    if (order.payment_id != null) verify('payment_projection', () => verifySaved(order, expected))
    return storedCashCents(expected.payable)
  }
}

const scanPurchasePayables = conn => scanProjections(conn, { type: 1, headers, load })

module.exports = { scanPurchasePayables }
