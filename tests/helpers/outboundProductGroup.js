'use strict'

const assert = require('node:assert/strict')
const { pool } = require('../../backend/src/config/db')
const engine = require('../../backend/src/engine/containerEngine')
const { deductOrderLines } = require('../../backend/src/modules/warehouse-tasks/outbound-deduction')

async function prepare(conn, warehouseId, otherWarehouseId, prefix) {
  const items = [], scans = []
  for (const [index, qty] of [3, 2, 1].entries()) {
    const [{ insertId: productId }] = await conn.query(
      "INSERT INTO product_items(code,name,unit,allow_decimal_qty) VALUES(?,'扣箱顺序','件',1)", [prefix + 'ORD' + index])
    for (const wh of [warehouseId, otherWarehouseId]) {
      const held = await engine.lockStockDimension(conn, productId, wh)
      const [{ insertId: containerId }] = await conn.query(
        "INSERT INTO inventory_containers(barcode,product_id,warehouse_id,unit,initial_qty,remaining_qty,status) VALUES(?,?,?,'件',?,?,1)",
        [prefix + 'OB' + index + '-' + wh, productId, wh, qty, qty])
      await engine.syncStockFromContainers(conn, productId, wh, held)
      if (wh !== warehouseId) continue
      items.unshift({ id: index + 1, product_id: productId, product_name: '扣箱顺序', required_qty: index === 2 ? 1 : 0.5 })
      scans.unshift({ itemId: index + 1, containerId, qty: items[0].required_qty })
    }
  }
  return { warehouseId, items, scans }
}

async function concurrent(warehouseId, prefix, overdraw) {
  const { seed } = require('./outboundObservation')
  const { ids: [a, b], boxes: [x, , z] } = await seed(warehouseId, prefix)
  const command = {
    warehouseId,
    items: [{ id: 1, product_id: a, required_qty: 0.5 }, { id: 2, product_id: b, required_qty: 1.25 }],
    scans: [{ itemId: 1, containerId: x, qty: 0.5 }, { itemId: 2, containerId: z, qty: 1.25 }],
  }
  const next = structuredClone(command)
  next.items.reverse()
  next.scans.reverse()
  if (overdraw) next.items[0].required_qty = next.scans[0].qty = 1.26
  const one = await pool.getConnection()
  const two = await pool.getConnection()
  const read = async conn => (await conn.query(
    'SELECT quantity FROM inventory_stock WHERE product_id IN (?) AND warehouse_id=? ORDER BY product_id', [[a, b], warehouseId],
  ))[0].map(r => Number(r.quantity))
  let pending
  try {
    await one.beginTransaction()
    await two.beginTransaction()
    assert.deepEqual(await read(two), [10, 2.5])
    await deductOrderLines(one, command)
    assert.deepEqual(await read(two), [10, 2.5])
    // 第二个事务提前建好旧快照，等到它按相反明细顺序申请相同的维度锁后才提交第一个。
    const started = Promise.withResolvers()
    const probe = new Proxy(two, { get(target, key) {
      if (key !== 'query') return typeof target[key] === 'function' ? target[key].bind(target) : target[key]
      return (sql, ...args) => {
        const task = target.query(sql, ...args)
        if (/^\s*INSERT INTO inventory_stock/.test(sql)) started.resolve()
        return task
      }
    } })
    pending = deductOrderLines(probe, next).then(value => ({ value }), error => ({ error }))
    assert.equal(await Promise.race([started.promise, pending]), undefined)
    await one.commit()
    const { value, error } = await pending
    if (overdraw) {
      assert.equal(error?.statusCode, 400)
      assert.match(error.message, /可用库存不足/)
      await two.rollback()
    } else {
      assert.ifError(error)
      assert.deepEqual([1, 2].map(id => value.byItem.get(id).before), [9.5, 1.25])
      await two.commit()
    }
    assert.deepEqual(await read(one), overdraw ? [9.5, 1.25] : [9, 0])
    const [rows] = await one.query('SELECT remaining_qty,status FROM inventory_containers WHERE id IN (?) ORDER BY id', [[x, z]])
    assert.deepEqual(rows.map(row => [Number(row.remaining_qty), row.status]), overdraw ? [[4.55, 1], [1.25, 1]] : [[4.05, 1], [0, 2]])
  } finally {
    await one.rollback()
    await pending
    await two.rollback()
    one.release()
    two.release()
  }
}

const mark = async (conn, id) => conn.query('UPDATE inventory_containers SET locked_by_task_id=9 WHERE id=?', [id])

module.exports = async function outboundProductGroup(t, { warehouseId, otherWarehouseId, prefix }) {
  await t.test('相反行序并发扣箱，后到事务沿用锁内最新余量', () => concurrent(warehouseId, prefix + 'A', false))
  await t.test('相反行序并发扣箱，后到事务超用 0.01 则整单失败', () => concurrent(warehouseId, prefix + 'B', true))
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const command = await prepare(conn, warehouseId, otherWarehouseId, prefix)
    const products = command.items.map(item => item.product_id).reverse()
    const [a, b, c] = products
    const lastBox = command.scans[0].containerId
    const read = async wh => {
      const [rows] = await conn.query(
        'SELECT product_id,quantity,reserved FROM inventory_stock WHERE product_id IN (?) AND warehouse_id=? ORDER BY product_id', [products, wh])
      return rows.map(row => [row.product_id, Number(row.quantity), Number(row.reserved)])
    }
    const other = await read(otherWarehouseId)
    const reserve = async (pid, qty, saleId) => {
      await conn.query("INSERT INTO stock_reservations(product_id,warehouse_id,qty,ref_type,ref_id,ref_no) VALUES(?,?,?,'sale_order',?,'核对')",
        [pid, warehouseId, qty, saleId])
      await conn.query('UPDATE inventory_stock SET reserved=? WHERE product_id=? AND warehouse_id=?', [qty, pid, warehouseId])
    }
    const bind = (pid, qty, saleId) => conn.query(
      'INSERT INTO sale_order_expected_bindings(product_id,warehouse_id,qty,sale_order_id,sale_order_item_id,purchase_order_id,purchase_item_id) VALUES(?,?,?,?,1,1,1)',
      [pid, warehouseId, qty, saleId])
    for (const mode of ['lastBox', 'lastReserved', 'overdraw', 'crossProduct', 'fractional', 'wrongProduct', 'offset', 'foreign', 'shortBox', 'shortStock', 'extra', 'ok']) {
      await t.test(mode, async () => {
        await conn.query('SAVEPOINT before_group')
        let writes = 0, syncs = 0, activeReads = 0, reservationReads = 0
        const probe = new Proxy(conn, { get(target, key) {
          if (key !== 'query') return typeof target[key] === 'function' ? target[key].bind(target) : target[key]
          return async (sql, ...params) => {
            const text = sql.replace(/\s+/g, ' ').trim()
            const boxes = /^UPDATE inventory_containers SET remaining_qty/.test(text)
            const stock = /^UPDATE inventory_stock SET quantity/.test(text)
            if (boxes) writes++
            if (stock) syncs++
            if (/FROM inventory_containers .*FOR UPDATE/.test(text) && text.includes('SUM(remaining_qty)')) activeReads++
            if (/FROM stock_reservations .*FOR UPDATE/.test(text)) reservationReads++
            if (stock && mode === 'shortStock') return [{ affectedRows: 0 }]
            const result = await target.query(sql, ...params)
            if (boxes && mode === 'shortBox') return [{ ...result[0], affectedRows: result[0].affectedRows - 1 }]
            if (boxes && mode === 'offset') {
              // 整仓总量不变，两种商品的余量相互抵销，仍须逐商品发现。
              await target.query('UPDATE inventory_containers SET remaining_qty=remaining_qty+IF(product_id=?,0.01,-0.01) WHERE product_id IN (?) AND warehouse_id=?',
                [a, [a, b], warehouseId])
            }
            if (boxes && mode === 'extra') {
              await target.query('UPDATE inventory_containers SET remaining_qty=remaining_qty+0.01 WHERE product_id=? AND warehouse_id=?', [a, warehouseId])
            }
            return result
          }
        } })
        const input = structuredClone(command)
        const run = () => deductOrderLines(probe, input)
        try {
          await reserve(a, 2.5, 51)
          await bind(a, 1.5, 51)
          await reserve(b, 0.25, 52)
          if (mode === 'lastBox') await mark(conn, lastBox)
          if (mode === 'lastReserved') await conn.query('UPDATE inventory_stock SET reserved=0.1 WHERE product_id=? AND warehouse_id=?', [c, warehouseId])
          if (mode === 'overdraw') await reserve(c, 0.01, 53)
          if (mode === 'crossProduct') await bind(c, 0.1, 51)
          if (mode === 'wrongProduct') input.scans[0].containerId = input.scans[2].containerId
          if (mode === 'foreign') {
            const [[box]] = await conn.query('SELECT id FROM inventory_containers WHERE product_id=? AND warehouse_id=?', [c, otherWarehouseId])
            input.scans[0].containerId = box.id
          }
          if (mode === 'fractional') {
            await conn.query('UPDATE product_items SET allow_decimal_qty=0 WHERE id=?', [c])
            await conn.query("INSERT INTO inventory_containers(barcode,product_id,warehouse_id,unit,initial_qty,remaining_qty,status) VALUES ?",
              [[0, 1].map(i => [prefix + 'frac' + i, c, warehouseId, '件', 0.5, 0.5, 1])])
          }
          if (mode === 'ok') {
            // 缓存原有偏差不能进入扣减前余额，另一商品缺失的缓存行按锁内真实余量补建。
            await conn.query('UPDATE inventory_stock SET quantity=99 WHERE product_id=? AND warehouse_id=?', [a, warehouseId])
            await conn.query('DELETE FROM inventory_stock WHERE product_id=? AND warehouse_id=?', [c, warehouseId])
            const result = await run()
            assert.deepEqual(result.productIds, products)
            assert.deepEqual([1, 2, 3].map(id => [result.byItem.get(id).before, result.byItem.get(id).after]), [[3, 2.5], [2, 1.5], [1, 0]])
            assert.deepEqual(await read(warehouseId), [[a, 2.5, 2.5], [b, 1.5, 0.25], [c, 0, 0]])
            assert.deepEqual(await read(otherWarehouseId), other)
            assert.deepEqual({ writes, syncs, activeReads, reservationReads }, { writes: 1, syncs: 1, activeReads: 2, reservationReads: 1 })
          } else if (['shortBox', 'shortStock', 'extra', 'offset'].includes(mode)) {
            await assert.rejects(run(), { statusCode: 409, code: mode === 'shortStock' ? 'STOCK_DIMENSION_CHANGED' : 'INVENTORY_MOVEMENT_MISMATCH' })
          } else {
            const codes = {
              lastBox: 'CONTAINER_LOCKED', lastReserved: 'STOCK_RESERVATION_MISMATCH', crossProduct: 'STOCK_RESERVATION_MISMATCH',
              fractional: 'QTY_INTEGER_REQUIRED', wrongProduct: 'CONTAINER_PRODUCT_MISMATCH', foreign: 'CONTAINER_WAREHOUSE_MISMATCH',
            }
            await assert.rejects(run(), mode === 'overdraw' ? /可用库存不足/ : { code: codes[mode] })
            assert.equal(writes, 0, '最后一个商品不满足条件时不能先改前面商品的箱')
          }
        } finally { await conn.query('ROLLBACK TO SAVEPOINT before_group') }
      })
    }
  } finally { await conn.rollback(); conn.release() }
}
