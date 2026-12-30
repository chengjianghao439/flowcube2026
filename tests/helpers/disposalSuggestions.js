'use strict'

const assert = require('node:assert/strict')
const { pool } = require('../../backend/src/config/db')
const { getSuggestions } = require('../../backend/src/modules/disposal/disposal.service')
const { seed, observe } = require('./outboundObservation')

module.exports = async function disposalSuggestions(t, { warehouseId, otherWarehouseId, prefix }) {
  const family = prefix + 'SG'
  const { ids: [a, b] } = await seed(warehouseId, family)
  await pool.query('UPDATE product_items SET sale_price=IF(id=?,0.2500,1.0000),cost_price=0,avg_cost=0 WHERE id IN (?)', [a, [a, b]])
  const query = ({ page = 1, pageSize = 5, staleDays = 90, keyword = family } = {}) =>
    getSuggestions({ page, pageSize, staleDays, keyword, scopeWarehouseIds: [warehouseId] })
  const move = (id, wh, days, type = 2) => pool.query(
    'INSERT INTO inventory_logs(product_id,warehouse_id,type,quantity,before_qty,after_qty,created_at) VALUES (?,?,?,1,2,1,CURDATE() - INTERVAL ? DAY)',
    [id, wh, type, days])
  await move(a, warehouseId, 160)
  await move(a, warehouseId, 91)
  await move(a, otherWarehouseId, 0)
  await move(b, warehouseId, 0, 1)
  await t.test('同价按商品仓排序，跨仓出库及本仓入库不更改最近出库日', async () => {
    const results = await query()
    assert.deepEqual(results.list.map(row => [row.productId, row.onHandQty, row.totalQty, row.unitValue, row.totalValue, row.valuationBasis]), [
      [a, 10, 10, 0.25, 2.5, 'sale_price'], [b, 2.5, 2.5, 1, 2.5, 'sale_price'],
    ])
    assert.ok(results.list[0].lastOutboundAt)
    assert.equal(results.list[1].lastOutboundAt, null)
    assert.deepEqual((await query({ staleDays: 91 })).list.map(row => row.productId), [b])
    assert.deepEqual((await query({ page: 2, pageSize: 1 })).list.map(row => row.productId), [b])
    assert.deepEqual((await query({ page: 3, pageSize: 1 })).pagination, { page: 3, pageSize: 1, total: 2 })
  })
  await t.test('正常页、越界空页和零命中的条数与明细共用一条业务查询', async () => {
    const counts = []
    for (const [options, expected] of [[{}, [2, 2]], [{ page: 3 }, [0, 2]], [{ keyword: family + 'unknown' }, [0, 0]]]) {
      const { result, calls } = await observe({ history: /\bFROM inventory_logs\b/, page: /LIMIT \? OFFSET \?/ }, () => query(options))
      assert.deepEqual([result.list.length, result.pagination.total], expected)
      counts.push(calls)
    }
    assert.deepEqual(counts, Array.from({ length: 3 }, () => ({ history: 1, page: 1 })))
  })
  await t.test('最近一次正好 90 天排除，预占扣到零排除，部分预占保留在库估值', async () => {
    await move(a, warehouseId, 90)
    const reserve = qty => pool.query('UPDATE inventory_stock SET reserved=? WHERE product_id=? AND warehouse_id=?', [qty, b, warehouseId])
    try {
      await reserve(2)
      const { list, pagination } = await query()
      assert.equal(pagination.total, 1)
      assert.deepEqual(list.map(row => [row.productId, row.totalQty, row.reservedQty, row.totalValue]), [[b, 0.5, 2, 2.5]])
      await reserve(2.5)
      assert.deepEqual((await query()).list, [])
      assert.deepEqual((await query({ staleDays: 89 })).list.map(row => row.productId), [a])
    } finally { await reserve(0) }
  })
}
