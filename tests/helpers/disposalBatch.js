'use strict'

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { pool } = require('../../backend/src/config/db')
const disposal = require('../../backend/src/modules/disposal/disposal.service')
const { seed, observe } = require('./outboundObservation')

const tracked = {
  cost: /^SELECT .* AS pure_unit_cost\b/,
  logs: /^INSERT INTO inventory_logs\b/,
  scans: /^INSERT INTO inventory_disposal_scans\b/,
  scrap: /^INSERT INTO disposal_scrapped\b/,
  boxes: /^UPDATE inventory_containers SET remaining_qty/,
  sync: /^UPDATE inventory_stock SET quantity=/,
  reservations: /^SELECT [^]*? FROM stock_reservations\b/,
}

async function example({ warehouseId, prefix, operator, approver }, fail) {
  const { ids, boxes } = await seed(warehouseId, prefix + 'D' + fail)
  const [a, b] = ids, [x, y, z] = boxes
  const scope = [warehouseId]
  await pool.query('UPDATE product_items SET sale_price=2.3456 WHERE id IN (?)', [ids])
  const { id } = await disposal.create({
    warehouseId, operator, scopeWarehouseIds: scope,
    items: [{ productId: a, quantity: 1.87, disposeType: 3 }, { productId: b, quantity: 0.2, disposeType: 3 }],
  })
  await disposal.submit(id, scope)
  await disposal.approve(id, approver, scope)
  const original = await disposal.findById(id, scope)
  const [one, two] = original.items.map(item => item.id)
  // 模拟同商品历史分行，参考价值相同。现行新建仍不接受重复商品。
  await pool.query('UPDATE inventory_disposal_items SET quantity=0.75 WHERE id=?', [one])
  const [{ insertId: three }] = await pool.query(
    'INSERT INTO inventory_disposal_items(disposal_id,product_id,product_code,product_name,unit,quantity,unit_value,dispose_type) ' +
    'SELECT disposal_id,product_id,product_code,product_name,unit,1.12,unit_value,dispose_type FROM inventory_disposal_items WHERE id=?', [one])
  await pool.query('UPDATE product_items SET cost_price=1.2321,avg_cost=IF(id=?,0,1.3344) WHERE id IN (?)', [a, ids])
  const scans = [[three, y, 0.72], [one, x, 0.25], [two, z, 0.2], [one, y, 0.15], [three, x, 0.4], [one, x, 0.35]]
    .map(([itemId, containerId, qty]) => ({ itemId, containerId, qty }))
  const key = randomUUID()
  const execute = list => disposal.dispose(id, operator, scope, key, { pdaWarehouseId: warehouseId, scans: list })
  const run = () => execute(scans)
  const rows = async (sql, params = [id]) => (await pool.query(sql, params))[0].map(row => Object.values(row).map(Number))
  const read = async () => ({
    order: await disposal.findById(id, scope),
    boxes: await rows('SELECT id,remaining_qty FROM inventory_containers WHERE id IN (?) ORDER BY id', [boxes]),
    stock: await rows('SELECT product_id,quantity,reserved FROM inventory_stock WHERE warehouse_id=? AND product_id IN (?) ORDER BY product_id', [warehouseId, ids]),
    logs: await rows("SELECT product_id,container_id,quantity,unit_price,before_qty,after_qty FROM inventory_logs WHERE ref_type='disposal' AND ref_id=? ORDER BY id"),
    scans: await rows('SELECT disposal_item_id,container_id,qty,remaining_after FROM inventory_disposal_scans WHERE disposal_id=? ORDER BY id'),
    scrap: await rows('SELECT product_id,quantity,unit_cost_snapshot,unit_value FROM disposal_scrapped WHERE disposal_id=? ORDER BY id'),
    jobs: await rows("SELECT id,ref_id,status FROM print_jobs WHERE ref_type='inventory_container' AND ref_id IN (?) ORDER BY id", [boxes]),
    receipt: await rows("SELECT id,status FROM operation_requests WHERE resource_type='inventory_disposal' AND resource_id=?", [id]),
  })
  if (fail !== 'normal') {
    const before = await read()
    await assert.rejects(observe(tracked, run, fail), {
      statusCode: 409, code: 'INVENTORY_MOVEMENT_MISMATCH', data: { disposalNotExecuted: true },
    })
    assert.deepEqual(await read(), before)
  }
  const { result, calls } = await observe(tracked, run)
  const after = await read()
  assert.deepEqual(await execute([...scans].reverse()), result)
  assert.deepEqual(await read(), after)
  assert.equal(after.order.status, 4)
  assert.equal(result.disposedValue, original.totalValue)
  assert.deepEqual(after.boxes, [[x, 4.05], [y, 4.08], [z, 2.3]])
  assert.deepEqual(after.stock, [[a, 8.13, 0], [b, 2.3, 0]])
  assert.deepEqual(after.scans, [
    [one, x, 0.6, 4.45], [one, y, 0.15, 4.8], [two, z, 0.2, 2.3], [three, x, 0.4, 4.05], [three, y, 0.72, 4.08],
  ])
  assert.deepEqual(after.logs, [
    [a, x, 0.75, 1.2321, 10, 9.25], [b, z, 0.2, 1.3344, 2.5, 2.3], [a, x, 1.12, 1.2321, 9.25, 8.13],
  ])
  assert.deepEqual(after.scrap, [[a, 0.75, 1.2321, 2.3456], [b, 0.2, 1.3344, 2.3456], [a, 1.12, 1.2321, 2.3456]])
  assert.deepEqual(after.jobs.map(job => job[1]).sort((a, b) => a - b), [x, y, z])
  assert.deepEqual(after.jobs.map(job => job[2]), [4, 4, 4])
  assert.deepEqual([...result.printJobIds].sort((a, b) => a - b), after.jobs.map(job => job[0]))
  assert.equal(after.receipt.length, 1)
  assert.deepEqual(calls, { cost: 1, logs: 1, scans: 1, scrap: 1, boxes: 1, sync: 1, reservations: 1 })
}

module.exports = async function disposalBatch(t, options) {
  for (const fault of ['normal', 'cost', 'logs', 'scans', 'scrap']) await t.test(fault, () => example(options, fault))
}
