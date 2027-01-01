'use strict'

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { interleave } = require('./interleaved-read')

module.exports = async function verifyCandidateCreation(t, pool, cycle, stockcheck) {
  const tag = 'CA-' + randomUUID().slice(0, 10)
  const ins = async (sql, params) => (await pool.query(sql, params))[0].insertId
  const warehouseId = await ins('INSERT INTO inventory_warehouses(code,name) VALUES (?,?)', [tag, tag])
  const ids = [], keys = []
  const wh = { warehouseId, scopeWarehouseIds: [warehouseId] }
  const input = { ...wh, warehouseName: tag, operator: { userId: 1, realName: '抽盘测试' }, checkType: 2, scopeType: 'abc', scopeValue: 'A' }
  const count = async () => Number((await pool.query('SELECT COUNT(*) AS n FROM inventory_checks WHERE warehouse_id=?', [warehouseId]))[0][0].n)
  const rules = (enabled, batchLimit = 10) => cycle.saveCycleRules({ ...wh, rules: [{ abcClass: 'A', intervalDays: 30, enabled, batchLimit }] })
  const [task] = await pool.query(`INSERT INTO warehouse_tasks(task_no,customer_name,warehouse_id,warehouse_name,task_type,status,shipped_at)
    VALUES (?,?,?,?,'sale_out',7,NOW())`, [tag, tag, warehouseId, tag])
  t.after(async () => {
    if (keys.length) await pool.query('DELETE FROM operation_requests WHERE request_key IN (?) AND user_id=1', [keys])
    await pool.query('DELETE FROM inventory_cycle_runs WHERE warehouse_id=?', [warehouseId])
    await pool.query('DELETE FROM inventory_check_items WHERE check_id IN (SELECT id FROM inventory_checks WHERE warehouse_id=?)', [warehouseId])
    await pool.query('DELETE FROM inventory_checks WHERE warehouse_id=?', [warehouseId])
    await pool.query('DELETE FROM inventory_cycle_rules WHERE warehouse_id=?', [warehouseId])
    await pool.query('DELETE FROM inventory_count_coverage WHERE warehouse_id=?', [warehouseId])
    await pool.query('DELETE FROM product_abc_classes WHERE warehouse_id=?', [warehouseId])
    await pool.query('DELETE FROM inventory_containers WHERE warehouse_id=?', [warehouseId])
    await pool.query('DELETE FROM warehouse_locations WHERE warehouse_id=?', [warehouseId])
    await pool.query('DELETE FROM warehouse_task_items WHERE task_id=?', [task.insertId])
    await pool.query('DELETE FROM warehouse_tasks WHERE id=?', [task.insertId])
    if (ids.length) await pool.query('DELETE FROM product_items WHERE id IN (?)', [ids])
    await pool.query('DELETE FROM inventory_warehouses WHERE id=?', [warehouseId])
  })
  for (const [i, qty] of [50, 30, 20].entries()) {
    const code = tag + '-' + i
    const loc = await ins('INSERT INTO warehouse_locations(warehouse_id,code,zone) VALUES (?,?,?)', [warehouseId, code, 'Z' + i])
    const id = await ins("INSERT INTO product_items(code,name,unit,cost_price) VALUES (?,?,'件',1)", [code, code])
    ids.push(id)
    await pool.query(`INSERT INTO warehouse_task_items(task_id,product_id,product_code,product_name,unit,required_qty,picked_qty)
      VALUES (?,?,?,?,'件',?,?)`, [task.insertId, id, code, code, qty, qty])
    await pool.query(`INSERT INTO inventory_containers(barcode,product_id,warehouse_id,location_id,remaining_qty,initial_qty,container_type,status)
      VALUES (?,?,?,?,1,1,2,1)`, [code, id, warehouseId, loc])
  }
  await cycle.recomputeAbc(wh)
  const current = await cycle.getCycleCandidates(input)
  assert.deepEqual(current.productIds, ids.slice(0, 2))
  const attempt = (productIds, options = {}) => stockcheck.create({ ...input, productIds, ...options })
  const conflict = { statusCode: 409, code: 'STOCKCHECK_CANDIDATES_CHANGED' }
  await t.test('选完后本仓停用不得下发，原单成功重试不受后续重配影响', async () => {
    const key = tag + '-first'
    keys.push(key)
    const first = await attempt(current.productIds, { requestKey: key })
    await rules(false)
    assert.deepEqual(await attempt(current.productIds, { requestKey: key }), first)
    const before = await count()
    await assert.rejects(attempt(current.productIds), conflict)
    assert.equal(await count(), before)
  })
  await t.test('响应丢失期间档位上限变化，同键不能按新候选再下发一张盘点单', async () => {
    const key = tag + '-lost'
    keys.push(key)
    await rules(true)
    const before = await count()
    const first = await attempt(current.productIds, { requestKey: key })
    await rules(true, 1)
    const fresh = await cycle.getCycleCandidates(input)
    assert.deepEqual(fresh.productIds, [ids[0]])
    const second = await attempt(fresh.productIds, { requestKey: key }).catch(error => error)
    assert.equal(await count(), before + 1, '重试后只应有原单')
    assert.equal(second.statusCode, 409)
    assert.equal(second.code, 'REQUEST_BODY_CONFLICT')
    assert.deepEqual(await attempt(current.productIds, { requestKey: key }), first)
    // 历史裸动作没有摘要，仍可按原单不可变的范围和明细核实。
    const legacy = { id: first.id, checkNo: first.checkNo, status: first.status }
    await pool.query("UPDATE operation_requests SET action='stockcheck.create',response_json=? WHERE request_key=? AND user_id=1",
      [JSON.stringify(legacy), key])
    assert.deepEqual(await attempt(current.productIds, { requestKey: key }), legacy)
    await assert.rejects(attempt(fresh.productIds, { requestKey: key }), { statusCode: 409, code: 'REQUEST_BODY_CONFLICT' })
    assert.equal(await count(), before + 1)
  })
  await t.test('两项候选中的一项在取数后离库，不允许静默缩成一项', async () => {
    await rules(true)
    const before = await count()
    const setQty = qty => pool.query('UPDATE inventory_containers SET remaining_qty=? WHERE warehouse_id=? AND product_id=?', [qty, warehouseId, ids[1]])
    try {
      await interleave(/SELECT s.product_id/, () => assert.rejects(attempt(current.productIds), conflict), () => setQty(0))
      assert.equal(await count(), before)
    } finally { await setQty(1) }
  })
  await t.test('落在其他档位、超出本批、仓库已盘、不属于库区的商品不能冒充候选', async () => {
    await rules(true, 1)
    const before = await count()
    await assert.rejects(attempt([ids[2]]), conflict)
    await assert.rejects(attempt(current.productIds), conflict)
    await assert.rejects(attempt([ids[1]], { scopeType: 'zone', scopeValue: 'Z0' }), conflict)
    await pool.query(`INSERT INTO inventory_count_coverage(warehouse_id,product_id,last_check_id,last_counted_at)
      VALUES (?,?,1,NOW())`, [warehouseId, ids[0]])
    await assert.rejects(attempt([ids[0]]), conflict)
    assert.equal(await count(), before)
    const check = await attempt([ids[1]])
    const [items] = await pool.query('SELECT product_id FROM inventory_check_items WHERE check_id=?', [check.id])
    assert.deepEqual(items.map(i => Number(i.product_id)), [ids[1]])
    assert.ok((await attempt([ids[0]], { scopeType: 'zone', scopeValue: 'Z0' })).id)
  })
  await t.test('排程读取规则后临时停用，本轮不建单、不标为当天完成，重新启用后可补跑', async () => {
    const original = pool.query
    await rules(true)
    pool.query = (sql, params) => sql.includes('SELECT DISTINCT w.id, w.name') && sql.includes('inventory_cycle_rules')
      ? original.call(pool, 'SELECT owned.* FROM (' + sql + ') owned WHERE owned.id=?', [...(params || []), warehouseId])
      : original.call(pool, sql, params)
    try {
      const run = () => cycle.runAutoCycleScheduling()
      const first = await interleave(/FROM inventory_cycle_rules WHERE warehouse_id/, run, () => rules(false))
      assert.deepEqual(first.failed, [])
      assert.equal(first.created.some(r => r.abcClass === 'A'), false)
      const [rows] = await pool.query("SELECT outcome FROM inventory_cycle_runs WHERE warehouse_id=? AND abc_class='A'", [warehouseId])
      assert.deepEqual(rows, [])
      await rules(true)
      const next = await run()
      assert.deepEqual(next.failed, [])
      assert.deepEqual(next.created.map(r => r.abcClass), ['A'])
      assert.equal((await run()).created.length, 0)
    } finally { pool.query = original }
  })
}
