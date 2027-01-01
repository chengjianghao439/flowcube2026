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
  if (file.endsWith('/inventory.aging.js')) {
    require('./helpers/readSnapshotFixture').attachReadSnapshot(pool)
    const read = pool.query
    pool.query = async (sql, params) => {
      const result = await read(sql, params)
      if (sql.includes('GROUP BY age_bucket')) return [[{ age_bucket: '0-30', unit: '米', sku_count: 751,
        total_qty: 751, total_value: 751, zero_cost_count: 0, as_of: '2026-02-28' }]]
      if (sql.includes('AS pair_count')) return [[{ pair_count: 751 }]]
      return result
    }
  }
  const scope = load('backend/src/utils/warehouseScope.js', { '../config/db': { pool } })
  return { calls, svc: load(file, {
    '../../config/db': { pool }, '../../utils/warehouseScope': scope, '../../utils/codeGenerator': {},
    '../../utils/saleDocumentScope': load('backend/src/utils/saleDocumentScope.js', { './warehouseScope': scope }),
    './logistics.direct': {}, './finance-accounts.service': {}, '../accounting/finance-period.guard': {},
    '../../utils/logger': {}, '../../utils/statusTransition': {}, '../../utils/selfApprove': {}, '../../engine/containerEngine': { CONTAINER_STATUS: {} },
    '../../utils/operationRequest': {},
  }) }
}
test('运费列表与总数按相同核对状态筛选，区分字符串 0 和 1', async () => {
  for (const [input, expected] of [
    ['0', 0], ['false', 0], [false, 0], [0, 0], ['1', 1], ['true', 1], [true, 1], [1, 1],
    ['', null], [null, null], [undefined, null],
  ]) {
    const { svc, calls } = fixture('backend/src/modules/logistics/logistics.freight.js')
    await svc.listFreightBills({ carrierId: 8, billPeriod: '2026-10', reconciled: input })
    assert.equal(calls.length, 2)
    for (const { sql, params } of calls) {
      assert.equal(sql.includes('b.reconciled = ?'), expected !== null)
      assert.deepEqual([...params].slice(0, expected === null ? 2 : 3), expected === null
        ? [8, '2026-10'] : [8, '2026-10', expected])
    }
  }
  const { svc, calls } = fixture('backend/src/modules/logistics/logistics.freight.js')
  for (const input of ['2', 'anything', ['0', '1']]) {
    await assert.rejects(svc.listFreightBills({ reconciled: input }), { statusCode: 400 })
  }
  assert.equal(calls.length, 0)
})

test('运费批导按行反馈输入错误，内部异常不能泄露到导入结果', async () => {
  const { svc } = fixture('backend/src/modules/logistics/logistics.freight.js')
  // 该夹具没有 getConnection，最后一行会遇到非业务异常。
  const batch = { carrierId: 8, billPeriod: '2026-10', actualFreight: 3 }
  const result = await svc.importFreightBills([
    { ...batch, trackingNo: 'A', billPeriod: '2026-13' },
    { ...batch, trackingNo: 'B', actualFreight: 1.001 },
    { ...batch, trackingNo: 'C' },
  ])
  assert.equal(result.imported, 0)
  assert.deepEqual(Array.from(result.errors, e => e.index), [1, 2, 3])
  assert.match(result.errors[0].message, /账期/)
  assert.match(result.errors[1].message, /两位小数/)
  assert.equal(result.errors[2].message, '该行导入结果未确认，请核对运费账单后再试')
})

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
      if (source.startsWith('inventory/inventory.') && sql.includes('GROUP BY age_bucket')) {
        assert.match(sql, /GROUP BY age_bucket, c\.product_id/)
        assert.match(sql, /GROUP BY age_bucket, unit_key/)
        return [[{ age_bucket: '0-30', unit: '米', sku_count: 749, total_qty: 750,
          total_value: 750, zero_cost_count: 0, as_of: '2026-02-28' }]]
      }
      if (source.startsWith('inventory/inventory.') && sql.includes('AS pair_count')) {
        assert.match(sql, /COUNT\(\*\) OVER\(\) AS pair_count/)
        return [[{ pair_count: 750 }]]
      }
      if (source.startsWith('inventory/inventory.') && sql.includes('COUNT(*) OVER() AS total')) {
        return [[{ total: 750, product_id: 1, warehouse_id: 6, quantity: '0.30', reserved: '0.10' }]]
      }
      if (source.startsWith('disposal/disposal.') && sql.includes('COUNT(*) AS total FROM eligible')) {
        assert.match(sql, /FROM eligible ORDER BY total_value DESC/)
        return [[{ total: 750, product_id: null }]]
      }
      if (source === 'portal/portal.controller' && sql.includes('FROM reconciliation_statements s')) {
        assert.match(sql, /s\.type=2 AND \(s\.party_id=\? OR \(s\.party_id IS NULL AND EXISTS/)
        assert.match(sql, /AND NOT EXISTS[\s\S]*co\.customer_id IS NULL OR co\.customer_id<>\?/)
        assert.deepEqual(params.slice(0, -2), [2, 413, 413, 413])
        assert.match(sql, /COUNT\(\*\) AS row_count FROM scoped/)
        return [[{ id: null, row_count: 750 }]]
      }
      if (/LIMIT\s+\?\s+OFFSET\s+\?/i.test(sql)) return [[]]
      if (source === 'portal/portal.controller' && sql.startsWith('SELECT id, name FROM sale_customers')) {
        assert.deepEqual(params, [413])
        return [[{ id: 413, name: '合成客户' }]]
      }
      if (sql.includes('AS quantity_unit')) return [[{ quantity_unit: '件', matched_rows: 750, total_on_hand: 800, total_reserved: 50 }]]
      if (sql.includes('AS total_on_hand')) return [[{ total: 750, total_skus: 4, total_on_hand: 800, total_reserved: 50 }]]
      if (/\bAS\s+total\b/i.test(sql)) return [[{ total: 750 }]]
      return [[]]
    },
  }
  const base = path.join(root, 'backend/src')
  const read = loader(new Map([
    [path.join(base, 'config/db.js'), { pool }],
    [path.join(base, 'config/env.js'), { env: { NODE_ENV: 'test' } }],
  ]))
  require('./helpers/readSnapshotFixture').attachReadSnapshot(pool)
  return { calls, service: read(path.join(base, 'modules', source + '.js')) }
}

const listServices = [
  ['carriers/carriers.service', 'findAll'],
  ['customers/customers.service', 'findAll'],
  ['credit-overrides/credit-overrides.service', 'findAll'],
  ['hr/hr.service', 'listEmployees', 'listPayrolls'],
  ['procurement/procurement.service', 'listPlans'],
  ['warehouse-tasks/warehouse-tasks.service', 'listShortagesPaged'],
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

const parseListQuery = createRequire(path.join(root, 'backend/package.json'))('express')().get('query parser fn')
const controllerMethods = {
  findAll: 'list', getSuggestions: 'suggestions', getStock: 'stock', getLogs: 'logs', getOverview: 'overview',
  findForFinder: 'finder', findAllPR: 'listPR', findAllSR: 'listSR',
  listEmployees: 'employeeList', listPayrolls: 'payrollList', listPlans: 'list', listShortagesPaged: 'listShortages',
}

function listRequest(source, handler, pda) {
  const { calls, service: controller } = listFixture(source)
  async function request(raw) {
    calls.length = 0
    const query = parseListQuery(source === 'portal/portal.controller' ? 'customerId=413&' + raw : raw)
    const req = { query, user: { userId: 712, warehouseIds: [6, 7] }, pda }
    const res = {
      status(code) { this.statusCode = code; return this },
      json(data) { this.body = JSON.parse(JSON.stringify(data)) },
    }
    await controller[handler](req, res, err => { throw err })
    assert.equal(res.statusCode, 200)
    assert.equal(res.body.success, true)
    if (source === 'stock-outbound/stock-outbound.controller') {
      const { list, page, pageSize, total } = res.body.data
      assert.ok(Array.isArray(list))
      return { page, pageSize, total }
    }
    return res.body.data.pagination
  }
  return { calls, request }
}

const listControllers = listServices.map(([source, ...methods]) => [
  source.replace(/\.(service|query)$/, '.controller').replace(/returns-(purchase|sale)\./, 'returns.'),
  ...methods.map(method => controllerMethods[method]),
])
for (const [controller, ...handlers] of [
  ...listControllers,
  ['inventory/inventory.controller', 'inventoryAging', 'replenishment'],
  ['portal/portal.controller', 'statements'],
  ['stock-outbound/stock-outbound.controller', 'list'],
  ['logistics/logistics.controller', 'list', 'listBills', 'listSettlements'],
]) {
  for (const handler of handlers) {
    const strict = controller === 'logistics/logistics.controller' || handler === 'inventoryAging'
    const label = controller + '.' + handler
    test(label + ' 保留缺省页长、空串、零、负整数处理与页长上限', async () => {
      const { calls, request } = listRequest(controller, handler)
      const fallback = { suggestions: 50, finder: 15 }[handler] ?? 20
      // 操作日志原来仅未传时用 30，显式传 0 或空串仍由普通分页回落到 20。
      const defaultSize = controller === 'oplogs/oplogs.controller' ? 30 : fallback
      const negative = [['page=-3&pageSize=-2', 1, 1], ['page=-3&pageSize=7', 1, 7], ['page=2&pageSize=-2', 2, 1]]
      // 库龄、运单、运费账单和结算的服务要求正整数，不提前把负数改成 1。
      if (strict) {
        for (const [query] of negative) {
          await assert.rejects(request(query), invalidPageError, query)
          assert.equal(calls.length, 0, query)
        }
      }
      for (const [query, page, pageSize] of [
        ['', 1, defaultSize], ['page=&pageSize=', 1, fallback], ['page=%20&pageSize=%20', 1, fallback],
        ['page=0&pageSize=0', 1, fallback], ...(strict ? [] : negative),
        ['page=%2002%20&pageSize=015', 2, 15], ['page=2&pageSize=99999', 2, 500],
      ]) {
        if (handler === 'replenishment') {
          // 按批读取可见仓的补货候选，排序后内存分页。空候选时只查一次，90 天是补货模式的默认值。
          assert.deepEqual(await request(query), { page, pageSize, total: 0 }, query)
          assert.equal(calls.length, 1)
          assert.match(calls[0].sql, /LIMIT 500 OFFSET \?/)
          assert.deepEqual(calls[0].params, [90, 45, 90, [6, 7], 0])
          continue
        }
        assert.deepEqual(await request(query), { page, pageSize, total: 750 }, query)
        const reads = calls.filter(q => /LIMIT\s+\?\s+OFFSET\s+\?/i.test(q.sql))
        assert.equal(reads.length, 1)
        assert.deepEqual(reads[0].params.slice(-2), [pageSize, (page - 1) * pageSize])
      }
    })

    test(label + ' 拒绝小数、杂字符、重复参数和数组，偏移溢出不查分页数据', async () => {
      const { calls, request } = listRequest(controller, handler)
      for (const field of ['page', 'pageSize']) {
        for (const suffix of ['=2.5', '=x', '=2x', '=1e309', '=9007199254740992', '=2&' + field + '=3', '[]=2', '[id]=2']) {
          const query = field + suffix
          await assert.rejects(request(query), invalidPageError, query)
          assert.equal(calls.length, 0, query)
        }
      }
      // 页码自身合法、偏移量溢出。门户会先读客户身份，不能进入对账单查询。
      await assert.rejects(request('page=9007199254740991&pageSize=500'), invalidPageError)
      assert.equal(calls.length, controller === 'portal/portal.controller' ? 1 : 0)
      if (calls.length) assert.match(calls[0].sql, /^SELECT id, name FROM sale_customers/)
    })
  }
}

test('统一补货分页保留预测模式、关键词与授权仓范围', async () => {
  const { calls, request } = listRequest('inventory/inventory.controller', 'replenishment')
  const page = await request('page=2&pageSize=11&mode=unified&keyword=ABC&scopeWarehouseIds[]=8')
  assert.deepEqual(page, { page: 2, pageSize: 11, total: 0 })
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].params, [30, 15, 30, '%ABC%', '%ABC%', [6, 7], 0])
})

test('PDA 设备管理沿用兼容分页，有限整数归一、作用域和 SQL 取值保持一致', async () => {
  // 对应 audit-remediation-pda.smoke.test.js 的 200 约定。设备管理有自己的整数转换规则。
  const { request, calls } = listRequest('pda-devices/pda-devices.controller', 'list')
  for (const [query, page, pageSize] of [
    ['', 1, 20], ['page=1&pageSize=1000000', 1, 500], ['page=-2&pageSize=-1', 1, 1],
    ['page=1.5&pageSize=2.5', 1, 2], ['page=2.9&pageSize=3.5', 2, 3],
    ['page=Infinity&pageSize=Infinity', 1, 20], ['page=invalid&pageSize=invalid', 1, 20],
    ['page=1&page=2&pageSize=2&pageSize=3', 1, 20], ['page=9007199254740992&pageSize=4', 1, 4],
  ]) {
    assert.deepEqual(await request(query + '&scopeWarehouseIds[]=8'), { page, pageSize, total: 750 }, query)
    assert.equal(calls.length, 2)
    for (const { params } of calls) assert.deepEqual(params.filter(Array.isArray), [[6, 7]])
    assert.deepEqual(calls[0].params.slice(-2), [pageSize, (page - 1) * pageSize])
  }
  await assert.rejects(request('page=9007199254740991&pageSize=500'), invalidPageError)
  assert.equal(calls.length, 0)
})

test('分页仅取页码和页长，列表和总数保留原仓库范围及业务筛选', async () => {
  for (const [source, handler, expected] of [
    ['credit-overrides/credit-overrides.controller', 'list', [6, 7]],
    ['procurement/procurement.controller', 'list', [6, 7]],
    ['logistics/logistics.controller', 'list', [6, 7]],
    ['stock-outbound/stock-outbound.controller', 'list', [6]],
    ['warehouse-tasks/warehouse-tasks.controller', 'listShortages', [6]],
  ]) {
    const { calls, request } = listRequest(source, handler, { warehouseId: 6 })
    await request('page=2&pageSize=15&scopeWarehouseIds[]=8&warehouseIds[]=8&keyword=ABC')
    const filtered = calls.filter(q => /LIMIT|AS total\b/.test(q.sql))
    assert.equal(filtered.length, 2, source)
    for (const { params } of filtered) {
      const scopes = params.filter(Array.isArray)
      assert.ok(scopes.length > 0 && params.includes('%ABC%'), source)
      for (const scope of scopes) assert.deepEqual(scope, expected, source)
    }
  }
})

test('其他出库的 PDA 待处理队列仍用 100 条默认值和 200 条上限，保留设备仓交集', async () => {
  const { request, calls } = listRequest('stock-outbound/stock-outbound.controller', 'pending', { warehouseId: 6 })
  for (const [query, page, pageSize] of [['', 1, 100], ['page=2&pageSize=500', 2, 200]]) {
    assert.deepEqual(await request(query), { page, pageSize, total: 750 })
    assert.equal(calls.length, 2)
    for (const { params } of calls) assert.deepEqual(params.filter(Array.isArray), [[6]])
  }
})

test('普通分页不透传查询中的仓库授权，保留账号与 PDA 交集和显式筛选', async () => {
  const { calls, request } = listRequest('racks/racks.controller', 'list', { warehouseId: 6 })
  await request('page=2&pageSize=15&scopeWarehouseIds[]=8&keyword=A&zone=B')
  assert.equal(calls.length, 2)
  for (const { sql, params } of calls) {
    assert.match(sql, /r\.warehouse_id IN \(\?\)/)
    assert.deepEqual(params.filter(Array.isArray), [[6]])
    assert.ok(params.includes('%A%') && params.includes('B'))
  }
})

function creditWarningFixture(customers) {
  // 两个客户的实际占用略有差异，按现有四位占用率口径均为 1.1000。
  const rows = customers ?? [
    [400, 14000], [300, 13000], [200, 12000], [30, 11500], [2, 11000.01], [10, 11000.02],
    [5, 10000], [6, 9000], [7, 8990],
  ].map(([id, used]) => ({ id, used, credit_limit: 10000, name: '合成客户' + id }))
  let reverse = false
  const base = path.join(root, 'backend/src')
  const pool = {
    async query(sql) {
      assert.match(sql, /^\s*SELECT\b/i)
      assert.match(sql, /FROM sale_customers c/)
      if (customers) {
        assert.match(sql, /c.credit_limit IS NOT NULL/)
        assert.doesNotMatch(sql, /c.credit_limit > 0/)
      }
      // 数据保持不变，相邻读取以不同顺序返回。
      const result = reverse ? [...rows].reverse() : [...rows]
      reverse = !reverse
      return [result]
    },
  }
  const read = loader(new Map([
    [path.join(base, 'config/db.js'), { pool }],
    [path.join(base, 'config/env.js'), { env: { NODE_ENV: 'test' } }],
  ]))
  return read(path.join(base, 'modules/dashboard/dashboard.service.js')).getCreditWarning
}

test('授信超限明细并列跨页时按客户编号稳定区分，不丢客户、不改变四位占用率排序', async () => {
  const getCreditWarning = creditWarningFixture()
  const first = await getCreditWarning({ page: 1, pageSize: 5 })
  const second = await getCreditWarning({ page: 2, pageSize: 5 })
  assert.deepEqual(first.pagination, { page: 1, pageSize: 5, total: 6 })
  assert.deepEqual(second.pagination, { page: 2, pageSize: 5, total: 6 })
  const customers = [...first.list, ...second.list]
  assert.deepEqual(customers.map(row => row.customerId), [400, 300, 200, 30, 2, 10])
  assert.deepEqual(customers.slice(-2).map(row => [row.usageRate, row.usageRatePct, row.used]), [
    [1.1, 110, 11000.01], [1.1, 110, 11000.02],
  ])
})

test('授信预警前五客户并列仍稳定，超限和高占用档位保持不变', async () => {
  const getCreditWarning = creditWarningFixture()
  for (let i = 0; i < 2; i++) {
    const summary = await getCreditWarning()
    assert.equal(summary.totalCustomers, 9)
    assert.equal(summary.overCount, 6)
    assert.equal(summary.highRiskCount, 2)
    assert.deepEqual(summary.top.map(row => row.customerId), [400, 300, 200, 30, 2])
  }
})

test('零授信有用信仍超限，未启用不计入，按实际金额判断九成界线并保留明确差额', async () => {
  const read = creditWarningFixture([
    { id: 1, credit_limit: '0.0000', used: '0.0001' },
    { id: 2, credit_limit: '100.0000', used: '89.9999' },
    { id: 3, credit_limit: '100.0000', used: '90.0000' },
    { id: 4, credit_limit: '100.0000', used: '100.0001' },
    { id: 5, credit_limit: '1.0000', used: '0.00001' },
  ])
  const summary = await read()
  assert.equal(summary.totalCustomers, 4)
  assert.equal(summary.highRiskCount, 1)
  assert.equal(summary.overCount, 2)
  const over = await read({ page: 1, pageSize: 10 })
  assert.equal(over.pagination.total, 2)
  assert.deepEqual(over.list.map(row => [row.customerId, row.overAmount, row.usageRate, row.usageRatePct]), [
    [1, 0.0001, null, null], [4, 0.0001, 1, 100],
  ])
})

test('库存、往来对账、经营指标和交易明细均传递账号与作业仓的交集', async () => {
  const calls = []
  const handlers = {
    purchase: 'purchaseStats', sale: 'saleStats', inventory: 'inventoryStats', pdaPerformance: 'pdaPerformance',
    wavePerformance: 'wavePerformance', warehouseOps: 'warehouseOps', roleWorkbench: 'roleWorkbench',
    reconciliation: 'reconciliationReport', avgCostReconciliation: 'avgCostReconciliation',
    profitAnalysis: 'profitAnalysis', kpi: 'kpiMetrics', purchasePriceTrend: 'purchasePriceTrend',
    saleTrade: 'querySaleTrade', purchaseTrade: 'queryPurchaseTrade',
    customerProfile: 'getCustomerProfile', supplierProfile: 'getSupplierProfile',
  }
  const service = Object.fromEntries(Object.entries(handlers).map(([handler, method]) => [method, (...args) => {
    const direct = ['pdaPerformance', 'warehouseOps', 'roleWorkbench'].includes(handler)
    const options = handler.endsWith('Profile') ? args[1] : args[0]
    calls.push({ handler, scope: direct ? options : options.scopeWarehouseIds })
    return {}
  }]))
  const ctrl = load('backend/src/modules/reports/reports.controller.js', {
    '../../middleware/auth': { hasPermission(req, permission) {
      assert.equal(permission, 'inventory.view')
      return req.user.roleId === 1
    } },
    '../../utils/response': { successResponse() {} }, './reports.service': service,
  })
  for (const [account, device, expected] of [
    [[8, 9], undefined, [8, 9]], [null, undefined, null], [[8, 9], 8, [8]], [null, 8, [8]],
    [[9], 8, []], [[], 8, []], [[8, 9], null, []], [undefined, 8, []], [[8, 9], 0, []],
    [undefined, undefined, []], [[8, 9], 8.5, []], [null, '8', []],
  ]) {
    for (const handler of Object.keys(handlers)) {
      const req = { user: { roleId: 1, warehouseIds: account }, params: { id: 1 }, query: { scopeWarehouseIds: [55] } }
      if (device !== undefined) req.pda = { warehouseId: device }
      await ctrl[handler](req, {}, e => { throw e })
      assert.deepEqual(calls.pop(), { handler, scope: expected })
    }
  }
})

test('预占对账仅取当前库存查看权限，不接受查询参数或校正权限替代', async () => {
  const calls = []
  const ctrl = load('backend/src/modules/reports/reports.controller.js', {
    '../../utils/response': { successResponse() {} },
    '../../middleware/auth': { hasPermission(req, permission) {
      assert.equal(permission, 'inventory.view')
      return req.user.permissions.includes(permission)
    } },
    './reports.service': { avgCostReconciliation(options) { calls.push(options) } },
  })
  for (const [permissions, expected] of [[[], false], [['inventory.adjust'], false], [['inventory.view'], true]]) {
    const user = { permissions, warehouseIds: [8, 9] }
    const query = { includeReserved: String(!expected), scopeWarehouseIds: [9] }
    await ctrl.avgCostReconciliation({ user, query, pda: { warehouseId: 8 } }, {}, e => { throw e })
    assert.equal(calls.length, 1)
    const options = calls.pop()
    assert.deepEqual(options.scopeWarehouseIds, [8])
    assert.equal(options.includeReserved, expected)
  }
})

test('出库和处置筛选无效在业务 SQL 前拒绝，不扩大为授权内全部数据', async () => {
  for (const [source, handler, extra] of [
    ['stock-outbound/stock-outbound.controller', 'list', ['status=5']],
    ['disposal/disposal.controller', 'list', ['status=7', 'startDate=2026-02-29', 'startDate=2026-10-03&endDate=2026-10-02']],
    ['disposal/disposal.controller', 'suggestions', ['staleDays=0', 'staleDays=1.5']],
  ]) {
    const { request, calls } = listRequest(source, handler, { warehouseId: 6 })
    for (const query of ['warehouseId=bad', 'warehouseId=0', 'warehouseId=6&warehouseId=7', 'warehouseId[]=7',
      'keyword=AA&keyword=CC', 'keyword[0]=CC', ...extra]) {
      await assert.rejects(request(query), { statusCode: 400 }, query)
      assert.equal(calls.length, 0, query)
    }
    await request('warehouseId=6&keyword=ABC&page=2&pageSize=3')
    const reads = calls.filter(row => /AS total\b|LIMIT \? OFFSET \?/.test(row.sql))
    if (handler === 'suggestions') {
      assert.equal(reads.length, 1)
      assert.match(reads[0].sql, /COUNT\(\*\) AS total FROM eligible/)
      assert.match(reads[0].sql, /FROM eligible ORDER BY total_value DESC/)
    } else assert.equal(reads.length, 2)
    for (const { params } of reads) {
      assert.ok(params.includes(6))
      assert.ok(params.includes('%ABC%'))
      assert.deepEqual(params.filter(Array.isArray), [[6]])
    }
  }
})
