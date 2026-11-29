'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { createRequire } = require('node:module')

const root = path.resolve(__dirname, '..')

function loadCjs(relPath, overrides = {}) {
  const fullPath = path.join(root, relPath)
  const realRequire = createRequire(fullPath)
  const mod = { exports: {} }
  const code = fs.readFileSync(fullPath, 'utf8')
  const customRequire = (id) => (Object.prototype.hasOwnProperty.call(overrides, id) ? overrides[id] : realRequire(id))
  vm.runInNewContext(code, { module: mod, exports: mod.exports, require: customRequire, __filename: fullPath, __dirname: path.dirname(fullPath), process, console, Date, Map, Set, Array, Promise, setTimeout, clearTimeout }, { filename: fullPath })
  return mod.exports
}

test('fulfillment syncDocument 事项无变化时不申请事务连接也不加 FOR UPDATE 锁', async () => {
  let getConnCalls = 0
  const queries = []
  const worker = loadCjs('backend/src/modules/fulfillment/fulfillment.worker.js', {
    '../../config/db': {
      pool: {
        async query(sql) {
          queries.push(sql)
          if (sql.includes('FROM sale_orders')) return [[{ id: 10, deleted_at: null, status: 2, operator_id: 1 }]]
          if (sql.includes('FROM order_fulfillment_issues')) return [[{ id: 1, source_key: 'shortage:1', status: 'open', reason: '缺货 2 件' }]]
          return [[]]
        },
        async getConnection() {
          getConnCalls += 1
          throw new Error('事项无变化时不应开启写事务或加 FOR UPDATE 锁')
        },
      },
    },
    './fulfillment.access': { definitions: { sale: { table: 'sale_orders' } }, eligibleOwners: async () => [] },
    './fulfillment.detect': { detect: async () => [{ key: 'shortage:1', title: '销售供应未覆盖', reason: '缺货 2 件', actionPath: '/sale/10', dueDate: '2026-11-30' }] },
    './fulfillment.events': { event: async () => {} },
    './fulfillment.fallback': { fulfillmentFallback: { run: async () => {} } },
    '../../utils/logger': { error() {}, info() {}, warn() {} },
  })

  await worker.syncDocument('sale', 10)
  assert.equal(getConnCalls, 0)
  assert.equal(queries.some(sql => sql.includes('FOR UPDATE')), false)
})

test('searchGlobal 限制同时在途数据库查询并发不超过 4 路', async () => {
  let inFlight = 0
  let maxInFlight = 0
  const search = loadCjs('backend/src/modules/search/search.service.js', {
    '../../config/db': {
      pool: {
        async query() {
          inFlight += 1
          if (inFlight > maxInFlight) maxInFlight = inFlight
          await new Promise(resolve => setTimeout(resolve, 10))
          inFlight -= 1
          return [[]]
        },
      },
    },
    '../../utils/productSearch': { productSearch: () => ({ where: '1=1', whereParams: [], select: '', selectParams: [] }) },
    '../../utils/sqlIdentifiers': { assertSqlIdentifier() {}, assertSqlColumnList() {} },
  })

  await search.searchGlobal('SO2026', null, { user: { roleId: 1, userId: 1, permissions: [] } })
  assert.ok(maxInFlight >= 1 && maxInFlight <= 4, `预期并发 <= 4，实际 ${maxInFlight}`)
})

test('errorHandler 将 MySQL 死锁与锁等待超时映射为 409/503 友好重试提示', () => {
  const errorHandler = loadCjs('backend/src/middleware/errorHandler.js', {
    '../utils/logger': { warn() {}, error() {}, info() {} },
    '../config/env': { env: { SENTRY_DSN: '', NODE_ENV: 'test' } },
    '../utils/errorTracking': { initializeErrorTracking() {}, captureUnexpectedError() {} },
  })
  const makeRes = () => {
    const out = { statusCode: 0, body: null }
    return {
      out,
      status(code) { out.statusCode = code; return this },
      json(body) { out.body = body; return this },
    }
  }
  const r1 = makeRes()
  errorHandler({ code: 'ER_LOCK_DEADLOCK', errno: 1213, message: 'Deadlock found' }, { path: '/api/sale/1' }, r1)
  assert.equal(r1.out.statusCode, 409)
  assert.equal(r1.out.body.code, 'DB_LOCK_CONFLICT')

  const r2 = makeRes()
  errorHandler({ code: 'ER_LOCK_WAIT_TIMEOUT', errno: 1205, message: 'Lock wait timeout exceeded' }, { path: '/api/sale/1' }, r2)
  assert.equal(r2.out.statusCode, 503)
  assert.equal(r2.out.body.code, 'DB_LOCK_TIMEOUT')
})
