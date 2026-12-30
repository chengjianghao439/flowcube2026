'use strict'

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { interleave } = require('./interleaved-read')
const bindings = require('../../backend/src/modules/racks/rack-bindings.service')

async function verifyPrimarySelection(t, pool) {
  const tag = 'PS' + randomUUID().slice(0, 6)
  const insert = async (sql, args) => Number((await pool.query(sql, args))[0].insertId)
  const wh = code => insert('INSERT INTO inventory_warehouses(code,name) VALUES (?,?)', [tag + code, tag])
  const a = await wh('A'), b = await wh('B')
  const ctx = { scopeWarehouseIds: [a], pdaWarehouseId: a }
  const ids = []
  const product = async () => {
    const id = await insert("INSERT INTO product_items(code,name,unit) VALUES (?,?,'个')", [tag + ids.length, tag])
    ids.push(id)
    return id
  }
  const rack = (code, warehouse = a, status = 1) => insert(
    'INSERT INTO warehouse_racks(warehouse_id,code,status) VALUES (?,?,?)', [warehouse, tag + code, status])
  const home = await rack('A'), backup = await rack('B'), third = await rack('C')
  const disabled = await rack('D', a, 2), foreign = await rack('A', b)
  const loc = (suffix, code, status = 1) => insert('INSERT INTO warehouse_locations(warehouse_id,code,rack,status) VALUES (?,?,?,?)',
    [a, tag + suffix, tag + code, status])
  const inactiveLoc = await loc('1', 'B', 2), moved = await loc('2', 'C')
  t.after(async () => {
    await pool.query('DELETE FROM product_rack_bindings WHERE warehouse_id IN (?)', [[a, b]])
    await pool.query('DELETE FROM warehouse_locations WHERE warehouse_id IN (?)', [[a, b]])
    await pool.query('DELETE FROM warehouse_racks WHERE warehouse_id IN (?)', [[a, b]])
    if (ids.length) await pool.query('DELETE FROM product_items WHERE id IN (?)', [ids])
    await pool.query('DELETE FROM inventory_warehouses WHERE id IN (?)', [[a, b]])
  })
  const link = (pid, rackId, locationId = null, primary = false) => insert(
    'INSERT INTO product_rack_bindings(warehouse_id,product_id,rack_id,location_id,is_primary) VALUES (?,?,?,?,?)', [a, pid, rackId, locationId, primary])
  const primary = async pid => (await pool.query(
    'SELECT id FROM product_rack_bindings WHERE warehouse_id=? AND product_id=? AND deleted_at IS NULL AND is_primary=1', [a, pid]))[0].map(r => r.id)
  const promote = id => bindings.setPrimaryBinding(id, null, ctx)
  const remove = id => bindings.unbindProduct(id, null, ctx)

  await t.test('手动切主位时不能选择停用货架、异仓货架、停用库位或错架库位', async () => {
    const pid = await product(), first = await link(pid, home, null, true)
    for (const [rackId, locId] of [[disabled], [foreign], [backup, inactiveLoc], [backup, moved]]) {
      const id = await link(pid, rackId, locId)
      await assert.rejects(promote(id), { statusCode: 409, code: 'RACK_PRIMARY_UNAVAILABLE' })
      assert.deepEqual(await primary(pid), [first])
    }
    const valid = await link(pid, third)
    const response = await promote(valid)
    assert.equal(response.id, valid)
    assert.equal(response.isPrimary, true)
    assert.deepEqual(await primary(pid), [valid])
    assert.equal((await promote(valid)).id, valid)
  })
  await t.test('解绑主位跳过所有不可用位置，选择最早有效备选', async () => {
    const pid = await product(), first = await link(pid, home, null, true)
    await link(pid, disabled)
    await link(pid, foreign)
    await link(pid, backup, inactiveLoc)
    await link(pid, backup, moved)
    const valid = await link(pid, third)
    await link(pid, backup)
    assert.equal((await remove(first)).promotedBindingId, valid)
    assert.deepEqual(await primary(pid), [valid])
  })
  await t.test('备选全部失效可正常解绑，下一次新增有效绑定自动成为主位', async () => {
    const pid = await product(), first = await link(pid, home, null, true)
    const other = await link(pid, disabled)
    assert.equal((await remove(first)).promotedBindingId, null)
    assert.deepEqual(await primary(pid), [])
    const result = await bindings.bindProductToRack({ productId: pid, rackId: third }, null, ctx)
    assert.equal(result.binding.isPrimary, true)
    assert.deepEqual(await primary(pid), [result.binding.id])
    assert.equal((await remove(other)).promotedBindingId, null)
  })
  await t.test('设备确定目标后货架被停用，拒绝旧选择且原主位不变', async () => {
    const pid = await product(), first = await link(pid, home, null, true)
    const target = await link(pid, backup)
    try {
      await assert.rejects(interleave(/FROM product_rack_bindings WHERE id = \?/, () => promote(target), () =>
        pool.query('UPDATE warehouse_racks SET status=2 WHERE id=?', [backup])), { code: 'RACK_PRIMARY_UNAVAILABLE' })
      assert.deepEqual(await primary(pid), [first])
    } finally { await pool.query('UPDATE warehouse_racks SET status=1 WHERE id=?', [backup]) }
  })
  await t.test('备选正被修改时不抢位、不跳过，原解绑事务一起回滚', async () => {
    const pid = await product(), first = await link(pid, home, null, true)
    const next = await link(pid, backup)
    await link(pid, third)
    const writer = await pool.getConnection()
    try {
      await writer.beginTransaction()
      await writer.query('UPDATE warehouse_racks SET status=2 WHERE id=?', [backup])
      await assert.rejects(remove(first), { statusCode: 409, code: 'RACK_PRIMARY_BUSY' })
      assert.deepEqual(await primary(pid), [first])
    } finally {
      await writer.rollback()
      writer.release()
    }
    assert.equal((await remove(first)).promotedBindingId, next)
  })
  await t.test('其他设备先完成主位切换，后到请求返回数据库当前的主位标记', async () => {
    const pid = await product()
    await link(pid, home, null, true)
    const target = await link(pid, backup)
    const after = await interleave(/FROM product_rack_bindings WHERE id = \?/, () => promote(target), () => promote(target))
    assert.equal(after.isPrimary, true)
    assert.deepEqual(await primary(pid), [target])
    for (const action of [bindings.setPrimaryBinding, bindings.unbindProduct]) {
      await assert.rejects(action(target, null, { scopeWarehouseIds: [a, b], pdaWarehouseId: b }), { statusCode: 403 })
      await assert.rejects(action(target, null, { scopeWarehouseIds: [], pdaWarehouseId: a }), { statusCode: 403 })
    }
    assert.deepEqual(await primary(pid), [target])
  })
}

module.exports = { verifyPrimarySelection }
