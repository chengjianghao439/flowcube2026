'use strict'

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { interleave } = require('./interleaved-read')
const inventory = require('../../backend/src/modules/inventory/inventory.service')
const locations = require('../../backend/src/modules/locations/locations.service')

module.exports = async function verifyPlaceTotals(t, pool) {
  const tag = 'PL' + randomUUID().slice(0, 8).toUpperCase()
  const add = async (sql, args) => Number((await pool.query(sql, args))[0].insertId)
  const wh = await add('INSERT INTO inventory_warehouses(code,name) VALUES (?,?)', [tag, tag])
  const rack = await add('INSERT INTO warehouse_racks(warehouse_id,code) VALUES (?,?)', [wh, tag])
  const place = tag + 'L'
  const addLocation = (code, barcode) => add('INSERT INTO warehouse_locations(warehouse_id,code,rack,barcode) VALUES (?,?,?,?)', [wh, code, tag, barcode])
  const location = await addLocation(place, tag + '1')
  const other = await addLocation(tag + '1', tag + '2')
  const products = []
  t.after(async () => {
    await pool.query('DELETE FROM inventory_containers WHERE warehouse_id=? AND location_id IN (?)', [wh, [location, other]])
    await pool.query('DELETE FROM warehouse_locations WHERE id IN (?)', [[location, other]])
    await pool.query('DELETE FROM warehouse_racks WHERE id=?', [rack])
    await pool.query('DELETE FROM product_items WHERE id IN (?)', [products])
    await pool.query('DELETE FROM inventory_warehouses WHERE id=?', [wh])
  })
  const units = ['件', '米', 'M', 'm']
  for (const unit of units) products.push(await add('INSERT INTO product_items(code,name,unit) VALUES (?,?,?)', [tag + products.length, tag, unit]))
  const row = (suffix, i, qty, legacy = 0, status = 1) => [tag + suffix, wh, products[i], location, qty, units[i], legacy, status]
  const rows = Array.from({ length: 202 }, (_, i) => row(i, 0, '0.01'))
  rows.push(row('X', 1, '1.50'), row('Y', 2, '0.20'), row('Z', 3, '0.50'), row('O', 0, '0.50', 1),
    row('P', 0, '100.00', 0, 4), row('E', 0, '0.00'))
  await pool.query('INSERT INTO inventory_containers(barcode,warehouse_id,product_id,location_id,remaining_qty,unit,is_legacy,status) VALUES ?', [rows])
  const ctx = { scopeWarehouseIds: [wh] }
  const local = (page = 1) => inventory.queryByLocation(place, { ...ctx, page, pageSize: 100 })
  const byRack = (page = 1) => inventory.queryByRack(tag, { ...ctx, pdaWarehouseId: wh, page, pageSize: 100 })
  for (const [label, read, count] of [['货架', byRack, 205], ['库位', local, 206]]) {
    await t.test(label + '按完整库存算条码和商品数，基本单位严格分组，历史条码边界不变', async () => {
      const pages = await Promise.all([1, 2, 3, 4].map(read))
      const { summary } = pages[0]
      assert.deepEqual([summary.containerCount, summary.skuCount, summary.totalQty], [count, 4, null])
      assert.deepEqual(Object.fromEntries(summary.unitTotals.map(r => [r.unit, r.totalQty])), {
        '件': count === 205 ? 2.02 : 2.52, '米': 1.5, M: 0.2, m: 0.5,
      })
      assert.equal(summary.unitTotals.reduce((s, g) => s + g.containerCount, 0), count)
      assert.deepEqual(pages.map(p => p.containers.length), [100, 100, count - 200, 0])
      assert.equal(new Set(pages.flatMap(p => p.containers.map(c => c.containerId))).size, count)
      for (const [i, page] of pages.entries()) {
        assert.deepEqual(page.containerPage, { page: i + 1, pageSize: 100, total: count })
        assert.deepEqual(page.summary, summary)
      }
    })
  }
  await t.test('扫码编码和另一库位的条码相同时不猜测作业位置', async () => {
    await assert.rejects(locations.findByCode(tag + '1', [wh]), { code: 'LOCATION_CODE_AMBIGUOUS' })
    assert.equal((await locations.findByCode(tag + '2', [wh])).id, other)
  })
  await t.test('库位无货返回 0 箱，不虚构单位', async () => {
    const result = await inventory.queryByLocation(tag + '2', ctx)
    assert.deepEqual([result.summary.containerCount, result.summary.totalQty, result.summary.unitTotals], [0, 0, []])
  })
  await t.test('位置解析、分页和汇总必须来自同一时点', async () => {
    const change = qty => pool.query('UPDATE inventory_containers SET remaining_qty=? WHERE barcode=?', [qty, tag + 'X'])
    for (const [match, read] of [[/FROM warehouse_locations\s+WHERE \(code =/, local], [/FROM warehouse_racks r/, byRack]]) {
      await change('1.50')
      const result = await interleave(match, read, () => change('1.51'))
      assert.equal(result.summary.unitTotals.find(g => g.unit === '米').totalQty, 1.5)
      assert.equal((await read()).summary.unitTotals.find(g => g.unit === '米').totalQty, 1.51)
    }
  })
  await t.test('单位缺失保留箱数，单一单位可显示总量', async () => {
    await pool.query('UPDATE inventory_containers SET remaining_qty=? WHERE barcode=?', ['1.51', tag + 'X'])
    await pool.query('UPDATE product_items SET unit=? WHERE id IN (?)', ['件', products])
    assert.equal((await byRack()).summary.totalQty, 4.23)
    await pool.query("UPDATE product_items SET unit='' WHERE id=?", [products[1]])
    const summary = (await byRack()).summary
    assert.equal(summary.totalQty, null)
    const unknown = summary.unitTotals.find(g => g.unit == null)
    assert.deepEqual([unknown.containerCount, unknown.totalQty], [1, null])
  })
}
