'use strict'

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { pool } = require('../../backend/src/config/db')
const disposal = require('../../backend/src/modules/disposal/disposal.service')
const { seed } = require('./outboundObservation')
const { interleave } = require('./interleaved-read')

module.exports = async function disposalRead(t, { warehouseId, otherWarehouseId, prefix, operator, approver }) {
  const scope = [warehouseId]
  const family = prefix + 'READ'
  const { ids: [a, b], boxes: [x, , z] } = await seed(warehouseId, family)
  await pool.query('UPDATE product_items SET cost_price=2 WHERE id IN (?)', [[a, b]])
  const item = (productId, quantity = 1) => ({ productId, quantity, disposeType: 3 })
  const make = (productId = a) => disposal.create({ warehouseId, items: [item(productId)], operator, scopeWarehouseIds: scope })
  const get = id => disposal.findById(id, scope)
  const approved = async (productId, containerId) => {
    const { id } = await make(productId)
    await disposal.submit(id, scope)
    await disposal.approve(id, approver, scope)
    const [line] = (await get(id)).items
    return {
      id,
      run: () => disposal.dispose(id, operator, scope, randomUUID(), {
        scans: [{ itemId: line.id, containerId, qty: 1 }], pdaWarehouseId: warehouseId,
      }),
    }
  }
  await t.test('改单在读取单头后提交，不能拼出旧估值和新明细', async () => {
    const { id } = await make()
    const original = await get(id)
    const during = await interleave(/SELECT \* FROM inventory_disposal_orders WHERE id=/i,
      () => get(id), () => disposal.update(id, { warehouseId, items: [item(b, 2)] }, scope))
    const current = await get(id)
    assert.deepEqual([current.totalValue, current.items[0].productId, current.items[0].quantity], [4, b, 2])
    assert.deepEqual(during, original)
    await disposal.cancel(id, scope)
  })
  await t.test('草稿列表先读到行后提交，总数仍对应本次草稿列表', async () => {
    const { id, disposalNo } = await make()
    const list = () => disposal.findAll({ scopeWarehouseIds: scope, keyword: disposalNo, status: 1 })
    const during = await interleave(/SELECT \* FROM inventory_disposal_orders .*ORDER BY created_at/i, list, () => disposal.submit(id, scope))
    assert.equal((await list()).pagination.total, 0)
    assert.deepEqual(during.list.map(row => row.id), [id])
    assert.equal(during.pagination.total, 1)
    await disposal.cancel(id, scope)
  })
  await t.test('PDA 待办数读取后另一人实扣，当次列表和已批行仍完整', async () => {
    const order = await approved(a, x)
    const list = () => disposal.listPendingForPda({ scopeWarehouseIds: scope, pageSize: 200 })
    const before = await list()
    assert.ok(before.list.some(row => row.id === order.id && row.items[0].productId === a))
    const during = await interleave(/COUNT\(\*\) AS total FROM inventory_disposal_orders o WHERE/i, list, order.run)
    const current = await list()
    assert.equal(current.total, before.total - 1)
    assert.ok(!current.list.some(row => row.id === order.id))
    assert.deepEqual(during, before)
  })
  await t.test('读取建议明细后发生首次出库，同页条数和参考估值一致', async () => {
    const order = await approved(b, z)
    const list = () => disposal.getSuggestions({ warehouseId, scopeWarehouseIds: scope, keyword: family })
    const before = await list()
    assert.deepEqual(before.list.map(row => [row.productId, row.totalQty, row.totalValue]), [[b, 2.5, 5]])
    const during = await interleave(/ORDER BY total_value DESC/i, list, order.run)
    assert.equal((await list()).pagination.total, 0)
    assert.deepEqual(during, before)
  })
  await t.test('历史明细缺失现行商品档案时保留单据快照，跨仓仍不可读', async () => {
    const { id } = await make()
    await disposal.cancel(id, scope)
    const original = await get(id)
    const [[{ missing }]] = await pool.query('SELECT MAX(id) + 1000000 AS missing FROM product_items')
    try {
      await pool.query('UPDATE inventory_disposal_items SET product_id=? WHERE disposal_id=?', [missing, id])
      const current = await get(id)
      await assert.rejects(disposal.findById(id, [otherWarehouseId]), { code: 'WAREHOUSE_SCOPE_DENIED' })
      assert.deepEqual(current.items, [{ ...original.items[0], productId: Number(missing) }])
    } finally { await pool.query('UPDATE inventory_disposal_items SET product_id=? WHERE disposal_id=?', [a, id]) }
  })
}
