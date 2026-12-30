'use strict'

const assert = require('node:assert/strict')
const { pool } = require('../../backend/src/config/db')
const engine = require('../../backend/src/engine/containerEngine')

module.exports = async function specificContainerDeduction(t, { warehouseId, prefix }) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [{ insertId: productId }] = await conn.query(
      "INSERT INTO product_items(code,name,unit,allow_decimal_qty) VALUES(?,'多箱实扣核对','件',1)", [prefix + 'MX'],
    )
    const held = await engine.lockStockDimension(conn, productId, warehouseId)
    const rows = Array.from({ length: 200 }, (_, i) => [prefix + 'X' + i, productId, warehouseId, '件', 0.3, 0.3, 1])
    await conn.query('INSERT INTO inventory_containers(barcode,product_id,warehouse_id,unit,initial_qty,remaining_qty,status) VALUES ?', [rows])
    await engine.syncStockFromContainers(conn, productId, warehouseId, held)
    const stock = async () => {
      const [boxes] = await conn.query(
        'SELECT id,remaining_qty,status FROM inventory_containers WHERE product_id=? AND warehouse_id=? ORDER BY id',
        [productId, warehouseId],
      )
      const [[row]] = await conn.query('SELECT quantity,reserved FROM inventory_stock WHERE product_id=? AND warehouse_id=?', [productId, warehouseId])
      return { boxes, qty: Number(row.quantity), reserved: Number(row.reserved) }
    }
    const before = await stock()
    assert.equal(before.qty, 60)
    const ids = before.boxes.map(row => row.id)
    const allocations = ids.slice(0, 199).map((containerId, i) => ({ containerId, qty: i === 198 ? 0.3 : i === 0 ? 0.03 : 0.1 }))
    allocations.push({ containerId: ids[0], qty: 0.07 })
    allocations.reverse()
    for (const mode of ['locked', 'noWrite', 'laterChange', 'ok']) await t.test(mode, async () => {
      await conn.query('SAVEPOINT before_deduct')
      let writes = 0
      const probe = new Proxy(conn, { get(target, prop) {
        if (prop !== 'query') return typeof target[prop] === 'function' ? target[prop].bind(target) : target[prop]
        return async (sql, ...args) => {
          if (!/^\s*UPDATE inventory_containers SET remaining_qty/.test(sql)) return target.query(sql, ...args)
          writes++
          if (mode === 'noWrite' && writes === 1) return [{ affectedRows: 0 }]
          const result = await target.query(sql, ...args)
          if (mode === 'laterChange' && writes === 1) {
            // 同事务模拟汇总前发生意外附带写入，未扫描箱不是本次出库的一部分。
            await target.query('UPDATE inventory_containers SET remaining_qty=0.29 WHERE id=?', [ids[199]])
          }
          return result
        }
      } })
      const run = () => engine.deductFromSpecificContainers(probe, { productId, warehouseId, allocations })
      try {
        if (mode === 'locked') {
          await conn.query('UPDATE inventory_containers SET locked_by_task_id=9 WHERE id=?', [ids[198]])
          await assert.rejects(run(), { code: 'CONTAINER_LOCKED' })
          assert.equal(writes, 0, '最后一箱被锁时，前面各箱还没有被改写')
        } else if (mode !== 'ok') {
          await assert.rejects(run(), { statusCode: 409, code: 'INVENTORY_MOVEMENT_MISMATCH' })
        } else {
          const result = await run()
          assert.equal(result.before, 60)
          assert.equal(result.after, 39.9)
          assert.equal(result.primaryDeductContainerId, ids[0])
          assert.equal(result.deducted.length, 199)
          const after = await stock()
          assert.equal(after.qty, 39.9)
          assert.equal(after.reserved, 0)
          for (const [i, box] of after.boxes.entries()) {
            const expected = i < 198 ? 0.2 : i === 198 ? 0 : 0.3
            assert.equal(Number(box.remaining_qty), expected)
            assert.equal(Number(box.status), i === 198 ? 2 : 1)
            if (i < 199) {
              const row = result.deducted[i]
              assert.deepEqual([row.containerId, row.taken, row.remainingAfter], [ids[i], i === 198 ? 0.3 : 0.1, expected])
            }
          }
          assert.equal(writes, 1, '199 只来源箱只执行一次条件更新')
        }
      } finally {
        await conn.query('ROLLBACK TO SAVEPOINT before_deduct')
        assert.deepEqual(await stock(), before)
      }
    })
  } finally { await conn.rollback(); conn.release() }
}
