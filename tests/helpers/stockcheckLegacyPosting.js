'use strict'

const assert = require('node:assert/strict')

// 早期手工实盘单没有逐箱录入。保留执行兼容，但流水只能使用原箱当前实物数。
module.exports = async function legacyPosting(t, { scoped, pool, warehouse, ok, randomRef }) {
  for (const diff of [-8, 2]) {
    await t.test('旧盘点单差异 ' + diff + ' 从实际库存开始，按扣减或新建的箱子记流水', async () => {
      const c = await scoped('manual')
      const pid = c.line.productId
      await pool.query(
        'UPDATE inventory_check_items SET actual_qty=?,diff_qty=?,count_scope_json=NULL WHERE id=? AND check_id=?',
        [10 + diff, diff, c.line.id, c.id],
      )
      ok(await c.request(), '旧单送审')
      ok(await c.approve(), '旧单批准')
      await pool.query('UPDATE inventory_stock SET quantity=41 WHERE product_id=? AND warehouse_id=?', [pid, warehouse.id])
      const key = randomRef('legacy-count')
      for (let n = 0; n < 2; n++) ok(await c.post('/submit', {}, undefined, key), '原键只执行一次')
      const [[header]] = await pool.query(
        `SELECT h.status, s.quantity,
                (SELECT SUM(remaining_qty) FROM inventory_containers
                   WHERE warehouse_id=h.warehouse_id AND product_id=? AND status=1 AND deleted_at IS NULL) AS actual
           FROM inventory_checks h JOIN inventory_stock s ON h.warehouse_id=s.warehouse_id
          WHERE s.product_id=? AND h.id=?`, [pid, pid, c.id])
      assert.deepEqual([+header.status, +header.quantity, +header.actual], [2, 10 + diff, 10 + diff])
      const [logs] = await pool.query(
        `SELECT l.type, l.container_id, l.quantity, l.before_qty, l.after_qty, b.remaining_qty
           FROM inventory_logs l LEFT JOIN inventory_containers b ON b.id=l.container_id
          WHERE l.ref_type='stockcheck' AND l.ref_id=? AND l.product_id=? ORDER BY l.id`, [c.id, pid])
      const facts = logs.map(l => [+l.type, +l.container_id, +l.quantity, +l.before_qty, +l.after_qty, +l.remaining_qty])
      if (diff < 0) {
        // B 箱先入库，先扣完 7，再从 A 箱扣 1。
        assert.deepEqual(facts, [[2, c.b.box.containerId, 7, 10, 3, 0], [2, c.a.box.containerId, 1, 3, 2, 2]])
      } else {
        const [created] = await pool.query(
          "SELECT id FROM inventory_containers WHERE source_ref_type='stockcheck' AND source_ref_id=? AND product_id=?",
          [c.id, pid],
        )
        assert.equal(created.length, 1)
        assert.deepEqual(facts, [[1, +created[0].id, 2, 10, 12, 2]])
      }
    })
  }
}
