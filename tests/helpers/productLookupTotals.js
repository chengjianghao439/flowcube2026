'use strict'

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { interleave } = require('./interleaved-read')
const inventory = require('../../backend/src/modules/inventory/inventory.service')

module.exports = async function verifyProductTotals(t, pool) {
  const tag = 'QG' + randomUUID().slice(0, 8).toUpperCase()
  const add = async (sql, args) => Number((await pool.query(sql, args))[0].insertId)
  const warehouse = suffix => add('INSERT INTO inventory_warehouses(code,name) VALUES (?,?)', [tag + suffix, tag])
  const a = await warehouse('A'), b = await warehouse('B')
  const product = suffix => add("INSERT INTO product_items(code,name,unit) VALUES (?,?,'件')", [tag + suffix, tag])
  const first = await product('1'), second = await product('2'), zero = await product('3')
  const products = [first, second, zero]
  const task = await add("INSERT INTO warehouse_tasks(task_no,warehouse_id,warehouse_name,customer_name,status) VALUES (?,?,?,?,1)", [tag, a, tag, tag])
  t.after(async () => {
    await pool.query('DELETE FROM inventory_containers WHERE product_id IN (?) AND warehouse_id IN (?)', [products, [a, b]])
    await pool.query('DELETE FROM warehouse_tasks WHERE id=?', [task])
    await pool.query('DELETE FROM product_items WHERE id IN (?)', [products])
    await pool.query('DELETE FROM inventory_warehouses WHERE id IN (?)', [[a, b]])
  })
  const rows = Array.from({ length: 204 }, (_, i) => [tag + i, first, a, 1, '0.01', i === 203 ? task : null, 0, null])
  rows.push(
    [tag + 'Z', second, a, 1, '8.01', null, 0, null],
    [tag + 'B', first, b, 1, '150.32', null, 0, null],
    [tag + 'P', first, a, 4, '2.25', null, 0, null],
    [tag + 'L', first, a, 1, '4.00', null, 1, null],
    [tag + 'D', first, a, 1, '6.50', null, 0, new Date()],
    [tag + 'E', first, a, 1, '0.00', null, 0, null],
  )
  await pool.query(
    'INSERT INTO inventory_containers(barcode,product_id,warehouse_id,status,remaining_qty,locked_by_task_id,is_legacy,deleted_at) VALUES ?', [rows],
  )
  const read = (opts = {}) => inventory.queryByProductKeyword({ keyword: tag, scopeWarehouseIds: [a], ...opts })
  const exact = (opts = {}) => inventory.queryByProduct({ productId: first, page: 1, pageSize: 100, scopeWarehouseIds: [a], ...opts })
  const counts = group => [group.totalQty, group.availableQty, group.lockedQty]

  await t.test('超过 200 个容器时每种商品汇总全部在库，末尾锁定也计入', async () => {
    const groups = await read()
    assert.deepEqual(groups.map(counts), [[2.04, 2.03, 0.01], [8.01, 8.01, 0], [0, 0, 0]])
    assert.ok(groups.reduce((n, group) => n + group.containers.length, 0) <= 200)
    assert.equal(groups[0].containerPage.total, 204)
    assert.equal(groups[1].containers[0].barcode, tag + 'Z')
    assert.equal(groups[2].containerPage.total, 0)
  })
  await t.test('按商品编号翻页时总数和数量不变，正好读到最后一箱，末页之后不伪造零库存', async () => {
    const pages = await Promise.all([1, 2, 3, 4].map(page => exact({ page })))
    assert.deepEqual(pages.map(g => g.containers.length), [100, 100, 4, 0])
    const all = pages.flatMap(g => g.containers)
    assert.equal(new Set(all.map(c => c.containerId)).size, 204)
    assert.equal(all.at(-1).lockedByTaskNo, tag)
    for (const [i, g] of pages.entries()) {
      assert.deepEqual(g.containerPage, { page: i + 1, pageSize: 100, total: 204 })
      assert.deepEqual(counts(g), [2.04, 2.03, 0.01])
    }
  })
  await t.test('两仓授权与指定仓数量严格对应，空范围不能带出货物', async () => {
    assert.deepEqual(counts((await read({ scopeWarehouseIds: [a, b] }))[0]), [152.36, 152.35, 0.01])
    assert.deepEqual(counts((await read({ scopeWarehouseIds: [a, b], warehouseId: b }))[0]), [150.32, 150.32, 0])
    assert.ok((await read({ scopeWarehouseIds: [] })).every(g => g.totalQty === 0 && g.containers.length === 0))
    await assert.rejects(exact({ warehouseId: b }), { statusCode: 403 })
  })
  await t.test('任务错仓仍计锁定，但不返回外仓任务号或编号', async () => {
    try {
      await pool.query('UPDATE warehouse_tasks SET warehouse_id=? WHERE id=?', [b, task])
      const group = await exact({ page: 3 })
      const last = group.containers.at(-1)
      assert.deepEqual([last.locked, last.lockedByTaskId, last.lockedByTaskNo], [true, null, null])
      assert.deepEqual(counts(group), [2.04, 2.03, 0.01])
    } finally {
      await pool.query('UPDATE warehouse_tasks SET warehouse_id=? WHERE id=?', [a, task])
    }
  })
  await t.test('编码中的下划线与百分号不扩大匹配', async () => {
    assert.equal((await read({ keyword: tag + '_' })).length, 0)
    assert.equal((await read({ keyword: tag + '%' })).length, 0)
  })
  await t.test('商品、容器汇总和明细不可跨读取时点拼接', async () => {
    const change = qty => pool.query('UPDATE inventory_containers SET remaining_qty=? WHERE barcode=?', [qty, tag + 'Z'])
    const groups = await interleave(/FROM product_items p\s+WHERE p.deleted_at IS NULL/, read, () => change('5.99'))
    assert.deepEqual([groups[1].totalQty, groups[1].containers[0]?.remainingQty], [8.01, 8.01])
    assert.equal((await read())[1].totalQty, 5.99)
  })
  await t.test('候选商品超过 20 项明确提示，精确编码优先且各组明细有界', async () => {
    const extra = Array.from({ length: 20 }, (_, i) => [tag + 'N' + i, tag])
    await pool.query('INSERT INTO product_items(code,name) VALUES ?', [extra])
    const [ids] = await pool.query('SELECT id FROM product_items WHERE code IN (?)', [extra.map(r => r[0])])
    products.push(...ids.map(r => r.id))
    const groups = await read()
    assert.equal(groups.length, 20)
    assert.equal(groups[0].hasMoreProducts, true)
    assert.equal(groups[0].containers.length, 10)
    const one = await read({ keyword: tag + 'N19' })
    assert.equal(one.length, 1)
    assert.equal(one[0].hasMoreProducts, false)
  })
}
