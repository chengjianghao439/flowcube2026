'use strict'

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { pool } = require('../../backend/src/config/db')
const { seed, observe } = require('./outboundObservation')
const outbound = require('../../backend/src/modules/stock-outbound/stock-outbound.service')

const tracked = {
  items: /^UPDATE stock_outbound_order_items\b/,
  logs: /^INSERT INTO inventory_logs\b/,
  scans: /^INSERT INTO stock_outbound_order_scans\b/,
  boxes: /^UPDATE inventory_containers SET remaining_qty/,
  sync: /^UPDATE inventory_stock SET quantity=/,
  ledger: /^SELECT [^]*? FROM stock_reservations\b/,
}

async function example({ warehouseId, prefix, operator }, fail) {
  const { ids, boxes } = await seed(warehouseId, prefix + fail)
  const [a, b] = ids, [x, y, z] = boxes
  const scope = [warehouseId]
  const order = await outbound.create({
    warehouseId, scopeWarehouseIds: scope, operator, requestKey: randomUUID(),
    items: [
      { productId: a, quantity: 0.75, unitPrice: 1.2001 },
      { productId: b, quantity: 0.2, unitPrice: 2.3456 },
      { productId: a, quantity: 1.12, unitPrice: 2.2222 },
    ],
  })
  const [one, two, three] = order.items.map(item => item.id)
  const scans = [[three, y, 0.72], [one, x, 0.25], [two, z, 0.2], [one, y, 0.15], [three, x, 0.4], [one, x, 0.35]]
    .map(([itemId, containerId, qty]) => ({ itemId, containerId, qty }))
  const input = { scans, requestKey: randomUUID(), operator, pdaWarehouseId: warehouseId, scopeWarehouseIds: scope }
  const run = () => outbound.executeByPda(order.id, input)
  const read = async () => ({
    order: await outbound.findById(order.id, scope),
    boxes: (await pool.query('SELECT id,remaining_qty FROM inventory_containers WHERE id IN (?) ORDER BY id', [boxes]))[0],
    stock: (await pool.query('SELECT product_id,quantity,reserved FROM inventory_stock WHERE warehouse_id=? AND product_id IN (?) ORDER BY product_id', [warehouseId, ids]))[0],
    logs: (await pool.query(`SELECT product_id,container_id,quantity,unit_price,before_qty,after_qty
      FROM inventory_logs WHERE ref_type='stock_outbound' AND ref_id=? ORDER BY id`, [order.id]))[0],
  })
  if (fail !== 'normal') {
    const before = await read()
    await assert.rejects(observe(tracked, run, fail), { statusCode: 409, code: 'INVENTORY_MOVEMENT_MISMATCH' })
    assert.deepEqual(await read(), before)
  }
  const { result, calls } = await observe(tracked, run)
  const after = await read()
  assert.deepEqual(await outbound.executeByPda(order.id, { ...input, scans: [...scans].reverse() }), result)
  assert.deepEqual(await read(), after)
  assert.equal(after.order.status, 3)
  assert.deepEqual(after.order.items.map(row => row.executedQty), [0.75, 0.2, 1.12])
  assert.deepEqual(after.boxes.map(row => Number(row.remaining_qty)), [4.05, 4.08, 2.3])
  assert.deepEqual(after.stock.map(row => [Number(row.quantity), Number(row.reserved)]), [[8.13, 0], [2.3, 0]])
  assert.deepEqual(after.order.scans.map(s => [s.itemId, s.containerId, s.deductedQty, s.remainingAfter]), [
    [one, x, 0.6, 4.45], [one, y, 0.15, 4.8], [two, z, 0.2, 2.3], [three, x, 0.4, 4.05], [three, y, 0.72, 4.08],
  ])
  assert.deepEqual(after.logs.map(row => [row.product_id, row.container_id, row.quantity, row.unit_price, row.before_qty, row.after_qty].map(Number)), [
    [a, x, 0.75, 1.2001, 10, 9.25], [b, z, 0.2, 2.3456, 2.5, 2.3], [a, x, 1.12, 2.2222, 9.25, 8.13],
  ])
  assert.deepEqual(calls, { items: 1, logs: 1, scans: 1, boxes: 1, sync: 1, ledger: 1 })
}

module.exports = async function outboundMultiLine(t, options) {
  for (const fault of ['normal', 'items', 'logs', 'scans']) await t.test(fault, () => example(options, fault))
}
