'use strict'

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { interleave } = require('./interleaved-read')
const { EXPORT_MAX_ROWS } = require('../../backend/src/utils/exportRows')

// 使用独立的合成仓与商品，检查实际读库和工作簿数据，不依赖其他测试留下的分档。
async function verifyAbcRows(t, pool, cycle) {
  const { getAbcExportPayload } = require('../../backend/src/modules/export/export.wms-ops')
  const prefix = 'ABC-' + randomUUID().slice(0, 10).toUpperCase()
  const warehouses = [], products = []
  const code = i => prefix + '-' + String(i).padStart(5, '0')
  const warehouse = async suffix => {
    const [result] = await pool.query('INSERT INTO inventory_warehouses(code,name) VALUES (?,?)', [prefix + suffix, prefix + suffix])
    warehouses.push(result.insertId)
    return result.insertId
  }
  t.after(async () => {
    if (warehouses.length) {
      await pool.query('DELETE FROM product_abc_classes WHERE warehouse_id IN (?)', [warehouses])
      await pool.query('DELETE FROM inventory_warehouses WHERE id IN (?)', [warehouses])
    }
    for (let i = 0; i < products.length; i += 500) {
      await pool.query('DELETE FROM product_items WHERE id IN (?)', [products.slice(i, i + 500)])
    }
  })
  const wh = await warehouse('A'), outside = await warehouse('B')
  const filters = { warehouseId: wh, scopeWarehouseIds: [wh] }
  async function addUntil(count) {
    while (products.length < count) {
      const codes = Array.from({ length: Math.min(500, count - products.length) }, (_, i) => code(products.length + i))
      await pool.query('INSERT INTO product_items(code,name,unit) VALUES ?', [codes.map(c => [c, '商品' + c, '件'])])
      const [rows] = await pool.query('SELECT id FROM product_items WHERE code IN (?) ORDER BY id', [codes])
      assert.equal(rows.length, codes.length)
      await pool.query(`INSERT INTO product_abc_classes
        (warehouse_id,product_id,abc_class,metric_type,metric_value,cumulative_pct,window_days) VALUES ?`,
      [rows.map((r, i) => [wh, r.id, products.length + i < 800 ? 'A' : 'C', 'sold_value', 8, 0.8, 90])])
      products.push(...rows.map(r => r.id))
    }
  }
  await addUntil(1001)
  await pool.query(`INSERT INTO product_abc_classes
    (warehouse_id,product_id,abc_class,metric_type,metric_value,cumulative_pct,window_days) VALUES (?,?,?,'stock_value',100,1,90)`,
  [outside, products[0], 'C'])
  await t.test('旧版数组和工作簿保留第 1001 个商品，同金额按商品编号稳定排列', async () => {
    const list = await cycle.listAbc(filters)
    const file = await getAbcExportPayload(filters)
    assert.equal(list.length, 1001)
    assert.equal(file.rows.length, 1001)
    assert.deepEqual(list.map(row => Number(row.productId)), products)
    assert.deepEqual(file.rows.map(row => row.product_code), products.map((_, i) => code(i)))
  })
  await t.test('工作簿使用计算口径，库存占用金额没有统计天数，筛选只作用于本仓', async () => {
    const sale = await getAbcExportPayload({ ...filters, abcClass: 'C', keyword: code(999) })
    assert.equal(sale.rows[0]?.metric_type_name, '出库消耗金额')
    assert.equal(sale.rows.length, 1)
    assert.equal(sale.rows[0].product_code, code(999))
    assert.equal(sale.rows[0].window_days, 90)
    const stock = await getAbcExportPayload({ warehouseId: outside, scopeWarehouseIds: [outside] })
    assert.equal(stock.rows[0].metric_type_name, '库存占用金额')
    assert.equal(stock.rows[0].window_days, null)
    assert.equal((await getAbcExportPayload({ ...filters, warehouseId: outside })).rows.length, 0)
    assert.equal((await getAbcExportPayload({ ...filters, scopeWarehouseIds: [] })).rows.length, 0)
    assert.equal((await getAbcExportPayload({ ...filters, abcClass: 'A', keyword: code(999) })).rows.length, 0)
  })
  await t.test('分批读取按商品号打破平局，筛选结果与总数使用相同仓库范围', async () => {
    const query = { ...filters, page: 1, pageSize: 9999 }
    const first = await cycle.listAbc(query)
    assert.deepEqual(first.pagination, { page: 1, pageSize: 500, total: 1001 })
    assert.ok(first.snapshotId)
    const second = await cycle.listAbc({ ...query, page: 2, snapshotId: first.snapshotId })
    const last = await cycle.listAbc({ ...query, page: 3, snapshotId: first.snapshotId })
    assert.deepEqual([...first.list, ...second.list, ...last.list].map(row => Number(row.productId)), products)
    const match = await cycle.listAbc({ ...query, abcClass: 'C', keyword: code(1000) })
    assert.equal(match.pagination.total, 1)
    assert.equal(match.list[0].productCode, code(1000))
    assert.equal((await cycle.listAbc({ ...query, scopeWarehouseIds: [] })).pagination.total, 0)
    assert.equal((await cycle.listAbc({ ...query, warehouseId: outside })).pagination.total, 0)
  })
  await t.test('错误仓库、重复参数和无效档位不得按全仓或全部档位处理', async () => {
    for (const change of [{ warehouseId: wh + 'e0' }, { warehouseId: [wh, outside] }, { abcClass: 'D' }, { keyword: ['x', 'y'] }]) {
      const invalid = { ...filters, ...change }
      await assert.rejects(cycle.listAbc({ ...invalid, page: 1 }), { statusCode: 400 })
      await assert.rejects(getAbcExportPayload(invalid), { statusCode: 400 })
    }
  })
  await t.test('跨批次替换等量记录时导出保持原快照，旧列表后续页必须刷新', async () => {
    const query = { ...filters, page: 1, pageSize: 500 }
    const first = await cycle.listAbc(query)
    const update = async () => {
      const db = await pool.getConnection()
      try {
        await db.beginTransaction()
        await db.query('DELETE FROM product_abc_classes WHERE warehouse_id=? AND product_id=?', [wh, products.at(-1)])
        await db.query(`INSERT INTO product_abc_classes (warehouse_id,product_id,abc_class,metric_type,metric_value)
          VALUES (?,?,'A','sold_value',88)`, [wh, products.at(-1)])
        await db.commit()
      } catch (error) { await db.rollback(); throw error } finally { db.release() }
    }
    const file = await interleave(/FROM product_abc_classes a[\s\S]*LIMIT /i, () => getAbcExportPayload(filters), update)
    assert.equal(file.rows.length, 1001)
    assert.equal(file.rows.at(-1).product_code, code(1000))
    assert.equal(file.rows.at(-1).metric_value, 8)
    await assert.rejects(cycle.listAbc({ ...query, page: 2, snapshotId: first.snapshotId }),
      { statusCode: 409, code: 'ABC_RESULTS_CHANGED' })
    await assert.rejects(getAbcExportPayload({ ...filters, snapshotId: first.snapshotId }),
      { statusCode: 409, code: 'ABC_RESULTS_CHANGED' })
    const now = await cycle.listAbc(query)
    assert.equal(now.list[0].metricValue, 88)
    const current = await getAbcExportPayload({ ...filters, snapshotId: now.snapshotId })
    assert.equal(current.rows[0].metric_value, 88)
    await assert.rejects(getAbcExportPayload({ ...filters, snapshotId: [now.snapshotId, 'other'] }), { statusCode: 409 })
  })
  await t.test('导出恰好达到上限时完整，超过一行时拒绝，不能静默截断', async () => {
    await addUntil(EXPORT_MAX_ROWS)
    assert.equal((await getAbcExportPayload(filters)).rows.length, EXPORT_MAX_ROWS)
    await addUntil(EXPORT_MAX_ROWS + 1)
    await assert.rejects(getAbcExportPayload(filters), { statusCode: 400, code: 'EXPORT_ROW_LIMIT_EXCEEDED' })
    const narrowed = await getAbcExportPayload({ ...filters, keyword: code(EXPORT_MAX_ROWS) })
    assert.equal(narrowed.rows.length, 1)
  })
}

module.exports = { verifyAbcRows }
