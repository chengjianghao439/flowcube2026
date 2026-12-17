'use strict'
const { test } = require('node:test'), assert = require('node:assert/strict')
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm')
const { createRequire } = require('node:module')
const root = path.resolve(__dirname, '..')
function load(rel, mocks) {
  const file = path.join(root, rel), module = { exports: {} }, real = createRequire(file)
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), { module, exports: module.exports, require: n => Object.hasOwn(mocks, n) ? mocks[n] : real(n) }, { filename: file })
  return module.exports
}
function fixture(file) {
  const calls = [], pool = { query: async (sql, params) => { calls.push({ sql, params }); return /COUNT\(\*\)|COALESCE\(SUM/.test(sql) ? [[{ total: 0 }]] : [[]] } }
  const scope = load('backend/src/utils/warehouseScope.js', { '../config/db': { pool } })
  return { calls, svc: load(file, {
    '../../config/db': { pool }, '../../utils/warehouseScope': scope, '../../utils/codeGenerator': {},
    '../../utils/saleDocumentScope': load('backend/src/utils/saleDocumentScope.js', { './warehouseScope': scope }),
    './logistics.direct': {}, './finance-accounts.service': {}, '../accounting/finance-period.guard': {},
    '../../utils/logger': {}, '../../utils/statusTransition': {}, '../../utils/selfApprove': {}, '../../engine/containerEngine': { CONTAINER_STATUS: {} },
    '../../utils/operationRequest': {},
  }) }
}
for (const [file, method, cap] of [
  ['backend/src/modules/logistics/logistics.service.js', 'listWaybills', 500],
  ['backend/src/modules/logistics/logistics.freight.js', 'listFreightBills', 500],
  ['backend/src/modules/logistics/logistics.freight.js', 'listSettlements', 500],
  ['backend/src/modules/finance/expense-claims.service.js', 'findAll', 500],
  ['backend/src/modules/inventory/inventory.aging.js', 'getInventoryAging', 500],
  ['backend/src/modules/reports/reports.query.js', 'fetchReconciliationRows', 200],
]) {
  test(`${method} bounds pageSize at the service boundary`, async () => {
    const h = fixture(file)
    await h.svc[method]({ page: 2, pageSize: 999999 })
    const q = h.calls.find(c => /LIMIT \? OFFSET \?/.test(c.sql))
    assert.equal(q.params.at(-2), cap)
    assert.equal(q.params.at(-1), cap)
  })
  test(`${method} rejects non-integer, non-finite and unsafe pagination before SQL`, async () => {
    for (const options of [{ pageSize: Infinity }, { pageSize: 1.5 }, { page: NaN }, { page: 'x' }, { page: Number.MAX_SAFE_INTEGER, pageSize: 500 }]) {
      const h = fixture(file)
      await assert.rejects(() => h.svc[method](options), e => e.statusCode === 400)
      assert.equal(h.calls.length, 0)
    }
  })
}
test('reconciliation summary+count and rows apply identical authoritative source-warehouse predicates', async () => {
  for (const scopeWarehouseIds of [[2], []]) {
    const h = fixture('backend/src/modules/reports/reports.query.js')
    await h.svc.fetchReconciliationRows({ type: 2, scopeWarehouseIds })
    assert.equal(h.calls.length, 2)
    for (const q of h.calls) {
      if (!scopeWarehouseIds.length) assert.match(q.sql, /1=0/)
      else {
        assert.match(q.sql, /EXISTS.*purchase_orders/s)
        assert.match(q.sql, /EXISTS.*sale_orders/s)
        assert.match(q.sql, /sale_order_items/)
        assert.equal(q.params.filter(p => Array.isArray(p)).length, 3)
      }
    }
  }
})
test('reconciliation controller forwards trusted scope and public pagination', async () => {
  let options
  const svc = load('backend/src/modules/reports/reports.controller.js', { '../../utils/response': { successResponse: () => {} }, './reports.service': { reconciliationReport: async q => { options = q; return {} } } })
  await svc.reconciliation({ query: { page: 2, pageSize: 75, scopeWarehouseIds: [9] }, user: { warehouseIds: [2] } }, { json: () => {} }, e => { throw e })
  assert.equal(options.scopeWarehouseIds[0], 2)
  assert.equal(Number(options.page), 2)
  assert.equal(Number(options.pageSize), 75)
})
test('reconciliation export preserves scope/filters and collects all bounded report pages', async () => {
  const conn = { query: async () => {}, commit: async () => {}, release() {} }
  const calls = [], file = 'backend/src/modules/export/export.service.js', filename = path.join(root, file), real = createRequire(filename)
  const source = fs.readFileSync(filename, 'utf8'), module = { exports: {} }
  vm.runInNewContext(source, { module, require: n => {
    if (n === '../reports/reports.service') return { reconciliationReport: async (q, source) => {
      assert.equal(source, conn)
      calls.push(q)
      const start = (q.page - 1) * 200
      return { type: 2, pagination: { total: 450 }, list: Array.from({ length: Math.min(200, 450 - start) }, (_, i) => ({ id: start + i + 1 })) }
    } }
    if (n.startsWith('../') && !n.startsWith('../../')) return {}
    if (n.startsWith('../') && n.endsWith('.service')) return {}
    if (n === '../../config/db') return { pool: { getConnection: async () => conn } }
    if (n === '../../utils/warehouseScope') return {}
    return real(n)
  } }, { filename })
  const result = await module.exports.getReconciliationExportPayload({ type: 2, scopeWarehouseIds: [2], orderNo: 'SO', partyName: '测试', dueStart: '2026-10-01' })
  assert.equal(result.rows.length, 450)
  assert.equal(calls.length, 3)
  for (const q of calls) { assert.equal(q.scopeWarehouseIds[0], 2); assert.equal(q.orderNo, 'SO'); assert.equal(q.partyName, '测试'); assert.equal(q.dueStart, '2026-10-01') }
})

const { loader } = require('./helpers/offlineModuleLoader')
const { normalizePagination } = require('../backend/src/utils/pagination')

test('普通分页保留默认页长、负整数归一、有效数字字符串和 500 行上限', () => {
  assert.deepEqual(normalizePagination(), { page: 1, pageSize: 20, offset: 0 })
  assert.deepEqual(normalizePagination({ page: 0, pageSize: 0 }), { page: 1, pageSize: 20, offset: 0 })
  assert.deepEqual(normalizePagination({ page: null, pageSize: '' }), { page: 1, pageSize: 20, offset: 0 })
  assert.deepEqual(normalizePagination({ page: -3, pageSize: -2 }), { page: 1, pageSize: 1, offset: 0 })
  assert.deepEqual(normalizePagination({ page: '2', pageSize: '999999' }), { page: 2, pageSize: 500, offset: 500 })
  assert.deepEqual(normalizePagination({ page: Number.MAX_SAFE_INTEGER, pageSize: 1 }),
    { page: Number.MAX_SAFE_INTEGER, pageSize: 1, offset: Number.MAX_SAFE_INTEGER - 1 })
})

const invalidPages = [
  { page: 2.5 }, { pageSize: 1.5 }, { page: NaN }, { page: 'x' }, { pageSize: '1e309' },
  { page: Infinity }, { pageSize: -Infinity }, { page: Number.MAX_SAFE_INTEGER, pageSize: 500 },
  { page: Number.MAX_SAFE_INTEGER + 1, pageSize: 1 }, { pageSize: Number.MAX_SAFE_INTEGER + 1 },
]
const invalidPageError = error => error.statusCode === 400 && error.isOperational && error.message === '分页参数无效'

test('普通分页不把数组或布尔值当作页码', () => {
  assert.throws(() => normalizePagination({ page: [2] }), invalidPageError)
  assert.throws(() => normalizePagination({ pageSize: true }), invalidPageError)
})

test('普通分页拒绝非整数、非有限值和不安全的偏移量', () => {
  for (const options of invalidPages) assert.throws(() => normalizePagination(options), invalidPageError)
})

// 通过独立加载器复用真实列表实现，包括中转服务和查询模块，所有传递依赖都用本地数据库替身。
function listFixture(source) {
  const calls = []
  const pool = {
    async query(sql, params = []) {
      calls.push({ sql, params })
      assert.match(sql, /^\s*(SELECT|WITH|SHOW)\b/i)
      if (/LIMIT\s+\?\s+OFFSET\s+\?/i.test(sql)) return [[]]
      if (sql.includes('AS quantity_unit')) return [[{ quantity_unit: '件', matched_rows: 750, total_on_hand: 800, total_reserved: 50 }]]
      if (sql.includes('AS total_on_hand')) return [[{ total_skus: 4, total_on_hand: 800, total_reserved: 50 }]]
      if (/\bAS\s+total\b/i.test(sql)) return [[{ total: 750 }]]
      return [[]]
    },
  }
  const base = path.join(root, 'backend/src')
  const read = loader(new Map([
    [path.join(base, 'config/db.js'), { pool }],
    [path.join(base, 'config/env.js'), { env: { NODE_ENV: 'test' } }],
  ]))
  return { calls, service: read(path.join(base, 'modules', source + '.js')) }
}

const listServices = [
  ['carriers/carriers.service', 'findAll'],
  ['customers/customers.service', 'findAll'],
  ['disposal/disposal.service', 'getSuggestions', 'findAll'],
  ['inbound-tasks/inbound-tasks.query', 'findAll'],
  ['inventory/inventory.service', 'getStock', 'getLogs', 'getOverview'],
  ['locations/locations.service', 'findAll'],
  ['oplogs/oplogs.service', 'findAll'],
  ['picking-waves/picking-waves.service', 'findAll'],
  ['plastic-boxes/plastic-boxes.service', 'findAll'],
  ['price-change/price-change.service', 'findAll'],
  ['products/products.service', 'findForFinder', 'findAll'],
  ['purchase/purchase.service', 'findAll'],
  ['racks/racks.service', 'findAll'],
  ['refunds/refund-orders.service', 'findAll'],
  ['returns/returns-purchase.service', 'findAllPR'],
  ['returns/returns-sale.service', 'findAllSR'],
  ['sale/sale.service', 'findAll'],
  ['stockcheck/stockcheck.query', 'findAll'],
  ['suppliers/suppliers.service', 'findAll'],
  ['transfer/transfer.service', 'findAll'],
  ['users/users.service', 'findAll'],
  ['warehouse-tasks/warehouse-tasks.query', 'findAll'],
  ['warehouses/warehouses.service', 'findAll'],
]
for (const [source, ...methods] of listServices) {
  for (const method of methods) {
    test(source + '.' + method + ' 分页回显与实际查询一致', async () => {
      const { service, calls } = listFixture(source)
      for (const [page, pageSize, effectivePage, limit, offset] of [
        [2, 15, 2, 15, 15],
        [-3, 1000, 1, 500, 0],
        ['2', '1000', 2, 500, 500],
      ]) {
        calls.length = 0
        const result = await service[method]({ page, pageSize, keyword: '合成筛选', scopeWarehouseIds: [6, 7] })
        const reads = calls.filter(q => /LIMIT\s+\?\s+OFFSET\s+\?/i.test(q.sql))
        assert.equal(reads.length, 1)
        assert.deepEqual(reads[0].params.slice(-2), [limit, offset])
        assert.deepEqual(result.pagination, { page: effectivePage, pageSize: limit, total: 750 })
        if (method === 'getOverview') {
          assert.equal(result.stats.totalOnHand, 800)
          if (effectivePage === 1) {
            assert.deepEqual(result.stats.quantitiesByUnit, {
              complete: true, matchedRows: 750, groups: [{ unit: '件', onHand: 800, reserved: 50 }],
            })
          } else assert.equal(result.stats.quantitiesByUnit, undefined)
        }
      }
    })

    test(source + '.' + method + ' 无效分页在首次查询前拒绝', async () => {
      const { service, calls } = listFixture(source)
      for (const options of invalidPages) {
        await assert.rejects(() => service[method]({ ...options, keyword: '合成筛选', scopeWarehouseIds: [6, 7] }), invalidPageError)
        assert.equal(calls.length, 0)
      }
    })
  }
}
