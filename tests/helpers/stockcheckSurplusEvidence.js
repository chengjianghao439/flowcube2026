'use strict'

const assert = require('node:assert/strict')

// 每个入口使用自己的盘点单，避免早期误放行掩盖后续环节。
module.exports = async function checkSurplusEvidence(t, { scoped, pool, ok, second }) {
  const operations = [
    ['确认标签', 'confirm', 1], ['提交审批', 'request', 1], ['批准', 'approve', 4],
    ['执行落账', 'submit', 5], ['取消盘点', 'cancel', 1],
  ]
  for (const [label, action, initial] of operations) {
    await t.test('盘盈' + label + '逐箱复核来源、数量、库位，拒绝在途箱', async () => {
      const c = await scoped('manual')
      ok(await c.byItem([c.scan(c.a, 3), c.scan(c.b, 7)]), '实盘原箱')
      const entry = ok(await c.post('/items/' + c.line.id + '/surplus', { locationId: c.a.id, qty: 1 }, second), '登记盘盈')
      const confirm = () => c.post('/surplus/' + entry.surplusId + '/confirm-barcode', { barcode: entry.barcode }, second)
      if (action !== 'confirm') ok(await confirm(), '先复扫')
      if (initial >= 4) ok(await c.request(), '先送审')
      if (initial === 5) ok(await c.approve(), '先批准')
      const invoke = action === 'confirm' ? confirm : c[action]
      const [[original]] = await pool.query('SELECT * FROM inventory_containers WHERE id=?', [entry.containerId])
      const pending = async () => {
        const [[state]] = await pool.query(
          `SELECT c.status, e.label_confirmed_at FROM inventory_containers c
           JOIN inventory_check_surplus_entries e ON e.container_id=c.id
           WHERE c.id=? AND e.check_id=?`, [entry.containerId, c.id],
        )
        assert.equal(+state.status, 4)
        assert.equal(Boolean(state.label_confirmed_at), action !== 'confirm')
        await c.assertState(initial, 3, 7)
      }
      for (const patch of [
        { transfer_order_id: 10000 + c.id }, { source_type: 'manual' }, { source_ref_id: 20000 + c.id },
        { initial_qty: 2 }, { locked_by_task_id: 30000 + c.id }, { barcode: entry.barcode + 'X' },
        { location_id: c.b.id }, { remaining_qty: 2 },
      ]) {
        const field = Object.keys(patch)[0]
        await pool.query('UPDATE inventory_containers SET ? WHERE id=?', [patch, entry.containerId])
        try {
          const result = await invoke()
          assert.equal(result.status, 409, label + '须拒绝 ' + field + ' 不一致')
          assert.equal(result.data?.code, 'STOCKCHECK_SCOPE_CHANGED')
          assert.match(result.data.message, /核对原箱和库位/)
          assert.doesNotMatch(result.data.message, /取消本单|刷新/)
          await pending()
        } finally {
          await pool.query('UPDATE inventory_containers SET ? WHERE id=?', [{ [field]: original[field] }, entry.containerId])
        }
      }
      if (action !== 'cancel') {
        await pool.query('UPDATE warehouse_locations SET status=0 WHERE id=?', [c.a.id])
        try {
          assert.equal((await invoke()).status, 409, '停用的盘盈库位不能继续上架')
          await pending()
        } finally { await pool.query('UPDATE warehouse_locations SET status=1 WHERE id=?', [c.a.id]) }
      }
      if (action === 'cancel') {
        await pool.query('UPDATE warehouse_locations SET status=0 WHERE id=?', [c.a.id])
        try { ok(await invoke(), '已停用的原库位允许撤下未生效的旧标') }
        finally { await pool.query('UPDATE warehouse_locations SET status=1 WHERE id=?', [c.a.id]) }
      } else {
        ok(await invoke(), '恢复一致后' + label)
      }
      if (action !== 'cancel' && action !== 'submit') ok(await c.cancel(), '取消测试盘点')
      const [[box]] = await pool.query('SELECT status FROM inventory_containers WHERE id=?', [entry.containerId])
      assert.equal(+box.status, action === 'submit' ? 1 : 3)
    })
  }
}
