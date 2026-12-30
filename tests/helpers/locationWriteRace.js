'use strict'

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { interleave } = require('./interleaved-read')
const locations = require('../../backend/src/modules/locations/locations.service')
const inventory = require('../../backend/src/modules/inventory/inventory.service')
const bindings = require('../../backend/src/modules/racks/rack-bindings.service')

// 删除已查完引用但尚未写入。让第二个连接以真实作业的共享锁探测，
// 若可以取得锁则实际提交移库或绑定，旧实现会留下指向已删库位的实物或绑定。
async function race(pool, match, remove, lockingRead, id, write) {
  let blocked = false
  await interleave(match, remove, async () => {
    const other = await pool.getConnection()
    try {
      await other.beginTransaction()
      const [rows] = await other.query(lockingRead, [id])
      assert.equal(rows.length, 1)
    } catch (e) {
      if (e.code !== 'ER_LOCK_NOWAIT') throw e
      blocked = true
    } finally {
      await other.rollback()
      other.release()
    }
    if (!blocked) await write()
  })
  return blocked
}

async function verifyLocationWrites(t, pool) {
  const tag = 'L' + randomUUID().slice(0, 8)
  const insert = async (sql, args) => Number((await pool.query(sql, args))[0].insertId)
  const makeWh = suffix => insert('INSERT INTO inventory_warehouses(code,name) VALUES (?,?)', [tag + suffix, tag])
  const a = await makeWh('A'), b = await makeWh('B')
  const productId = await insert("INSERT INTO product_items(code,name,unit) VALUES (?,?,'件')", [tag, tag])
  const container = await insert('INSERT INTO inventory_containers(barcode,product_id,warehouse_id,status,remaining_qty) VALUES (?,?,?,1,1)', [tag, productId, a])
  const rackId = await insert("INSERT INTO warehouse_racks(warehouse_id,code,barcode) VALUES (?,'01',?)", [a, tag])
  const ctx = { scopeWarehouseIds: [a], pdaWarehouseId: a }
  const rows = [a, b]
  t.after(async () => {
    await pool.query('DELETE FROM product_rack_bindings WHERE product_id=?', [productId])
    await pool.query('DELETE FROM inventory_containers WHERE id=?', [container])
    await pool.query('DELETE FROM warehouse_locations WHERE warehouse_id IN (?)', [rows])
    await pool.query('DELETE FROM warehouse_racks WHERE id=?', [rackId])
    await pool.query('DELETE FROM product_items WHERE id=?', [productId])
    await pool.query('DELETE FROM inventory_warehouses WHERE id IN (?)', [rows])
  })
  const fields = { warehouseId: a, zone: tag.slice(0, 8), aisle: '01', rack: '01', level: '01' }
  const create = position => locations.create({ ...fields, position }, [a])
  const move = id => inventory.assignContainerLocation(container, id, [a], a)
  const bind = locationId => bindings.bindProductToRack({ rackId, locationId, productId }, null, ctx)
  const duringDelete = (id, write) => race(pool, /FROM product_rack_bindings/, () => locations.softDelete(id, [a]),
    'SELECT id FROM warehouse_locations WHERE id=? AND deleted_at IS NULL FOR SHARE NOWAIT', id, write)
  const position = async () => (await pool.query(
    'SELECT location_id, remaining_qty, warehouse_id FROM inventory_containers WHERE id=?', [container]))[0][0]

  await t.test('删除先核完引用时移库必须等候，删除提交后不能落到旧库位', async () => {
    const loc = await create('01')
    const blocked = await duringDelete(loc.id, () => move(loc.id))
    const row = await position()
    assert.equal(row.location_id, null, '删除后仍有库存条码指向该库位')
    assert.equal(blocked, true)
    assert.equal(Number(row.remaining_qty), 1)
    assert.equal(row.warehouse_id, a)
    await assert.rejects(move(loc.id), { statusCode: 404 })
    await assert.rejects(locations.softDelete(loc.id, [a]), { statusCode: 404 })
  })
  await t.test('删除先核完引用时 PDA 不得在已删库位留下商品绑定', async () => {
    const loc = await create('02')
    const blocked = await duringDelete(loc.id, () => bind(loc.id))
    const [[row]] = await pool.query('SELECT COUNT(*) n FROM product_rack_bindings WHERE location_id=? AND deleted_at IS NULL', [loc.id])
    assert.equal(Number(row.n), 0, '删除后仍有活跃商品绑定')
    assert.equal(blocked, true)
    await assert.rejects(bind(loc.id), { statusCode: 404 })
  })
  await t.test('通过仓库权限检查后不能被换仓，再由原仓人员删除', async () => {
    const loc = await create('03')
    const blocked = await duringDelete(loc.id, () => locations.update(loc.id, { ...fields, warehouseId: b, position: '03' }, rows))
    const [[row]] = await pool.query('SELECT warehouse_id, deleted_at FROM warehouse_locations WHERE id=?', [loc.id])
    assert.equal(row.warehouse_id, a, '删除越过了原仓授权范围')
    assert.ok(row.deleted_at)
    assert.equal(blocked, true)
  })
  await t.test('已绑定的库位可改名称，换仓和换架必须先由 PDA 解除绑定', async () => {
    const loc = await create('04')
    const { binding } = await bind(loc.id)
    const edit = changes => locations.update(loc.id, { ...fields, position: '04', ...changes }, rows)
    assert.equal((await edit({ name: '允许改名' })).name, '允许改名')
    await assert.rejects(edit({ warehouseId: b }), { code: 'LOCATION_HAS_BINDINGS', statusCode: 409 })
    await assert.rejects(edit({ rack: '02' }), { code: 'LOCATION_HAS_BINDINGS', statusCode: 409 })
    await assert.rejects(locations.softDelete(loc.id, [a]), { statusCode: 400 })
    await bindings.unbindProduct(binding.id, null, ctx)
    assert.equal((await edit({ warehouseId: b })).warehouseId, b)
    await assert.rejects(locations.softDelete(loc.id, [a]), { statusCode: 403 })
    await locations.softDelete(loc.id, [b])
  })
  await t.test('新增响应和编码冲突出自同次写入，软删后可以用新条码重建', async () => {
    const loc = await create('06')
    assert.ok(loc.barcode)
    assert.equal(loc.warehouseId, a)
    await assert.rejects(locations.create({ ...fields, position: '06', warehouseId: b }, [b]),
      { statusCode: 400, code: 'LOCATION_CODE_CONFLICT' })
    await locations.softDelete(loc.id, [a])
    const rebuilt = await create('06')
    assert.equal(rebuilt.code, loc.code)
    assert.notEqual(rebuilt.id, loc.id)
    assert.notEqual(rebuilt.barcode, loc.barcode)
  })
  await t.test('库位新增或修改完成前在同一连接核实回包，读取失败整笔回滚', async () => {
    const failRead = async action => {
      await assert.rejects(interleave(/SELECT wl\.\*, iw\.name AS warehouse_name/, action, async () => {
        throw new Error('合成回包中断')
      }), /合成回包中断/)
    }
    await failRead(() => create('07'))
    const [[unexpected]] = await pool.query("SELECT id FROM warehouse_locations WHERE warehouse_id=? AND position='07'", [a])
    assert.equal(unexpected, undefined, '申请报错时不能留下已建好的库位')
    const loc = await create('08')
    await failRead(() => locations.update(loc.id, { ...fields, position: '08', name: '不应生效' }, [a]))
    assert.equal((await locations.findById(loc.id, [a])).name, loc.name)
  })
  await t.test('同一库位编码并发创建只有一笔成功，失败方返回可识别的编码冲突', async () => {
    const pair = await Promise.allSettled([create('09'), create('09')])
    assert.equal(pair.filter(r => r.status === 'fulfilled').length, 1)
    assert.equal(pair.find(r => r.status === 'rejected').reason.code, 'LOCATION_CODE_CONFLICT')
    const loc = pair.find(r => r.status === 'fulfilled').value
    assert.match(loc.barcode, /^R[0-9]+$/)
    assert.equal((await locations.findById(loc.id, [a])).barcode, loc.barcode)
  })
  await t.test('移库已经提交时拒绝删除，清空和软删条码仍受原有引用保护', async () => {
    const loc = await create('05')
    await move(loc.id)
    await assert.rejects(locations.softDelete(loc.id, [a]), { statusCode: 409 })
    assert.equal((await position()).location_id, loc.id)
    await pool.query('UPDATE inventory_containers SET status=2, remaining_qty=0, deleted_at=NOW() WHERE id=?', [container])
    await assert.rejects(locations.softDelete(loc.id, [a]), { statusCode: 409 })
    assert.equal((await locations.findById(loc.id, [a])).id, loc.id)
  })
}

module.exports = { verifyLocationWrites, race }
