'use strict'

const assert = require('node:assert/strict')
const { interleave } = require('./interleaved-read')
const { randomRef } = require('./smokeTestKit')

async function checkInventorySnapshot({ pool, warehouse, location }) {
  const svc = require('../../backend/src/modules/inventory/inventory.service')
  const {
    createContainer, syncStockFromContainers, lockStockDimension, SOURCE_TYPE, CONTAINER_STATUS,
  } = require('../../backend/src/engine/containerEngine')
  const code = randomRef('INVSNAP')
  const [product] = await pool.query(
    'INSERT INTO product_items (code,name,unit,allow_decimal_qty) VALUES (?,?,?,1)',
    [code, '合成库存快照', '米'],
  )
  const productId = product.insertId, warehouseId = warehouse.id
  const input = { keyword: code, warehouseId, scopeWarehouseIds: [warehouseId] }
  const addStock = async initialQty => {
    const conn = await pool.getConnection()
    try {
      await conn.beginTransaction()
      const held = await lockStockDimension(conn, productId, warehouseId)
      await createContainer(conn, {
        productId, warehouseId, initialQty, unit: '米', sourceType: SOURCE_TYPE.TRANSFER,
        sourceRefId: productId, sourceRefType: 'test_seed', sourceRefNo: code,
        containerStatus: CONTAINER_STATUS.ACTIVE, locationId: location.id,
      })
      await syncStockFromContainers(conn, productId, warehouseId, held)
      await conn.commit()
    } catch (error) {
      await conn.rollback()
      throw error
    } finally {
      conn.release()
    }
  }
  await addStock(0.1)
  const overview = () => svc.getOverview(input)
  const during = await interleave(/AS total_skus/, overview, () => addStock(0.2))
  const after = await overview()
  for (const [data, qty] of [[during, 0.1], [after, 0.3]]) {
    assert.equal(data.stats.totalOnHand, qty)
    assert.equal(data.stats.totalAvailable, qty)
    assert.deepEqual(data.stats.quantitiesByUnit.groups, [{ unit: '米', onHand: qty, reserved: 0 }])
    assert.equal(data.list.length, 1)
    assert.equal(data.list[0].onHand, qty)
    assert.ok(data.list[0].updatedAt, '返回库存记录的最近更新时间')
    assert.equal(data.pagination.total, 1)
  }
  const params = { ...input, productIds: [productId] }
  const current = await svc.getStock(params)
  assert.equal(current.pagination.total, 1)
  assert.equal(current.list[0].quantity, 0.3)
  assert.equal(current.list[0].available, 0.3)
  const beyond = await svc.getStock({ ...params, page: 2, pageSize: 1 })
  assert.equal(beyond.list.length, 0)
  assert.equal(beyond.pagination.total, 1)
  for (const query of [svc.getStock, svc.getOverview]) {
    const empty = await query({ ...params, scopeWarehouseIds: [] })
    assert.equal(empty.pagination.total, 0)
    assert.deepEqual(empty.list, [])
  }
  const [row] = await svc.getAvailabilityByProducts({ ...params, includeExpected: true })
  assert.equal(row.available, 0.3)
  const audit = () => svc.findStockDrift({ productId, warehouseId, scopeWarehouseIds: [warehouseId] })
  await pool.query('UPDATE product_items SET cost_price=3.3500 WHERE id=?', [productId])
  const valued = await interleave(/AS containerQty/, audit, () =>
    pool.query('UPDATE product_items SET cost_price=4.5500 WHERE id=?', [productId]))
  assert.equal(valued.list[0].containerValue, 1.01)
  assert.equal((await audit()).list[0].containerValue, 1.37)
  const check = await svc.checkStockConsistency({ productId, warehouseId, scopeWarehouseIds: [warehouseId] })
  assert.equal(check.ok, true)
  console.log('库存总览读取期间提交上架，明细、统计与下一次读取一致，空仓库范围和越界页验证通过')
}

module.exports = { checkInventorySnapshot }
