'use strict'

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { interleave } = require('./interleaved-read')

// 真库的商品、容器和出库任务只在本夹具创建的仓库中使用。
async function verifyRecompute(t, pool, cycle) {
  const prefix = 'RC-' + randomUUID().slice(0, 9)
  const insert = async (sql, params) => (await pool.query(sql, params))[0].insertId
  const warehouseId = await insert('INSERT INTO inventory_warehouses(code,name) VALUES (?,?)', [prefix, prefix])
  const taskIds = [], ids = []
  const args = { warehouseId, scopeWarehouseIds: [warehouseId] }
  const code = i => prefix + '-' + i
  const saved = () => cycle.listAbc(args)
  const byId = async () => (await saved()).sort((a, b) => a.productId - b.productId)
  t.after(async () => {
    await pool.query('DELETE FROM product_abc_classes WHERE warehouse_id=?', [warehouseId])
    await pool.query('DELETE FROM inventory_containers WHERE warehouse_id=?', [warehouseId])
    if (taskIds.length) {
      await pool.query('DELETE FROM warehouse_task_items WHERE task_id IN (?)', [taskIds])
      await pool.query('DELETE FROM warehouse_tasks WHERE id IN (?)', [taskIds])
    }
    if (ids.length) await pool.query('DELETE FROM product_items WHERE id IN (?)', [ids])
    await pool.query('DELETE FROM inventory_warehouses WHERE id=?', [warehouseId])
  })

  async function addProducts(n) {
    const codes = Array.from({ length: n }, (_, i) => code(ids.length + i))
    await pool.query('INSERT INTO product_items(code,name,unit,cost_price,allow_decimal_qty) VALUES ?', [codes.map(c => [c, c, '件', 1, 1])])
    const [rows] = await pool.query('SELECT id FROM product_items WHERE code IN (?) ORDER BY id', [codes])
    assert.equal(rows.length, n)
    ids.push(...rows.map(r => r.id))
  }
  async function outbound(quantities) {
    const id = await insert(`INSERT INTO warehouse_tasks(task_no,customer_name,warehouse_id,warehouse_name,task_type,status,shipped_at)
      VALUES (?,?,?,?,'sale_out',7,NOW())`, [code(taskIds.length), prefix, warehouseId, prefix])
    taskIds.push(id)
    await pool.query(`INSERT INTO warehouse_task_items(task_id,product_id,product_code,product_name,unit,required_qty,picked_qty)
      VALUES ?`, [quantities.map((qty, i) => [id, ids[i], code(i), code(i), '件', qty, qty])])
    return id
  }
  await addProducts(3)
  const taskId = await outbound(['2.85', '0.15'])
  await t.test('累计正好 95% 仍属 B 档', async () => {
    const result = await cycle.recomputeAbc(args)
    assert.equal(result.totalMetric, 3)
    assert.deepEqual((await byId()).map(r => [r.cumulativePct, r.abcClass]), [[0.95, 'B'], [1, 'C']])
  })
  await t.test('旧窗口即使重算前后件数相同也不能覆盖新分档', async () => {
    const rows = await saved()
    const expectedVersion = [warehouseId, rows.length, rows.reduce((sum, r) => sum + Number(r.id), 0)].join(':')
    await cycle.recomputeAbc({ ...args, windowDays: 31 })
    const newer = await saved()
    assert.equal(newer.length, rows.length)
    await assert.rejects(cycle.recomputeAbc({ ...args, expectedVersion }), { code: 'ABC_RESULTS_CHANGED', statusCode: 409 })
    assert.deepEqual(await saved(), newer)
  })
  await t.test('同仓同时打开的两个重算只发布一个，另一方须重新核对', async () => {
    const basis = await cycle.getAbcBasis(args)
    assert.equal(basis.warehouseId, warehouseId)
    assert.equal(basis.metricType, 'sold_value')
    assert.equal(basis.windowDays, 31)
    assert.equal(basis.mixed, false)
    const options = [14, 60]
    const attempts = await Promise.allSettled(options.map(windowDays =>
      cycle.recomputeAbc({ ...args, windowDays, expectedVersion: basis.version })))
    assert.equal(attempts.filter(r => r.status === 'fulfilled').length, 1)
    const next = await cycle.getAbcBasis(args)
    assert.equal(next.windowDays, options[attempts.findIndex(r => r.status === 'fulfilled')])
    assert.notEqual(next.version, basis.version)
    assert.equal(attempts.find(r => r.status === 'rejected').reason.code, 'ABC_RESULTS_CHANGED')
    for (const row of await saved()) assert.equal(row.windowDays, next.windowDays)
  })
  await pool.query('UPDATE warehouse_tasks SET deleted_at=NOW() WHERE id=?', [taskId])
  await t.test('已软删出库任务不计入消耗，原分档可以整仓清空', async () => {
    const result = await cycle.recomputeAbc(args)
    assert.equal(result.classified, 0)
    assert.equal(result.totalMetric, 0)
    assert.deepEqual(await saved(), [])
    assert.deepEqual(await cycle.getAbcBasis(args), { warehouseId, version: warehouseId + ':0:0', metricType: null, windowDays: null, mixed: false })
  })
  await pool.query('UPDATE warehouse_tasks SET deleted_at=NULL, shipped_at=DATE_SUB(NOW(),INTERVAL 100 DAY) WHERE id=?', [taskId])
  await outbound(['24.42', '8.38', '8.20'])
  await t.test('累计正好 80% 仍属 A 档，窗口外记录不计入', async () => {
    const result = await cycle.recomputeAbc({ ...args, windowDays: '90' })
    assert.equal(result.totalMetric, 41)
    assert.deepEqual((await byId()).map(r => r.abcClass), ['A', 'A', 'C'])
  })
  await t.test('平均成本优先，临界点前不舍入，原始指标 199.99995 在结果中写成 200', async () => {
    const id = await outbound([80, 20.01])
    try {
      await pool.query('UPDATE warehouse_tasks SET deleted_at=NOW() WHERE id=?', [taskIds[1]])
      await pool.query('UPDATE product_items SET avg_cost=IF(id=?,10,9.9950) WHERE id IN (?)', [ids[0], ids.slice(0, 2)])
      const result = await cycle.recomputeAbc(args)
      assert.equal(result.totalMetric, 1000)
      // 实际 800 / 999.99995 > 80%。若先将每行存成四位金额或先舍入占比，就会误判为 A。
      assert.deepEqual((await byId()).map(r => [r.metricValue, r.cumulativePct, r.abcClass]), [[800, 0.8, 'B'], [200, 1, 'C']])
    } finally {
      await pool.query('UPDATE warehouse_tasks SET deleted_at=NULL WHERE id=?', [taskIds[1]])
      await pool.query('UPDATE warehouse_tasks SET deleted_at=NOW() WHERE id=?', [id])
      await pool.query('UPDATE product_items SET avg_cost=NULL WHERE id IN (?)', [ids])
    }
  })
  await t.test('无效口径、天数、仓库及范围不能覆盖已发布的结果', async () => {
    const before = await saved()
    for (const invalid of [
      { warehouseId: 0 }, { warehouseId: warehouseId + 'e0' }, { warehouseId: [warehouseId] },
      { metricType: 'sold_qty' }, { metricType: ['sold_value'] }, { metricType: '' },
      ...[0, -3, 1.5, '', null, '2e1', '090', [30], 4294967295].map(windowDays => ({ windowDays })),
    ]) {
      await assert.rejects(cycle.recomputeAbc({ ...args, ...invalid }), { statusCode: 400 }, JSON.stringify(invalid))
    }
    await assert.rejects(cycle.recomputeAbc({ ...args, scopeWarehouseIds: [] }), { statusCode: 403 })
    try {
      await pool.query('UPDATE inventory_warehouses SET is_active=0 WHERE id=?', [warehouseId])
      await assert.rejects(cycle.recomputeAbc(args), { statusCode: 404 })
      await pool.query('UPDATE inventory_warehouses SET is_active=1, deleted_at=NOW() WHERE id=?', [warehouseId])
      await assert.rejects(cycle.recomputeAbc(args), { statusCode: 404 })
    } finally {
      await pool.query('UPDATE inventory_warehouses SET is_active=1, deleted_at=NULL WHERE id=?', [warehouseId])
    }
    assert.deepEqual(await saved(), before)
  })
  await t.test('读取指标时本仓已独占，另一连接无法抢先发布', async () => {
    await interleave(/FROM warehouse_tasks wt/, () => cycle.recomputeAbc(args), async () => {
      const db = await pool.getConnection()
      try {
        await db.beginTransaction()
        await assert.rejects(db.query('SELECT id FROM inventory_warehouses WHERE id=? FOR UPDATE NOWAIT', [warehouseId]),
          { code: 'ER_LOCK_NOWAIT' })
      } finally {
        await db.rollback()
        db.release()
      }
    })
  })
  await addProducts(498)
  const stockArgs = { ...args, metricType: 'stock_value' }
  for (let i = 0; i < ids.length; i += 500) {
    await pool.query(`INSERT INTO inventory_containers(barcode,product_id,warehouse_id,remaining_qty,initial_qty,container_type,status)
      VALUES ?`, [ids.slice(i, i + 500).map((id, j) => [code(i + j), id, warehouseId, 1, 1, 2, 1])])
  }
  await t.test('501 个商品分批写入，第二批少写一条时整仓回滚', async () => {
    const previous = await saved()
    const borrow = pool.getConnection
    const writes = []
    pool.getConnection = async function (...params) {
      const db = await borrow.apply(pool, params)
      return new Proxy(db, {
        get(target, key) {
          if (key === 'query') return async (sql, values) => {
            if (/INSERT INTO product_abc_classes/.test(sql)) {
              writes.push(values[0].length)
              if (writes.length === 2) return [{ affectedRows: 0 }]
            }
            return target.query(sql, values)
          }
          const value = target[key]
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    }
    try {
      await assert.rejects(cycle.recomputeAbc(stockArgs), { code: 'ABC_RECOMPUTE_INCOMPLETE' })
    } finally { pool.getConnection = borrow }
    assert.deepEqual(writes, [500, 1])
    assert.deepEqual(await saved(), previous)
  })
  await t.test('同值商品以商品 ID 递增，跨批次累计和计算时刻一致', async () => {
    const result = await cycle.recomputeAbc(stockArgs)
    assert.equal(result.classified, ids.length)
    assert.equal(result.totalMetric, ids.length)
    const list = await byId()
    assert.equal(new Set(list.map(r => String(r.computedAt))).size, 1)
    assert.deepEqual(list.map(r => r.productId), ids)
    for (const [i, row] of list.entries()) {
      assert.equal(row.cumulativePct, Number(((i + 1) / ids.length).toFixed(6)))
      assert.equal(row.abcClass, i < 400 ? 'A' : i < 475 ? 'B' : 'C')
    }
    assert.equal((await pool.query('SELECT COUNT(*) AS n FROM inventory_containers WHERE warehouse_id=? AND remaining_qty=1', [warehouseId]))[0][0].n, ids.length)
  })
  await t.test('全仓历史口径不同不能从筛选出的第一条猜测默认值', async () => {
    const stock = await cycle.getAbcBasis(args)
    assert.equal(stock.metricType, 'stock_value')
    assert.equal(stock.windowDays, null)
    assert.equal(stock.mixed, false)
    await pool.query("UPDATE product_abc_classes SET metric_type='sold_value', window_days=42 WHERE id=?", [Number((await saved())[0].id)])
    const mixed = await cycle.getAbcBasis(args)
    assert.equal(mixed.mixed, true)
    assert.equal(mixed.metricType, null)
    assert.equal(mixed.windowDays, null)
  })
}

module.exports = { verifyRecompute }
