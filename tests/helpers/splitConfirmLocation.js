'use strict'

const assert = require('node:assert/strict')
const { confirmSplitContainer } = require('../../backend/src/engine/containerEngine')
const { withTransaction } = require('../../backend/src/utils/tx')
const { interleave } = require('./interleaved-read')

module.exports = async function splitConfirmLocation({ t, pool, insert, a, b, other, same, tag }) {
  const productId = await insert("INSERT INTO product_items(code,name,unit,allow_decimal_qty) VALUES (?,?,'米',1)", [tag + 'SC', tag])
  const available = await insert('INSERT INTO warehouse_locations(warehouse_id,code) VALUES (?,?)', [a, tag + 'NEW'])
  const deleted = await insert('INSERT INTO warehouse_locations(warehouse_id,code,deleted_at) VALUES (?,?,NOW())', [a, tag + 'GONE'])
  const boxes = []
  const make = async (locationId, status = 4) => {
    const barcode = 'I' + tag + 'SC' + (boxes.length + 1)
    const id = await insert(
      `INSERT INTO inventory_containers(barcode,warehouse_id,product_id,status,initial_qty,remaining_qty,location_id,source_type,unit)
       VALUES (?,?,?,?,1.25,1.25,?,'container_split','米')`, [barcode, a, productId, status, locationId],
    )
    boxes.push(id)
    return { barcode, id }
  }
  const confirm = (barcode, locationId, evidence = {}) => withTransaction(conn =>
    confirmSplitContainer(conn, { barcode, locationId, ...evidence, scopeWarehouseIds: [a, b], pdaWarehouseId: a }), { pool })
  const state = async id => {
    const [[row]] = await pool.query('SELECT status,location_id FROM inventory_containers WHERE id=?', [id])
    return [row.status, row.location_id]
  }
  const cached = async () => {
    const [[stock]] = await pool.query('SELECT quantity FROM inventory_stock WHERE product_id=? AND warehouse_id=?', [productId, a])
    return Number(stock?.quantity ?? 0)
  }
  try {
    await t.test('待确认条码继承错仓或已删库位时不得转为在库', async () => {
      for (const location of [other, deleted]) {
        const item = await make(location)
        const before = await cached()
        await assert.rejects(confirm(item.barcode), e => e.statusCode === 409 && e.code === 'SPLIT_LOCATION_CHANGED')
        assert.deepEqual(await state(item.id), [4, location])
        assert.equal(await cached(), before)
      }
    })
    await t.test('实际库位已失效时同仓有效目标可替换，重扫不会改位或重复入库', async () => {
      const box = await make(other)
      await assert.rejects(confirm(box.barcode, other), e => e.statusCode === 400)
      await assert.rejects(confirm(box.barcode, deleted), e => e.statusCode === 404)
      const first = await confirm(box.barcode.toLowerCase(), available)
      assert.deepEqual([first.alreadyConfirmed, first.locationId, first.locationCode], [false, available, tag + 'NEW'])
      assert.deepEqual(await state(box.id), [1, available])
      const after = await cached()
      const replay = await confirm(box.barcode)
      assert.deepEqual([replay.alreadyConfirmed, replay.locationId, replay.locationCode], [true, available, tag + 'NEW'])
      assert.equal(await cached(), after)
    })
    await t.test('等锁期间本仓库位改名，新生效回执使用实际锁定的库位编码', async () => {
      const box = await make(available)
      const first = await interleave(/FROM inventory_containers\s+WHERE [^\n]*barcode/i,
        () => confirm(box.barcode),
        () => pool.query('UPDATE warehouse_locations SET code=? WHERE id=?', [tag + 'MOVE', available]))
      assert.deepEqual([first.alreadyConfirmed, first.locationId, first.locationCode], [false, available, tag + 'MOVE'])
    })
    await t.test('同一码并发首次确认仅激活一次，未指定库位可继续无库位', async () => {
      const box = await make(null)
      const before = await cached()
      const pair = await Promise.all([confirm(box.barcode), confirm(box.barcode)])
      assert.deepEqual(pair.map(r => r.alreadyConfirmed).sort(), [false, true])
      assert.deepEqual(pair.map(r => r.locationId), [null, null])
      assert.equal(await cached(), before + 1.25)
    })
    await t.test('初查和维度锁之间条码已重编，原扫描不能使另一码生效', async () => {
      const box = await make(available)
      const before = await cached()
      await interleave(/FROM inventory_containers\s+WHERE [^\n]*barcode/i,
        () => assert.rejects(confirm(box.barcode), e => e.code === 'BARCODE_UNRECOGNIZED' || e.statusCode === 409),
        () => pool.query('UPDATE inventory_containers SET barcode=? WHERE id=?', ['IX' + box.barcode, box.id]))
      assert.deepEqual(await state(box.id), [4, available])
      assert.equal(await cached(), before)
    })
    await t.test('新码只能忽略英文字母大小写，不以排序规则等价的其他字符替代', async () => {
      const box = await make(available)
      await assert.rejects(confirm('Í' + box.barcode.slice(1)), e => e.code === 'BARCODE_UNRECOGNIZED')
      assert.deepEqual(await state(box.id), [4, available])
    })
    await t.test('锁后检查原清单中的容器、商品与数量，任一变化都不得先入库再由前端报错', async () => {
      const box = await make(available)
      const before = await cached()
      const reference = { containerId: box.id, productId, qty: 1.25 }
      for (const delta of [{ containerId: box.id + 1 }, { productId: productId + 1 }, { qty: 1.24 }]) {
        await assert.rejects(confirm(box.barcode, null, { expectedContainer: { ...reference, ...delta } }),
          e => e.statusCode === 409 && e.code === 'SPLIT_CONTAINER_CHANGED')
      }
      await interleave(/FROM inventory_containers\s+WHERE [^\n]*barcode/i,
        () => assert.rejects(confirm(box.barcode, null, { expectedContainer: reference }),
          e => e.code === 'SPLIT_CONTAINER_CHANGED'),
        () => pool.query('UPDATE inventory_containers SET remaining_qty=1.24 WHERE id=?', [box.id]))
      assert.deepEqual(await state(box.id), [4, available])
      assert.equal(await cached(), before)
      const current = { ...reference, qty: 1.24 }
      const result = await confirm(box.barcode, null, { expectedContainer: current })
      assert.deepEqual([result.alreadyConfirmed, result.stockAfter], [false, before + 1.24])
      const replay = await confirm(box.barcode, null, { expectedContainer: reference })
      assert.deepEqual([replay.alreadyConfirmed, replay.qty], [true, 1.24])
      await assert.rejects(confirm(box.barcode, null, { expectedContainer: { containerId: box.id + 1 } }),
        e => e.code === 'SPLIT_CONTAINER_CHANGED')
      assert.equal(await cached(), result.stockAfter)
    })
    await t.test('零余量拆合新码不能按正常箱码激活', async () => {
      const box = await make(available)
      const before = await cached()
      await pool.query('UPDATE inventory_containers SET remaining_qty=0 WHERE id=?', [box.id])
      await assert.rejects(confirm(box.barcode), e => e.statusCode === 409 && e.code === 'SPLIT_QUANTITY_INVALID')
      assert.deepEqual(await state(box.id), [4, available])
      assert.equal(await cached(), before)
    })
    await t.test('整数商品不能因不同容器的小数余量合计恰为整数就确认其中一箱', async () => {
      const box = await make(available)
      const before = await cached()
      const prior = await make(null, 1)
      const offset = (100 - (Math.round(before * 100) + 125) % 100) || 100
      await pool.query('UPDATE inventory_containers SET remaining_qty=? WHERE id=?', [offset / 100, prior.id])
      await pool.query('UPDATE product_items SET allow_decimal_qty=0 WHERE id=?', [productId])
      try {
        await assert.rejects(confirm(box.barcode), e => e.code === 'QTY_INTEGER_REQUIRED')
        assert.deepEqual(await state(box.id), [4, available])
        assert.equal(await cached(), before)
      } finally {
        await pool.query('UPDATE product_items SET allow_decimal_qty=1 WHERE id=?', [productId])
        await pool.query('UPDATE inventory_containers SET status=4 WHERE id=?', [prior.id])
      }
    })
    await t.test('指定替代库位时同时复核编号、编码和实际扫描值，库位改名后重新核对', async () => {
      const box = await make(deleted)
      const before = await cached()
      const code = tag + 'NEW', scan = 'R' + available
      await pool.query('UPDATE warehouse_locations SET barcode=? WHERE id=?', [scan, available])
      const expectedLocation = { code, scan: scan.toLowerCase() }
      await assert.rejects(confirm(box.barcode, available, { expectedLocation: { code, scan: 'R0' } }),
        e => e.statusCode === 409 && e.code === 'SPLIT_TARGET_CHANGED')
      await interleave(/FROM inventory_containers\s+WHERE [^\n]*barcode/i,
        () => assert.rejects(confirm(box.barcode, available, { expectedLocation }), e => e.code === 'SPLIT_TARGET_CHANGED'),
        () => pool.query('UPDATE warehouse_locations SET code=? WHERE id=?', [tag + 'REN', available]))
      assert.deepEqual(await state(box.id), [4, deleted])
      assert.equal(await cached(), before)
      await pool.query('UPDATE warehouse_locations SET code=? WHERE id=?', [code, available])
      const result = await confirm(box.barcode, available, { expectedLocation })
      assert.deepEqual([result.alreadyConfirmed, result.locationId, result.locationCode], [false, available, code])
      assert.equal(Math.round((await cached() - before) * 100), 125)
    })
    await t.test('历史已生效拆箱回执不暴露外仓和软删库位，保留同仓已停用位置', async () => {
      const results = []
      for (const location of [other, deleted, same]) {
        const box = await make(location, 1)
        const response = await confirm(box.barcode)
        results.push([response.alreadyConfirmed, response.locationId, response.locationCode])
        assert.deepEqual(await state(box.id), [1, location])
      }
      assert.deepEqual(results, [[true, null, null], [true, null, null], [true, same, tag + 'A']])
    })
  } finally {
    if (boxes.length) await pool.query('DELETE FROM inventory_containers WHERE id IN (?)', [boxes])
    await pool.query('DELETE FROM inventory_stock WHERE product_id=? AND warehouse_id=?', [productId, a])
    await pool.query('DELETE FROM warehouse_locations WHERE id IN (?)', [[available, deleted]])
    await pool.query('DELETE FROM product_items WHERE id=?', [productId])
  }
}
