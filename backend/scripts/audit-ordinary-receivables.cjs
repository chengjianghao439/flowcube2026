'use strict'

const { decimalUnits } = require('../src/modules/accounting/voucher-sale-money')
const { parseSnapshot, cashTarget, validateActualReceipts } = require('../src/modules/sale/sale.ordinary-return-money')
const { scanProjections, groupBy, verify, review } = require('./audit-cash-projections.cjs')

// 历史订单仍由原数量估算提示。新单有发货或账款却没有原分预算时，只提示核对来源。
const headers = `SELECT o.id,o.order_no,o.customer_id source_party_id,o.deleted_at,
    p.id payment_id,p.order_no payment_no,p.party_id,p.total_amount recorded_amount,
    b.order_id,b.source_snapshot,b.gross_basis,b.discount_basis,b.net_basis,b.basis_origin
  FROM sale_orders o
  LEFT JOIN sale_ordinary_return_bases b ON b.order_id=o.id
  LEFT JOIN payment_records p ON p.type=2 AND p.order_id=o.id
  WHERE o.id>? AND (o.commercial_model IS NULL OR o.commercial_model<>'kit-v1') AND
    (b.order_id IS NOT NULL OR (o.cash_policy='cash-cents-v1' AND (p.id IS NOT NULL
      OR EXISTS (SELECT 1 FROM sale_order_items i WHERE i.order_id=o.id AND i.shipped_qty<>0)
      OR EXISTS (SELECT 1 FROM warehouse_tasks t WHERE t.sale_order_id=o.id AND t.task_type='sale_out'
        AND t.status=7 AND t.deleted_at IS NULL))))
  ORDER BY o.id LIMIT ?`

// 普通单出库按商品与任务仓回写明细。只在原行唯一、实发合计与任务相符时重算金额。
function verifiedShipments(basis, items, tasks) {
  const source = new Map(basis.snapshot.items.map(item => [item.id, item]))
  const shipped = new Map(basis.snapshot.items.map(item => [item.id, 0n]))
  const key = row => [row.warehouse_id, row.product_id].join('/')
  const actual = new Map(tasks.map(t => [key(t), decimalUnits(t.shipped_qty, 2)]))
  const seen = new Set()
  for (const line of items) {
    const original = source.get(Number(line.id))
    const quantity = decimalUnits(line.shipped_qty, 2)
    const identity = key(line)
    if (!original || seen.has(identity) || original.productId !== Number(line.product_id)
        || original.warehouseId !== Number(line.warehouse_id)
        || decimalUnits(original.unitPrice, 8) !== decimalUnits(line.unit_price, 8)
        || quantity > decimalUnits(original.quantity, 2) || quantity !== (actual.get(identity) ?? 0n)) {
      review('shipment_source')
    }
    seen.add(identity)
    shipped.set(original.id, quantity)
    actual.delete(identity)
  }
  if (actual.size || !items.length) review('shipment_source')
  return shipped
}

async function load(conn, ids) {
  const [lines] = await conn.query(
    `SELECT order_id,id,product_id,warehouse_id,unit_price,shipped_qty FROM sale_order_items
      WHERE order_id IN (?) ORDER BY order_id,id`, [ids])
  const [shipped] = await conn.query(
    `SELECT w.sale_order_id order_id,w.warehouse_id,i.product_id,SUM(i.picked_qty) shipped_qty
       FROM warehouse_tasks w LEFT JOIN warehouse_task_items i ON i.task_id=w.id
      WHERE w.sale_order_id IN (?) AND w.task_type='sale_out' AND w.status=7 AND w.deleted_at IS NULL
      GROUP BY w.sale_order_id,w.warehouse_id,i.product_id`, [ids])
  const [untracked] = await conn.query(
    `SELECT DISTINCT s.sale_order_id FROM sale_returns s LEFT JOIN sale_return_items i ON i.return_id=s.id
       LEFT JOIN sale_ordinary_return_receipts r ON r.return_item_id=i.id AND r.order_id=s.sale_order_id
      WHERE s.sale_order_id IN (?) AND s.status=3 AND s.deleted_at IS NULL AND r.id IS NULL`, [ids])
  const [receipts] = await conn.query(
    `SELECT f.id,f.order_id,f.return_item_id,f.return_task_item_id,f.qualified_qty,f.gross_amount,
       f.financial_amount,f.cash_execution_basis,i.task_id,i.return_item_id actual_item_id,
       i.checked_qty,i.rejected_qty,i.putaway_qty,r.sale_item_id,r.product_id,r.unit_price,
       s.sale_order_id,s.ordinary_net_basis_order_id,s.status,s.cash_policy,s.customer_id,s.sale_order_no
       FROM sale_ordinary_return_receipts f
       LEFT JOIN return_task_items i ON i.id=f.return_task_item_id
       LEFT JOIN sale_return_items r ON r.id=i.return_item_id
       LEFT JOIN return_tasks t ON t.id=i.task_id AND t.return_type='sale' AND t.deleted_at IS NULL AND t.status=5
       LEFT JOIN sale_returns s ON s.id=r.return_id AND s.id=t.return_id AND s.deleted_at IS NULL
      WHERE f.order_id IN (?) ORDER BY f.order_id,f.id`, [ids])

  const itemsFor = groupBy(lines), tasksFor = groupBy(shipped), proofsFor = groupBy(receipts)
  const incomplete = new Set(untracked.map(r => Number(r.sale_order_id)))
  return order => {
    if (order.order_id == null) review('missing_basis')
    const basis = verify('cash_basis', () => parseSnapshot(order))
    if (basis.snapshot.version !== 2) review('legacy_basis')
    basis.shipped = verify('shipment_source', () => verifiedShipments(basis, itemsFor(order.id), tasksFor(order.id)))
    const earned = verify('cash_basis', () => cashTarget(basis, basis.shipped))
    const proofs = proofsFor(order.id)
    if (incomplete.has(Number(order.id)) || proofs.some(p => Number(p.actual_item_id) !== Number(p.return_item_id)
        || Number(p.customer_id) !== Number(order.source_party_id)
        || (p.sale_order_no != null && p.sale_order_no !== order.order_no))) review('return_basis')
    const byItem = new Map(proofs.map(p => [Number(p.return_task_item_id), p]))
    const { financial } = verify('return_basis', () => validateActualReceipts(basis, proofs, byItem))
    if (financial > earned) review('return_basis')
    return earned - financial
  }
}

const scanOrdinaryReceivables = conn => scanProjections(conn, { type: 2, headers, load })

module.exports = { scanOrdinaryReceivables }
