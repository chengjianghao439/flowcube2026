'use strict'

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')

async function verifyRules(t, pool, cycle) {
  const tag = 'CR-' + randomUUID().slice(0, 9)
  const [warehouse] = await pool.query('INSERT INTO inventory_warehouses(code,name) VALUES (?,?)', [tag, tag])
  const warehouseId = warehouse.insertId
  const args = { warehouseId, scopeWarehouseIds: [warehouseId] }
  const ids = []
  const read = () => cycle.getCycleRules(args)
  const candidates = () => cycle.getCycleCandidates({ ...args, scopeType: 'abc', scopeValue: 'A' })
  const rule = (intervalDays = 30, enabled = true, batchLimit = 2) => ({ abcClass: 'A', intervalDays, enabled, batchLimit })
  const save = (rules, extra = {}) => cycle.saveCycleRules({ ...args, rules, ...extra })
  t.after(async () => {
    await pool.query('DELETE FROM inventory_cycle_rules WHERE warehouse_id=?', [warehouseId])
    await pool.query('DELETE FROM inventory_count_coverage WHERE warehouse_id=?', [warehouseId])
    await pool.query('DELETE FROM product_abc_classes WHERE warehouse_id=?', [warehouseId])
    await pool.query('DELETE FROM inventory_containers WHERE warehouse_id=?', [warehouseId])
    await pool.query('DELETE FROM warehouse_locations WHERE warehouse_id=?', [warehouseId])
    if (ids.length) await pool.query('DELETE FROM product_items WHERE id IN (?)', [ids])
    await pool.query('DELETE FROM inventory_warehouses WHERE id=?', [warehouseId])
  })
  for (let i = 0; i < 4; i++) {
    const code = tag + '-' + i
    const [item] = await pool.query("INSERT INTO product_items(code,name,unit,cost_price) VALUES (?,?,'件',1)", [code, code])
    ids.push(item.insertId)
    await pool.query(`INSERT INTO inventory_containers(barcode,product_id,warehouse_id,remaining_qty,initial_qty,container_type,status)
      VALUES (?,?,?,?,1,2,1)`, [code, item.insertId, warehouseId, i === 1 ? 0 : 1])
    await pool.query(`INSERT INTO product_abc_classes (warehouse_id,product_id,abc_class,metric_type,metric_value)
      VALUES (?,?,'A','sold_value',1)`, [warehouseId, item.insertId])
  }
  await pool.query('UPDATE product_items SET deleted_at=NOW() WHERE id=?', [ids[0]])
  await pool.query(`INSERT INTO inventory_count_coverage(warehouse_id,product_id,last_counted_at,last_check_id)
    VALUES (?,?,DATE_SUB(NOW(),INTERVAL 31 DAY),1)`, [warehouseId, ids[3]])

  await t.test('本仓明确停用时不回退到全局启用，手工抽盘与覆盖率一致', async () => {
    await save([rule(30, false)])
    const global = await cycle.getCycleRules({ warehouseId: 0, scopeWarehouseIds: [warehouseId] })
    assert.equal(global.rules[0].enabled, true)
    const result = await candidates()
    assert.deepEqual(result.productIds, [])
    assert.equal(result.enabled, false)
    const coverage = (await cycle.getCoverage(args))[0]
    assert.equal(coverage.dueItems, 0)
    assert.equal(coverage.enabled, false)
    assert.equal(coverage.intervalDays, 30)
  })
  await t.test('已删商品与零余量容器不抢占单批名额，周期和批量取本仓生效值', async () => {
    await save([rule(30, true, 1)])
    assert.deepEqual((await candidates()).productIds, [ids[2]])
    const [coverage] = await cycle.getCoverage(args)
    assert.equal(coverage.enabled, true)
    assert.equal(coverage.totalItems, 2)
    assert.equal(coverage.dueItems, 2)
    await save([rule()])
    assert.deepEqual((await candidates()).productIds, ids.slice(2))
    await save([rule(90)])
    assert.deepEqual((await candidates()).productIds, [ids[2]])
    assert.equal((await cycle.getCoverage(args))[0].coverageRate, 50)
    assert.equal((await cycle.getCoverage(args))[0].intervalDays, 90)
  })
  await t.test('同一版本同时保存两次只能有一个生效，回执与持久化结果一致', async () => {
    const current = await read()
    assert.ok(current.version)
    const results = await Promise.allSettled([41, 42].map(days => save([rule(days)], { expectedVersion: current.version })))
    const done = results.filter(r => r.status === 'fulfilled')
    const failed = results.filter(r => r.status === 'rejected')
    assert.equal(done.length, 1)
    assert.equal(failed.length, 1)
    assert.equal(failed[0].reason.statusCode, 409)
    assert.equal(failed[0].reason.code, 'CYCLE_RULES_CHANGED')
    const after = await read()
    assert.deepEqual(done[0].value, after)
    assert.notEqual(after.version, current.version)
    assert.equal(after.rules[0].isOverride, true)
    assert.equal(after.rules[1].isOverride, false)
    const outside = await cycle.getCycleRules({ warehouseId: 0, scopeWarehouseIds: [warehouseId] })
    await assert.rejects(save([rule()], { expectedVersion: outside.version }), { statusCode: 409 })
  })
  await t.test('重复类别、非整数及无效仓号不能改变配置或把查询扩大到全仓', async () => {
    const before = await read()
    for (const invalid of [[rule(), rule(35)], [rule(1.5)], [rule(30, 'false')], [rule(20, true, 1.5)],
      [rule(4294967296)], [{ ...rule(), abcClass: 'D' }], [null]]) {
      await assert.rejects(save(invalid), { statusCode: 400 })
    }
    for (const invalid of ['1e1', [warehouseId], 'bogus', -1]) {
      const bad = { ...args, warehouseId: invalid }
      await assert.rejects(cycle.getCycleRules(bad), { statusCode: 400 })
      await assert.rejects(cycle.getCycleCandidates(bad), { statusCode: 400 })
      await assert.rejects(cycle.getCoverage(bad), { statusCode: 400 })
    }
    await assert.rejects(cycle.getCycleCandidates({ ...args, scopeType: 'other' }), { statusCode: 400 })
    await assert.rejects(cycle.getCycleCandidates({ ...args, scopeType: 'abc', scopeValue: ['A', 'B'] }), { statusCode: 400 })
    await assert.rejects(cycle.getCycleCandidates({ ...args, scopeType: 'zone', scopeValue: '' }), { statusCode: 400 })
    assert.deepEqual(await read(), before)
  })
  await t.test('按库区只选同仓启用库位中的有余量商品', async () => {
    const [loc] = await pool.query('INSERT INTO warehouse_locations(warehouse_id,code,zone,rack) VALUES (?,?,?,?)',
      [warehouseId, tag, '北区', 'B01'])
    await pool.query('UPDATE inventory_containers SET location_id=? WHERE warehouse_id=?', [loc.insertId, warehouseId])
    const byZone = scopeValue => cycle.getCycleCandidates({ ...args, scopeType: 'zone', scopeValue })
    assert.deepEqual((await byZone('北区')).productIds, ids.slice(2))
    assert.deepEqual((await byZone('B01')).productIds, ids.slice(2))
    await pool.query('UPDATE warehouse_locations SET status=2 WHERE id=?', [loc.insertId])
    assert.deepEqual((await byZone('北区')).productIds, [])
  })
  await t.test('停用仓不可继续配置，也不能生成候选', async () => {
    await pool.query('UPDATE inventory_warehouses SET is_active=0 WHERE id=?', [warehouseId])
    try {
      await assert.rejects(save([rule()]), { statusCode: 404 })
      assert.deepEqual((await candidates()).productIds, [])
    } finally { await pool.query('UPDATE inventory_warehouses SET is_active=1 WHERE id=?', [warehouseId]) }
  })
}

module.exports = { verifyRules }
