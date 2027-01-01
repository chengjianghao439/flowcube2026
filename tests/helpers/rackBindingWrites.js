'use strict'

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { interleave } = require('./interleaved-read')
const { race } = require('./locationWriteRace')
const bindings = require('../../backend/src/modules/racks/rack-bindings.service')
const products = require('../../backend/src/modules/products/products.service')

async function verifyRackBindingWrites(t, pool) {
  const tag = 'RB' + randomUUID().slice(0, 7)
  const insert = async (sql, args) => Number((await pool.query(sql, args))[0].insertId)
  const wh = await insert('INSERT INTO inventory_warehouses(code,name) VALUES (?,?)', [tag, tag])
  const rack = code => insert('INSERT INTO warehouse_racks(warehouse_id,code) VALUES (?,?)', [wh, tag + code])
  const rackId = await rack('A')
  const other = await rack('B')
  const ctx = { scopeWarehouseIds: [wh], pdaWarehouseId: wh }
  const ids = []
  const item = async (article = null) => {
    const code = tag + ids.length
    const id = await insert("INSERT INTO product_items(code,name,unit,article_number) VALUES (?,?,'个',?)", [code, tag, article])
    ids.push(id)
    return { id, code }
  }
  t.after(async () => {
    await pool.query('DELETE FROM product_rack_bindings WHERE warehouse_id=?', [wh])
    await pool.query('DELETE FROM warehouse_racks WHERE warehouse_id=?', [wh])
    await pool.query('DELETE FROM inventory_containers WHERE warehouse_id=?', [wh])
    if (ids.length) await pool.query('DELETE FROM product_items WHERE id IN (?)', [ids])
    await pool.query('DELETE FROM inventory_warehouses WHERE id=?', [wh])
  })
  const bind = args => bindings.bindProductToRack({ rackId, ...args }, null, ctx)
  const rows = async id => (await pool.query(
    'SELECT id,rack_id,is_primary FROM product_rack_bindings WHERE product_id=? AND deleted_at IS NULL ORDER BY id', [id]))[0]
  const scanLookup = /barcode = \? OR code = \?/

  await t.test('第一次识别后停用商品，在锁内复查并拒绝新绑定', async () => {
    const p = await item()
    await assert.rejects(interleave(scanLookup, () => bind({ scanCode: p.code }), () =>
      pool.query('UPDATE product_items SET is_active=0 WHERE id=?', [p.id])), { code: 'PRODUCT_DISABLED' })
    assert.deepEqual(await rows(p.id), [])
  })
  await t.test('解析后主档被删除，不得基于旧快照写入', async () => {
    const p = await item()
    await assert.rejects(interleave(scanLookup, () => bind({ scanCode: p.code }), () => products.softDelete(p.id)),
      { statusCode: 404, code: 'PRODUCT_NOT_FOUND' })
    assert.deepEqual(await rows(p.id), [])
  })
  await t.test('首次查到编码后另一商品也出现相同条码，不得继续按旧结果绑定', async () => {
    const p = await item(), q = await item()
    await assert.rejects(interleave(scanLookup, () => bind({ scanCode: p.code }), () =>
      pool.query('UPDATE product_items SET barcode=? WHERE id=?', [p.code, q.id])), { statusCode: 409, code: 'PRODUCT_BARCODE_AMBIGUOUS' })
    assert.deepEqual(await rows(p.id), [])
    assert.deepEqual(await rows(q.id), [])
  })
  await t.test('同货号多规格不能取最早一件，停用规格也参与歧义判定', async () => {
    const article = tag + '-A'
    const p = await item(article), q = await item(article)
    await pool.query('UPDATE product_items SET is_active=0 WHERE id=?', [q.id])
    await assert.rejects(bind({ scanCode: article }), { statusCode: 409, code: 'PRODUCT_ARTICLE_AMBIGUOUS' })
    assert.deepEqual(await rows(p.id), [])
    await pool.query('UPDATE product_items SET article_number=NULL WHERE id=?', [q.id])
    assert.equal((await bind({ scanCode: article })).binding.productId, p.id)
  })
  await t.test('明确商品编号与扫码商品不一致时不绑定，一致时可重复扫', async () => {
    const p = await item(), q = await item()
    await assert.rejects(bind({ productId: p.id, scanCode: q.code }), { statusCode: 409, code: 'RACK_PRODUCT_MISMATCH' })
    assert.deepEqual(await rows(p.id), [])
    const first = await bind({ productId: p.id, scanCode: p.code })
    assert.equal(first.binding.productId, p.id)
    assert.equal((await bind({ scanCode: p.code })).binding.id, first.binding.id)
  })
  await t.test('PDA 持有箱码共享锁到写完绑定，正在移交的箱码不得继续绑定', async () => {
    const p = await item()
    const barcode = 'I90' + p.id
    const box = await insert('INSERT INTO inventory_containers(barcode,product_id,warehouse_id,status,remaining_qty) VALUES (?,?,?,1,1)', [barcode, p.id, wh])
    const blocked = await race(pool, /FROM inventory_containers c/, () => bind({ scanCode: barcode.toLowerCase() }),
      'SELECT id FROM inventory_containers WHERE id=? FOR UPDATE NOWAIT', box,
      () => pool.query('UPDATE inventory_containers SET status=3 WHERE id=?', [box]))
    assert.equal(blocked, true)
    const writer = await pool.getConnection()
    try {
      await writer.beginTransaction()
      await writer.query('UPDATE inventory_containers SET status=3 WHERE id=?', [box])
      await assert.rejects(bind({ scanCode: barcode, rackId: other }), { statusCode: 409, code: 'BINDING_CONTAINER_BUSY' })
    } finally {
      await writer.rollback()
      writer.release()
    }
    assert.equal((await rows(p.id)).length, 1)
  })
  await t.test('回读目标清单出错，新增绑定和主位切换一起回滚', async () => {
    const p = await item()
    const first = await bind({ productId: p.id })
    await assert.rejects(interleave(/ORDER BY \(b.location_id IS NULL\)/,
      () => bind({ productId: p.id, rackId: other, setAsPrimary: true }),
      async () => { throw new Error('合成目标清单中断') }), /合成目标清单中断/)
    assert.deepEqual(await rows(p.id), [{ id: first.binding.id, rack_id: rackId, is_primary: 1 }])
  })
  await t.test('商品首次命中到锁定之间已由另一设备绑定，回执不得读成空值', async () => {
    const p = await item()
    let first
    const replay = await interleave(scanLookup, () => bind({ scanCode: p.code }), async () => {
      first = await bind({ productId: p.id })
    })
    assert.equal(replay.alreadyBound, true)
    assert.deepEqual(replay.binding, first.binding)
    assert.equal((await rows(p.id)).length, 1)
  })
  await t.test('并发首次扫码同一商品和货架，一条主位且两次均返回对应清单', async () => {
    const p = await item()
    const results = await Promise.all([bind({ scanCode: p.code }), bind({ scanCode: p.code })])
    assert.equal((await rows(p.id)).length, 1)
    assert.equal(results.filter(r => r.alreadyBound).length, 1)
    for (const result of results) {
      assert.equal(result.binding.id, results[0].binding.id)
      assert.equal(result.binding.isPrimary, true)
      assert.deepEqual(result.targetBindings.filter(b => b.productId === p.id), [result.binding])
    }
  })
}

module.exports = { verifyRackBindingWrites }
