'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')

const dbPath = path.resolve(__dirname, '../backend/src/config/db.js')
const servicePath = path.resolve(__dirname, '../backend/src/modules/returns/returns-sale.service.js')
const routesPath = path.resolve(__dirname, '../backend/src/modules/returns/returns.routes.js')

test('returns.routes registers GET /sale/source-orders before /sale/:id with RETURN_ORDER_CREATE', () => {
  const src = fs.readFileSync(routesPath, 'utf8')
  const listIdx = src.indexOf("router.get('/sale/source-orders'")
  const detailIdx = src.indexOf("router.get('/sale/:id'")
  assert.ok(listIdx > 0, 'sale source-orders route should exist')
  assert.ok(detailIdx > listIdx, 'sale source-orders route must be declared before /sale/:id')
  const line = src.slice(listIdx, src.indexOf('\n', listIdx))
  assert.match(line, /PERMISSIONS\.RETURN_ORDER_CREATE/)
  assert.doesNotMatch(line, /PERMISSIONS\.SALE_ORDER_VIEW/)
})

test('listSaleSourceOrders enforces whole-order warehouse scope, ordinary+kit returnable SQL, filters, and pageSize clamp', async () => {
  const queries = []
  const fakePool = {
    async query(sql, params) {
      queries.push({ sql, params })
      if (sql.includes('SELECT COUNT(*) AS total')) {
        return [[{ total: 1 }]]
      }
      return [[{
        id: 21,
        order_no: 'SO202612220001',
        customer_id: 9,
        customer_name: '星河商贸',
        warehouse_id: 2,
        warehouse_name: '二号华东仓',
        status: 4,
        commercial_model: null,
        total_amount: '2400.00',
        created_at: '2026-12-22 10:00:00',
        returnable_line_count: 3,
      }]]
    },
  }

  delete require.cache[servicePath]
  const origDb = require.cache[dbPath]
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { pool: fakePool } }
  try {
    const svc = require(servicePath)
    const res = await svc.listSaleSourceOrders({
      page: 1,
      pageSize: 999,
      keyword: '星河',
      customerId: 9,
      warehouseId: 2,
      scopeWarehouseIds: [2],
    })

    assert.equal(res.pagination.page, 1)
    assert.equal(res.pagination.pageSize, 200)
    assert.equal(res.pagination.total, 1)
    assert.equal(res.list.length, 1)
    assert.deepEqual(res.list[0], {
      id: 21,
      orderNo: 'SO202612220001',
      customerId: 9,
      customerName: '星河商贸',
      warehouseId: 2,
      warehouseName: '二号华东仓',
      status: 4,
      statusName: '已出库',
      commercialModel: null,
      totalAmount: 2400,
      returnableLineCount: 3,
      createdAt: '2026-12-22 10:00:00',
    })

    assert.equal(queries.length, 2)
    for (const q of queries) {
      assert.match(q.sql, /ROUND\(ship\.shipped_qty - COALESCE\(ret\.returned_qty, 0\), 2\) > 0/)
      assert.match(q.sql, /ROUND\(m\.source_qty - COALESCE\(kret\.returned_qty, 0\), 2\) > 0/)
      assert.match(q.sql, /so\.deleted_at IS NULL/)
      assert.match(q.sql, /so\.status <> 5/)
      assert.match(q.sql, /so\.warehouse_id IN \(\?\)/)
      assert.match(q.sql, /NOT EXISTS \(SELECT 1 FROM sale_order_items soi_scope/)
      assert.match(q.sql, /soi2\.article_number LIKE \?/)
    }
    assert.deepEqual(queries[0].params, [[2], [2], 9, 2, 2, '%星河%', '%星河%', '%星河%', '%星河%', '%星河%'])
    assert.deepEqual(queries[1].params, [[2], [2], 9, 2, 2, '%星河%', '%星河%', '%星河%', '%星河%', '%星河%', 200, 0])

    // Negative: empty warehouse scope must force 1=0 (never leak other warehouses)
    queries.length = 0
    await svc.listSaleSourceOrders({ scopeWarehouseIds: [] })
    assert.match(queries[0].sql, /\b1=0\b/)
  } finally {
    delete require.cache[servicePath]
    if (origDb) require.cache[dbPath] = origDb
    else delete require.cache[dbPath]
  }
})

async function sourceCase({ scope, lines, failRollback = false }) {
  const calls = []
  const head = { id: 71, order_no: 'T71', warehouse_id: 1, customer_id: 8, commercial_model: 'kit-v1', commercial_revision: 3 }
  async function read(sql, params) {
    if (sql.includes('FROM sale_orders WHERE order_no=?')) {
      assert.deepEqual(params, ['T71'])
      calls.push('header')
      return [[head]]
    }
    assert.deepEqual(params, [71])
    if (sql.includes('FROM sale_orders WHERE id=?')) { calls.push('scope'); return [[head]] }
    if (sql.includes('FROM sale_order_items WHERE order_id=?')) {
      calls.push('all-lines')
      return [lines.map(warehouse_id => ({ warehouse_id }))]
    }
    if (sql.includes('FROM sale_dispatch_component_money')) calls.push('money')
    else if (sql.includes('FROM sale_return_items')) calls.push('returned')
    else if (sql.includes('FROM sale_commercial_refund_receipts')) calls.push('refunded')
    else assert.fail('未建模的来源查询 ' + sql)
    return [[]]
  }
  const connection = {
    async query(sql, args) {
      if (/^(SET TRANSACTION|START TRANSACTION)/.test(sql)) { calls.push(sql); return [[]] }
      return read(sql, args)
    },
    async commit() { calls.push('commit') },
    async rollback() { calls.push('rollback'); if (failRollback) throw Error('rollback failed') },
    destroy() { calls.push('destroy') },
    release() { calls.push('release') },
  }
  const pool = {
    async getConnection() { calls.push('acquire'); return connection },
    async query(...args) { calls.push('outside'); return read(...args) },
  }
  const originalDb = require.cache[dbPath]
  const originalService = require.cache[servicePath]
  delete require.cache[servicePath]
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { pool } }
  try {
    const service = require(servicePath)
    const result = await service.loadSaleSourceOrderByNo('T71', scope)
    return { calls, result }
  } catch (error) {
    return { calls, error }
  } finally {
    if (originalDb) require.cache[dbPath] = originalDb
    else delete require.cache[dbPath]
    if (originalService) require.cache[servicePath] = originalService
    else delete require.cache[servicePath]
  }
}

const startSource = ['acquire', 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ', 'START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY', 'header']

test('销退按号读取含套件销售单，未发出的异仓行也先于成交依据检查', async () => {
  for (const failRollback of [false, true]) {
    const { calls, result, error } = await sourceCase({ scope: [1], lines: [1, null, 2], failRollback })
    assert.equal(result, undefined)
    assert.equal(error?.code, 'WAREHOUSE_SCOPE_DENIED')
    assert.equal(error?.statusCode, 403)
    assert.deepEqual(calls, [...startSource, 'scope', 'all-lines', 'rollback', failRollback ? 'destroy' : 'release'])
  }
})

test('销退整单可见时，空行仓归头仓，成交及可退依据使用同一只读快照', async () => {
  for (const scope of [[1, 2], null]) {
    const { calls, result, error } = await sourceCase({ scope, lines: [null, 2] })
    assert.ifError(error)
    assert.equal(result.id, 71)
    assert.equal(result.commercialRevision, 3)
    assert.deepEqual(result.items, [])
    assert.deepEqual(calls, [...startSource, ...(scope ? ['scope', 'all-lines'] : []), 'money', 'returned', 'refunded', 'commit', 'release'])
  }
})

test('空仓范围或仅有行仓权限时，原单头仓不可见，也不读明细', async () => {
  for (const scope of [[], [2]]) {
    const { calls, result, error } = await sourceCase({ scope, lines: [2] })
    assert.equal(result, undefined)
    assert.equal(error?.code, 'WAREHOUSE_SCOPE_DENIED')
    assert.deepEqual(calls, [...startSource, 'rollback', 'release'])
  }
})
