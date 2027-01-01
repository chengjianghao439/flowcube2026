'use strict'

const assert = require('node:assert/strict')

module.exports = function registerFifoTests(test, { conn, unique, warehouse, ce }) {
  for (const task of [false, true]) {
    test((task ? '任务扣减' : '先进先出') + '拒绝已关联调拨单的在库箱', async f => {
      const id = await f.container(2)
      const args = { productId: f.productId, warehouseId: warehouse(), taskId: 91, qty: 1 }
      await conn.query('UPDATE inventory_containers SET transfer_order_id=17,locked_by_task_id=? WHERE id=?', [task ? 91 : null, id])
      const deduct = task ? ce.deductFromTaskLockedContainers : ce.deductFromContainers
      await assert.rejects(deduct(conn, args), { statusCode: 409, code: 'INVENTORY_MOVEMENT_MISMATCH' })
      const [[row]] = await conn.query('SELECT status,remaining_qty FROM inventory_containers WHERE id=?', [id])
      assert.deepEqual([+row.status, +row.remaining_qty], [1, 2])
    })
  }
  test('先进先出跳过原锁箱，跨批扣空后只动一个尾箱，同商品余量可复算', async f => {
    const productId = f.productId, warehouseId = warehouse()
    const args = { productId, warehouseId, qty: 5.03 }
    const held = await ce.lockStockDimension(conn, productId, warehouseId)
    const boxes = [2.5, ...Array(501).fill(0.01), 0.08, 0.12].map((qty, index) =>
      [unique('BC'), productId, warehouseId, '个', qty, qty, 1, index === 0 ? 91 : null])
    await conn.query(`INSERT INTO inventory_containers
      (barcode,product_id,warehouse_id,unit,initial_qty,remaining_qty,status,locked_by_task_id) VALUES ?`, [boxes])
    assert.equal(await ce.syncStockFromContainers(conn, productId, warehouseId, held), 7.71)
    const read = async () => (await conn.query(
      `SELECT id,barcode,remaining_qty,status,locked_by_task_id FROM inventory_containers
        WHERE product_id=? AND warehouse_id=? ORDER BY created_at,id`, [productId, warehouseId],
    ))[0]
    const original = await read()
    const counts = []
    const traced = { async query(sql, ...args) {
      const result = await conn.query(sql, ...args)
      if (/UPDATE inventory_containers\s+SET remaining_qty/i.test(sql)) counts.push(result[0].affectedRows)
      return result
    } }
    const deduction = await ce.deductFromContainers(traced, args)
    assert.equal(await ce.syncStockFromContainers(conn, productId, warehouseId, held), 2.68)
    assert.deepEqual(deduction.map(d => d.containerId), original.slice(1, -1).map(c => c.id))
    assert.deepEqual(deduction.map(d => d.taken), [...Array(501).fill(0.01), 0.02])
    assert.equal(deduction.at(-1).remainingAfter, 0.06)
    const after = await read()
    assert.deepEqual(after[0], original[0])
    assert.deepEqual(after.at(-1), original.at(-1))
    assert.ok(after.slice(1, 502).every(row => +row.status === 2 && +row.remaining_qty === 0))
    assert.deepEqual([+after[502].status, +after[502].remaining_qty], [1, 0.06])
    console.log('先进先出变化 502 个箱的写入次数', counts.length)
    assert.deepEqual(counts, [500, 1, 1])
  })

  for (const phase of ['整箱', '尾箱']) {
    for (const field of ['remaining_qty', 'barcode', 'locked_by_task_id']) {
      test('先进先出' + phase + '动箱前再次核实' + field + '，少一箱即回滚', async f => {
        const id = await f.container(1)
        const next = await f.container(2)
        const args = { productId: f.productId, warehouseId: warehouse(), qty: 2 }
        await conn.query('SAVEPOINT before_fifo')
        let changed = false
        const traced = { async query(sql, ...params) {
          const selected = (phase === '整箱') === sql.includes('id IN (?)')
          if (!changed && selected && /UPDATE inventory_containers\s+SET remaining_qty/i.test(sql)) {
            changed = true
            const value = field === 'barcode' ? unique('R') : 5
            await conn.query('UPDATE inventory_containers SET ??=? WHERE id=?', [field, value, phase === '整箱' ? id : next])
          }
          return conn.query(sql, ...params)
        } }
        try { await assert.rejects(ce.deductFromContainers(traced, args), { statusCode: 409, code: 'INVENTORY_MOVEMENT_MISMATCH' }) }
        finally { await conn.query('ROLLBACK TO SAVEPOINT before_fifo') }
        assert.equal(changed, true)
        const [rows] = await conn.query('SELECT status,remaining_qty FROM inventory_containers WHERE id IN (?) ORDER BY id', [[id, next]])
        assert.deepEqual(rows.map(row => [+row.status, +row.remaining_qty]), [[1, 1], [1, 2]])
      })
    }
  }
}
