'use strict'

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { race } = require('./locationWriteRace')
const { interleave } = require('./interleaved-read')
const locations = require('../../backend/src/modules/locations/locations.service')
const racks = require('../../backend/src/modules/racks/racks.service')
const bindings = require('../../backend/src/modules/racks/rack-bindings.service')

async function verifyRackWrites(t, pool) {
  const tag = 'R' + randomUUID().slice(0, 7)
  const insert = async (sql, args) => Number((await pool.query(sql, args))[0].insertId)
  const wh = await insert('INSERT INTO inventory_warehouses(code,name) VALUES (?,?)', [tag, tag])
  const productId = await insert("INSERT INTO product_items(code,name,unit) VALUES (?,?,'件')", [tag, tag])
  t.after(async () => {
    await pool.query('DELETE FROM product_rack_bindings WHERE product_id=?', [productId])
    await pool.query('DELETE FROM warehouse_locations WHERE warehouse_id=?', [wh])
    await pool.query('DELETE FROM warehouse_racks WHERE warehouse_id=?', [wh])
    await pool.query('DELETE FROM product_items WHERE id=?', [productId])
    await pool.query('DELETE FROM inventory_warehouses WHERE id=?', [wh])
  })
  const create = code => racks.create({ warehouseId: wh, code }, [wh])
  const fields = (rack, position) => ({ warehouseId: wh, zone: tag, aisle: '01', level: '01', rack, position })
  const bind = rackId => bindings.bindProductToRack({ rackId, productId }, null, { scopeWarehouseIds: [wh], pdaWarehouseId: wh })
  const locked = 'SELECT id FROM warehouse_racks WHERE id=? AND deleted_at IS NULL FOR UPDATE NOWAIT'

  await t.test('核完引用到删除提交之间，PDA 不得再写入整架绑定', async () => {
    const { id } = await create('01')
    const blocked = await race(pool, /FROM product_rack_bindings/, () => racks.softDelete(id, [wh]),
      'SELECT id FROM warehouse_racks WHERE id=? AND deleted_at IS NULL FOR SHARE NOWAIT', id, () => bind(id))
    const [[row]] = await pool.query('SELECT COUNT(*) n FROM product_rack_bindings WHERE rack_id=? AND deleted_at IS NULL', [id])
    assert.equal(Number(row.n), 0, '已删货架仍有商品绑定')
    assert.equal(blocked, true)
    await assert.rejects(bind(id), { statusCode: 404 })
    await assert.rejects(racks.softDelete(id, [wh]), { statusCode: 404 })
  })
  await t.test('库位新增完成前，货架不可被另一连接删除', async () => {
    const { id } = await create('02')
    const blocked = await race(pool, /INSERT INTO warehouse_locations/, () => locations.create(fields('2', '02'), [wh]),
      locked, id, () => racks.softDelete(id, [wh]))
    assert.equal(blocked, true)
    await assert.rejects(racks.softDelete(id, [wh]), { statusCode: 400 })
  })
  await t.test('兼容无主档的旧式货架文本，改挂已登记的货架时先锁新货架', async () => {
    const { id } = await create('03')
    const prev = await locations.create(fields('OLD', '03'), [wh])
    const blocked = await race(pool, /UPDATE warehouse_locations SET warehouse_id/, () => locations.update(prev.id, fields('03', '03'), [wh]),
      locked, id, () => racks.update(id, { code: 'MOVED' }, [wh]))
    assert.equal(blocked, true)
    assert.equal((await locations.findById(prev.id, [wh])).rack, '03')
  })
  await t.test('有库位的货架可以修改名称，不能改码使库位断开', async () => {
    const { id } = await create('04')
    const loc = await locations.create(fields('04', '04'), [wh])
    assert.equal((await racks.update(id, { code: '04', name: tag }, [wh])).name, tag)
    await assert.rejects(racks.update(id, { code: 'N4' }, [wh]), { statusCode: 409, code: 'RACK_HAS_LOCATIONS' })
    assert.equal((await racks.findById(id, [wh])).code, '04')
    await locations.softDelete(loc.id, [wh])
    assert.equal((await racks.update(id, { code: 'N4' }, [wh])).code, 'N4')
  })
  await t.test('建库位时原货架被删后同码重建，拒绝静默绑定新对象', async () => {
    const { id } = await create('05')
    await assert.rejects(interleave(/SELECT id FROM warehouse_racks WHERE warehouse_id/, () => locations.create(fields('05', '05'), [wh]), async () => {
      await racks.softDelete(id, [wh])
      assert.notEqual((await create('05')).id, id)
    }), { statusCode: 409, code: 'LOCATION_RACK_CHANGED' })
    const [[row]] = await pool.query("SELECT id FROM warehouse_locations WHERE warehouse_id=? AND rack='05'", [wh])
    assert.equal(row, undefined)
  })
  await t.test('并发同仓同码只生成一张货架条码，空白更新或新增均拒绝', async () => {
    const pair = await Promise.allSettled([create('06'), create('06')])
    assert.equal(pair.filter(r => r.status === 'fulfilled').length, 1)
    const winner = pair.find(r => r.status === 'fulfilled').value
    assert.match(winner.barcode, /^H[0-9]+$/)
    assert.equal(pair.find(r => r.status === 'rejected').reason.code, 'RACK_CODE_CONFLICT')
    await assert.rejects(racks.update(winner.id, { code: '   ' }, [wh]), { statusCode: 400 })
    await assert.rejects(create('   '), { statusCode: 400 })
    await assert.rejects(racks.update(winner.id, { code: '04' }, []), { statusCode: 403 })
    assert.equal((await racks.findById(winner.id, [wh])).code, '06')
  })
  await t.test('货架回读失败不留已写入的货架和条码', async () => {
    await assert.rejects(interleave(/SELECT r\.\*, w\.name AS warehouse_name/, () => create('07'), async () => {
      throw new Error('合成货架回读中断')
    }), /合成货架回读中断/)
    const [[row]] = await pool.query("SELECT id FROM warehouse_racks WHERE warehouse_id=? AND code='07'", [wh])
    assert.equal(row, undefined, '创建报错不应实际写入新货架')
  })
  await t.test('实际存在整架商品绑定时保持删除保护', async () => {
    const { id } = await create('08')
    await bind(id)
    await assert.rejects(racks.softDelete(id, [wh]), { statusCode: 400 })
    assert.equal((await racks.findById(id, [wh])).code, '08')
  })
}

module.exports = { verifyRackWrites }
