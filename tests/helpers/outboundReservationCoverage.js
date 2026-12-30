'use strict'

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { pool } = require('../../backend/src/config/db')
const engine = require('../../backend/src/engine/containerEngine')
const sale = require('../../backend/src/modules/sale/sale.service')
const outbound = require('../../backend/src/modules/stock-outbound/stock-outbound.service')
const disposal = require('../../backend/src/modules/disposal/disposal.service')

async function stockedBox(warehouseId, operator, code) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [{ insertId: productId }] = await conn.query(
      "INSERT INTO product_items(code,name,unit,allow_decimal_qty,cost_price) VALUES(?,'扫码预占复验','件',1,1.25)", [code],
    )
    await engine.lockStockDimension(conn, productId, warehouseId)
    const { containerId } = await engine.createContainer(conn, {
      productId, warehouseId, initialQty: 0.3, unit: '件', sourceType: engine.SOURCE_TYPE.MANUAL,
      sourceRefId: operator.userId, containerStatus: engine.CONTAINER_STATUS.PENDING_PUTAWAY,
    })
    await engine.promotePendingContainerToActive(conn, containerId, productId, warehouseId)
    await engine.syncStockFromContainers(conn, productId, warehouseId)
    await conn.commit()
    return { productId, containerId }
  } catch (error) { await conn.rollback(); throw error } finally { conn.release() }
}

async function check({ customerId, warehouseId, operator, approver, prefix, scrap }) {
  const { productId, containerId } = await stockedBox(warehouseId, operator, prefix + (scrap ? 'DS' : 'OB'))
  const scope = [warehouseId]
  const input = { warehouseId, operator, scopeWarehouseIds: scope, requestKey: randomUUID(),
    items: [{ productId, quantity: 0.2, ...(scrap ? { disposeType: 3 } : {}) }] }
  const doc = scrap ? await disposal.create(input) : await outbound.create(input)
  if (scrap) {
    await disposal.submit(doc.id, scope)
    await disposal.approve(doc.id, approver, scope)
  }
  const read = () => (scrap ? disposal : outbound).findById(doc.id, scope)
  const original = await read()
  const requestKey = randomUUID()
  const execution = { pdaWarehouseId: warehouseId, scans: [{ itemId: original.items[0].id, containerId, qty: 0.2 }] }
  const execute = () => scrap
    ? disposal.dispose(doc.id, operator, scope, requestKey, execution)
    : outbound.executeByPda(doc.id, { ...execution, operator, scopeWarehouseIds: scope, requestKey })

  const order = await sale.create({ warehouseId, customerId, operator, requestKey: randomUUID(),
    items: [{ productId, quantity: 0.2, unitPrice: 2 }] })
  await sale.reserveStock(order.id, operator, [], { scopeWarehouseIds: scope, requestKey: randomUUID() })
  const setReserved = qty => pool.query(
    'UPDATE inventory_stock SET reserved=? WHERE product_id=? AND warehouse_id=?', [qty, productId, warehouseId],
  )
  const facts = async () => ({
    box: (await pool.query('SELECT remaining_qty,status FROM inventory_containers WHERE id=?', [containerId]))[0],
    stock: await engine.getStockProjection(pool, { productId, warehouseId }),
    reserved: (await pool.query('SELECT qty,status FROM stock_reservations WHERE product_id=? ORDER BY id', [productId]))[0],
    logs: (await pool.query('SELECT type,quantity,before_qty,after_qty FROM inventory_logs WHERE product_id=? ORDER BY id', [productId]))[0],
    ledger: (await pool.query('SELECT quantity,unit_value FROM disposal_scrapped WHERE product_id=?', [productId]))[0],
    scans: (await pool.query(scrap
      ? 'SELECT container_id,qty,remaining_after FROM inventory_disposal_scans WHERE disposal_id=? ORDER BY id'
      : 'SELECT container_id,deducted_qty AS qty,remaining_after FROM stock_outbound_order_scans WHERE order_id=? ORDER BY id',
    [doc.id]))[0],
    doc: await read(),
  })
  try {
    await assert.rejects(execute(), /可用库存不足/)
    // 人为制造预占缓存偏小。仍有真实销售明细 0.20，不能把可用 0.10 误当成 0.30。
    await setReserved(0)
    const before = await facts()
    assert.equal(before.stock.quantity, 0.3)
    assert.equal(before.stock.reserved, 0)
    assert.deepEqual(before.reserved.map(r => [Number(r.qty), Number(r.status)]), [[0.2, 1]])
    await assert.rejects(execute(), { code: 'STOCK_RESERVATION_MISMATCH', statusCode: 409 })
    assert.deepEqual(await facts(), before)
  } finally {
    await setReserved(0.2)
    await sale.cancel(order.id, operator, scope, randomUUID())
  }
  const done = await execute()
  assert.equal(done.id, doc.id)
  const after = await facts()
  assert.equal(after.stock.quantity, 0.1)
  assert.equal(after.stock.reserved, 0)
  assert.equal(after.ledger.length, scrap ? 1 : 0)
  assert.deepEqual(after.scans.map(s => [Number(s.container_id), Number(s.qty), Number(s.remaining_after)]), [[containerId, 0.2, 0.1]])
  assert.deepEqual(after.logs.filter(r => Number(r.type) === 2)
    .map(r => [Number(r.quantity), Number(r.before_qty), Number(r.after_qty)]), [[0.2, 0.3, 0.1]])
  assert.deepEqual(await execute(), done)
  assert.deepEqual(await facts(), after)
}

module.exports = async function outboundReservationCoverage(t, options) {
  for (const scrap of [false, true]) {
    await t.test((scrap ? '报废' : '其他出库') + '拒绝少计预占，释放后允许原键执行一次', () => check({ ...options, scrap }))
  }
}
