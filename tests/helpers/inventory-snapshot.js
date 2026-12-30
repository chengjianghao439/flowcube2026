'use strict'

const assert = require('node:assert/strict')
const { interleave } = require('./interleaved-read')
const { randomRef } = require('./smokeTestKit')

async function checkInventorySnapshot({ pool, warehouse, location }) {
  await require('./reportDriftLimit')()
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
  const [off] = await pool.query(
    'INSERT INTO inventory_warehouses (code, name, is_active) VALUES (?, ?, 0)', [randomRef('INVOFF'), '停用合成仓'])
  const live = await svc.getAvailabilityByProducts({
    productIds: [productId], scopeWarehouseIds: [warehouseId, off.insertId], includeExpected: true,
  })
  assert.deepEqual(live.map(wh => wh.warehouseId), [warehouseId], '已停用仓不可作为新占库的候选仓')
  assert.equal(live[0].pickableQuantity, 0.3)
  assert.deepEqual(await svc.getAvailabilityByProducts({ productIds: [productId], scopeWarehouseIds: [], includeExpected: true }), [])
  // 已被其他任务锁定的容器仍属实物库存，不能重复计入可拣量。
  const planning = await pool.getConnection()
  try {
    await planning.beginTransaction()
    await lockStockDimension(planning, productId, warehouseId)
    const [task] = await planning.query(
      'INSERT INTO warehouse_tasks (task_no,customer_name,warehouse_id,warehouse_name,status) VALUES (?,?,?,?,?)',
      [randomRef('WTPICK'), '合成占库核对', warehouseId, warehouse.name, 2])
    const [lock] = await planning.query(
      'UPDATE inventory_containers SET locked_by_task_id=?, locked_at=NOW() WHERE product_id=? AND warehouse_id=? AND remaining_qty=0.10',
      [task.insertId, productId, warehouseId])
    assert.equal(lock.affectedRows, 1)
    const queries = []
    const reader = { query(sql, args) {
      queries.push({ sql, args })
      return planning.query(sql, args)
    } }
    const [candidate] = await svc.getAvailabilityByProducts({ ...params, includeExpected: true }, reader)
    const containerQueries = queries.filter(q => q.sql.includes('FROM inventory_containers'))
    assert.equal(containerQueries.length, 1)
    assert.match(containerQueries[0].sql, /locked_by_task_id IS NULL/)
    assert.deepEqual(containerQueries[0].args, [[productId], [warehouseId], [productId], [warehouseId]])
    assert.equal(candidate.quantity, 0.3)
    assert.equal(candidate.pickableQuantity, 0.2)
  } finally {
    try { await planning.rollback() } finally { planning.release() }
  }
  const audit = () => svc.findStockDrift({ productId, warehouseId, scopeWarehouseIds: [warehouseId] })
  await pool.query('UPDATE product_items SET cost_price=3.3500 WHERE id=?', [productId])
  const valued = await interleave(/AS containerQty/, audit, () =>
    pool.query('UPDATE product_items SET cost_price=4.5500 WHERE id=?', [productId]))
  assert.equal(valued.list[0].containerValue, 1.01)
  assert.equal((await audit()).list[0].containerValue, 1.37)
  const withReserved = () => svc.findStockDrift({ productId, warehouseId, scopeWarehouseIds: [warehouseId], includeReserved: true })
  const update = reserved => pool.query('UPDATE inventory_stock SET reserved=? WHERE product_id=? AND warehouse_id=?',
    [reserved, productId, warehouseId])
  try {
    const before = await interleave(/AS containerQty/, withReserved, () => update(0.25))
    assert.deepEqual(before.reserved, [], '实物查询后提交的预占变化不进入本次对账')
    const after = await withReserved()
    assert.deepEqual(after.reserved.map(row => [row.productId, row.warehouseId, row.diffReserved]), [[productId, warehouseId, 0.25]])
    const excluded = await svc.findStockDrift({ productId, warehouseId, scopeWarehouseIds: [], includeReserved: true })
    assert.deepEqual([excluded.list, excluded.reserved], [[], []])
  } finally {
    await update(0)
  }
  const check = await svc.checkStockConsistency({ productId, warehouseId, scopeWarehouseIds: [warehouseId] })
  assert.equal(check.ok, true)
  console.log('库存总览读取期间提交上架，明细、统计与下一次读取一致，空仓库范围和越界页验证通过')
}

module.exports = { checkInventorySnapshot }
