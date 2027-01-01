'use strict'

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { pool } = require('../../backend/src/config/db')
const engine = require('../../backend/src/engine/containerEngine')
const disposal = require('../../backend/src/modules/disposal/disposal.service')

module.exports = async function disposalValuation(t, { warehouseId, operator, approver, prefix }) {
  const scope = [warehouseId]
  const ids = [], boxes = []
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    for (const [i, price] of [1.0005, 0.0005, 99999999.9999, 1.0655].entries()) {
      const [{ insertId: productId }] = await conn.query(
        "INSERT INTO product_items(code,name,unit,allow_decimal_qty,cost_price,sale_price) VALUES(?,?,'件',1,0,?)",
        [prefix + 'VAL' + i, '处置估价' + i, price],
      )
      ids.push(productId)
      const held = await engine.lockStockDimension(conn, productId, warehouseId)
      const [{ insertId: containerId }] = await conn.query(
        "INSERT INTO inventory_containers(barcode,product_id,warehouse_id,unit,initial_qty,remaining_qty,status) VALUES (?,?,?,'件',3,3,1)",
        [prefix + 'CV' + i, productId, warehouseId],
      )
      boxes.push(containerId)
      await engine.syncStockFromContainers(conn, productId, warehouseId, held)
    }
    await conn.commit()
  } catch (error) { await conn.rollback(); throw error } finally { conn.release() }
  const item = (i, quantity) => ({ productId: ids[i], quantity, disposeType: 3 })
  const create = items => disposal.create({ warehouseId, operator, scopeWarehouseIds: scope, items })
  const read = id => disposal.findById(id, scope)
  const edit = (id, items) => disposal.update(id, { warehouseId, items }, scope)
  await t.test('多行先合计再四舍五入一次，修改后采用整单参考价值', async () => {
    const { id } = await create([item(0, 0.1), item(1, 0.1)])
    const original = await read(id)
    assert.equal(original.totalValue, 0.1001)
    assert.deepEqual(original.items.map(row => row.value), [0.10005, 0.00005])
    await edit(id, [item(0, 0.1)])
    const updated = await read(id)
    assert.equal(updated.totalValue, 0.1001)
    await disposal.cancel(id, scope)
  })
  await t.test('单行 0.10655 的四位半分界不能被浮点尾差向下取整', async () => {
    const { id } = await create([item(3, 0.1)])
    const original = await read(id)
    assert.equal(original.totalValue, 0.1066)
    assert.equal(original.items[0].value, 0.10655)
    await disposal.cancel(id, scope)
  })
  await t.test('报废回执沿用已审参考值，销售参考价不进入纯成本流水', async () => {
    const { id } = await create([item(0, 0.1)])
    await disposal.submit(id, scope)
    await disposal.approve(id, approver, scope)
    const doc = await read(id)
    assert.equal(doc.totalValue, 0.1001)
    const execution = { scans: [{ itemId: doc.items[0].id, containerId: boxes[0], qty: 0.1 }], pdaWarehouseId: warehouseId }
    const key = randomUUID()
    const done = await disposal.dispose(id, operator, scope, key, execution)
    assert.equal(done.disposedValue, doc.totalValue)
    assert.deepEqual(await disposal.dispose(id, operator, scope, key, execution), done)
    const [[entry]] = await pool.query('SELECT quantity,unit_value,unit_cost_snapshot FROM disposal_scrapped WHERE disposal_id=?', [id])
    assert.deepEqual([entry.quantity, entry.unit_value, entry.unit_cost_snapshot].map(Number), [0.1, 1.0005, 0])
    const [moves] = await pool.query("SELECT unit_price FROM inventory_logs WHERE ref_type='disposal' AND ref_id=?", [id])
    assert.deepEqual(moves.map(r => Number(r.unit_price)), [0])
  })
  await t.test('修改超出参考价值上限在替换明细之前拒绝，保留旧行和金额', async () => {
    const { id } = await create([item(2, 100)])
    const original = await read(id)
    assert.equal(original.totalValue, 9999999999.99)
    await assert.rejects(edit(id, [item(2, 101)]), { statusCode: 400, code: 'DISPOSAL_VALUE_RANGE' })
    assert.deepEqual(await read(id), original)
    await disposal.cancel(id, scope)
  })
  await t.test('超出数量字段上限在写入前拒绝', async () => {
    const { id } = await create([item(1, 999999999999.99)])
    const accepted = await read(id)
    assert.equal(accepted.items[0].quantity, 999999999999.99)
    assert.equal(accepted.totalValue, 500000000)
    await disposal.cancel(id, scope)
    await assert.rejects(create([item(1, 1000000000000)]), { statusCode: 400, code: 'DISPOSAL_QTY_RANGE' })
  })
  await t.test('201 种商品至少需 201 条扫码，不能创建无法整单提交的报废单', async () => {
    const rows = Array.from({ length: 201 }, (_, i) => ({ productId: ids[0] + i, quantity: 1, disposeType: 3 }))
    await assert.rejects(create(rows), { statusCode: 400, code: 'DISPOSAL_ITEM_LIMIT' })
  })
}
