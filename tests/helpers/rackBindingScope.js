'use strict'

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { interleave } = require('./interleaved-read')
const bindings = require('../../backend/src/modules/racks/rack-bindings.service')
const { getPutawaySuggestion } = require('../../backend/src/modules/inbound-tasks/inbound-tasks.suggestion')

async function verifyRackBindingScope(t, pool) {
  const tag = 'SC' + randomUUID().slice(0, 7)
  const insert = async (sql, args) => Number((await pool.query(sql, args))[0].insertId)
  const warehouse = code => insert('INSERT INTO inventory_warehouses(code,name) VALUES (?,?)', [tag + code, tag])
  const a = await warehouse('A'), b = await warehouse('B')
  const rack = wh => insert('INSERT INTO warehouse_racks(warehouse_id,code) VALUES (?,?)', [wh, tag])
  const aRack = await rack(a), bRack = await rack(b)
  const loc = (wh, suffix, code) => insert('INSERT INTO warehouse_locations(warehouse_id,code,rack) VALUES (?,?,?)', [wh, tag + suffix, code])
  const aLoc = await loc(a, 'A', tag), bLoc = await loc(b, 'B', tag)
  const moved = await loc(a, 'C', tag + 'X')
  const task = await insert('INSERT INTO inbound_tasks(warehouse_id,task_no,status) VALUES (?,?,3)', [a, tag])
  const products = []
  const product = async () => {
    const id = await insert("INSERT INTO product_items(code,name,unit) VALUES (?,?,'个')", [tag + products.length, tag])
    products.push(id)
    return id
  }
  const box = (pid, wh = a, status = 4, location = null) => insert(
    'INSERT INTO inventory_containers(barcode,product_id,warehouse_id,status,remaining_qty,inbound_task_id,location_id) VALUES (?,?,?,?,1,?,?)',
    [tag + pid + '-' + status, pid, wh, status, task, location])
  const link = (pid, rackId, locationId) => insert(
    'INSERT INTO product_rack_bindings(warehouse_id,product_id,rack_id,location_id,is_primary) VALUES (?,?,?,?,1)', [a, pid, rackId, locationId])
  const ctx = { scopeWarehouseIds: [a], pdaWarehouseId: a }
  const suggest = id => getPutawaySuggestion(task, id, [a])
  t.after(async () => {
    await pool.query('DELETE FROM product_rack_bindings WHERE warehouse_id IN (?)', [[a, b]])
    await pool.query('DELETE FROM inventory_containers WHERE inbound_task_id=?', [task])
    await pool.query('DELETE FROM inbound_tasks WHERE id=?', [task])
    await pool.query('DELETE FROM warehouse_locations WHERE warehouse_id IN (?)', [[a, b]])
    await pool.query('DELETE FROM warehouse_racks WHERE warehouse_id IN (?)', [[a, b]])
    if (products.length) await pool.query('DELETE FROM product_items WHERE id IN (?)', [products])
    await pool.query('DELETE FROM inventory_warehouses WHERE id IN (?)', [[a, b]])
  })

  await t.test('整架错仓、库位错仓和改挂其他货架都不出现在找货和绑定清单', async () => {
    const ids = [await product(), await product(), await product()]
    await link(ids[0], bRack, null)
    await link(ids[1], aRack, bLoc)
    await link(ids[2], aRack, moved)
    assert.deepEqual(await bindings.listBindings(ctx), [])
    assert.equal((await bindings.loadProductBindingsMap(pool, ids, [a])).size, 0)
    assert.deepEqual((await bindings.resolveTarget(tag, ctx)).bindings, [])
  })
  await t.test('不能将错仓的库位或同名货架当作直接推荐或整架推荐', async () => {
    for (const [rackId, locationId] of [[aRack, bLoc], [bRack, null], [aRack, moved]]) {
      const id = await product()
      await link(id, rackId, locationId)
      const data = await suggest(await box(id))
      assert.deepEqual(data.boundRacks, [])
      assert.equal(data.strategy, 'empty_location')
      assert.ok(data.suggestions.every(row => row.locationId !== bLoc))
    }
  })
  await t.test('同商品在库箱的历史库位错仓，不能把对方库位带入本仓推荐', async () => {
    const pid = await product()
    await box(pid, a, 1, bLoc)
    const data = await suggest(await box(pid))
    assert.equal(data.strategy, 'empty_location')
    assert.ok(data.suggestions.length)
    assert.ok(data.suggestions.every(row => row.locationId !== bLoc))
  })
  await t.test('上架建议和上架执行都拒绝已调走、调拨中和非待上架的箱码', async () => {
    const id = await box(await product(), b)
    await assert.rejects(suggest(id), { statusCode: 403 })
    await assert.rejects(getPutawaySuggestion(task, id, [a, b]), { code: 'INBOUND_TASK_CONTAINER_MOVED_AWAY' })
    await pool.query('UPDATE inventory_containers SET warehouse_id=?,transfer_order_id=1 WHERE id=?', [a, id])
    await assert.rejects(suggest(id), { code: 'INBOUND_TASK_CONTAINER_IN_TRANSIT' })
    await pool.query('UPDATE inventory_containers SET transfer_order_id=NULL,status=1 WHERE id=?', [id])
    await assert.rejects(suggest(id), { statusCode: 400 })
  })
  await t.test('收货已结束的任务不再提供待上架推荐', async () => {
    const id = await box(await product())
    await pool.query('UPDATE inbound_tasks SET status=4 WHERE id=?', [task])
    try { await assert.rejects(suggest(id), { statusCode: 400 }) }
    finally { await pool.query('UPDATE inbound_tasks SET status=3 WHERE id=?', [task]) }
  })
  await t.test('同仓有效定向和同商品聚集仍按顺序推荐，库位停用后不再用于上架', async () => {
    const pid = await product(), id = await box(pid)
    const direct = await link(pid, aRack, aLoc)
    await box(pid, a, 1, moved)
    const data = await suggest(id)
    assert.equal(data.strategy, 'bound_location')
    assert.equal(data.suggestions[0].locationId, aLoc)
    assert.equal((await bindings.listBindings({ productId: pid, ...ctx }))[0].id, direct)
    await pool.query('UPDATE warehouse_locations SET status=2 WHERE id=?', [aLoc])
    try {
      const backup = await suggest(id)
      assert.equal(backup.strategy, 'same_product')
      assert.equal(backup.suggestions[0].locationId, moved)
    } finally { await pool.query('UPDATE warehouse_locations SET status=1 WHERE id=?', [aLoc]) }
  })
  await t.test('查完货架后另一设备才建的绑定，只在下一次扫描中可见', async () => {
    const pid = await product()
    const before = await interleave(/FROM warehouse_racks r/, () => bindings.resolveTarget(tag, ctx), () => link(pid, aRack, null))
    assert.equal(before.bindings.some(row => row.productId === pid), false)
    const after = await bindings.resolveTarget(tag, ctx)
    assert.equal(after.bindings.filter(row => row.productId === pid).length, 1)
  })
  await t.test('建议读取容器后发生新绑定，本次与下一次各自取完整版本', async () => {
    const pid = await product(), id = await box(pid)
    const before = await interleave(/FROM inventory_containers WHERE id/, () => suggest(id), () => link(pid, aRack, aLoc))
    assert.equal(before.strategy, 'empty_location')
    const after = await suggest(id)
    assert.equal(after.strategy, 'bound_location')
    assert.equal(after.suggestions[0].locationId, aLoc)
  })
}

module.exports = { verifyRackBindingScope }
