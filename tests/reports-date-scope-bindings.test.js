'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm')
const helpers = require('../backend/src/modules/reports/reports.helpers')
const projection = require('../backend/src/modules/inventory/inventoryProjection')
const file = path.resolve(__dirname, '../backend/src/modules/reports/reports.query.js')
const methods = ['fetchPurchaseStatsRows', 'fetchSaleStatsRows', 'fetchInventoryStatsRows', 'fetchWavePerformanceRows', 'fetchPurchasePriceTrend']
const plain = value => JSON.parse(JSON.stringify(value))

// 同一份业务结果只能读取同一个时点。模拟第一次 SELECT 后另一连接提交更改。
function reportingFixture(failAt, respond) {
  const events = [], calls = []
  let live = 100, snapshot
  const query = async (sql, params, inTransaction) => {
    if (!sql.trim().startsWith('SELECT')) {
      events.push(sql)
      if (sql === 'START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY') snapshot = live
      return [[]]
    }
    const value = inTransaction ? snapshot : live
    live = 200
    calls.push({ sql, params: plain(params), value, inTransaction })
    if (calls.length === failAt) throw new Error('统计读取失败')
    if (respond) return [respond(sql, value)]
    if (sql.includes('WITH ROLLUP')) return [[
      { month: '2040-02', month_total: 1, gmv: value },
      { month: '2040-02', month_total: 0, gmv: value, warehouse_id: 7 },
    ]]
    return [[{ id: 17, saleAmount: value, total_amount: value, gmv: value, month: '2040-02', warehouse_id: 7 }]]
  }
  const pool = {
    query: (sql, params) => query(sql, params, false),
    getConnection: async () => ({
      query: (sql, params) => query(sql, params, true),
      commit: async () => events.push('commit'),
      rollback: async () => events.push('rollback'),
      release: () => events.push('release'),
    }),
  }
  const filename = require.resolve('../backend/src/modules/reports/reports.kpi-profit.query')
  const localRequire = require('node:module').createRequire(filename)
  const loaded = { exports: {} }
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module: loaded, require: id => id === '../../config/db' ? { pool } : localRequire(id),
  }, { filename })
  return { api: loadMetrics(loaded.exports), queries: loaded.exports, calls, events }
}

for (const method of ['kpiMetrics', 'profitAnalysis']) {
  const reads = method === 'kpiMetrics' ? 3 : 6
  test(method + ' 的 ' + reads + ' 次读取在同一只读快照，提交和每一步失败都释放连接', async () => {
    const params = { period: '2040-02', startDate: '2040-02-01', endDate: '2040-02-29', scopeWarehouseIds: [7] }
    const { api, calls, events } = reportingFixture()
    const result = await api[method](params)
    assert.equal(calls.length, reads)
    assert.ok(calls.every(c => c.inTransaction && c.value === 100 && c.params.some(v => Array.isArray(v) && v[0] === 7)))
    assert.deepEqual(events, ['SET TRANSACTION ISOLATION LEVEL REPEATABLE READ', 'START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY', 'commit', 'release'])
    if (method === 'profitAnalysis') {
      assert.equal(result.summary.saleAmount, 100)
      assert.equal(result.saleOrders[0].totalAmount, 100)
    } else {
      assert.equal(result.metrics.find(r => r.key === 'gmv').current, 100)
      assert.equal(result.byWarehouse[0].gmv, 100)
      assert.equal(result.trend.at(-1).gmv, 100)
    }
    for (let i = 1; i <= reads; i++) {
      const fail = reportingFixture(i)
      await assert.rejects(fail.api[method](params), /统计读取失败/)
      assert.deepEqual(fail.events.slice(2), ['rollback', 'release'])
    }
  })
}

test('KPI 窗口内含跨年与本期自比只汇总一次销售，窗外只补对比月并保留整单仓权限', async () => {
  const a = [7, 8]
  const bounds = ['2039-12-01', '2040-03-01']
  for (const [offsetPeriods, outside] of [[0, []], [-2, []], [-4, ['2039-10-01', '2039-11-01']], [2, ['2040-04-01', '2040-05-01']]]) {
    const input = { period: '2040-02', months: 3, offsetPeriods, scopeWarehouseIds: a }
    const { queries, calls, events } = reportingFixture()
    await queries.fetchKpiReportRows(input)
    assert.equal(calls.length, outside.length ? 5 : 3)
    assert.ok(calls.every(c => c.inTransaction && c.value === 100))
    const [adjusted, sales, receipts, extraSale, extraReceipt] = calls
    assert.deepEqual(adjusted.params, [...bounds, ...outside, a, a])
    assert.deepEqual(sales.params, [...bounds, a, a, '2040-02'])
    assert.deepEqual(receipts.params, [...bounds, a, a])
    assert.match(sales.sql, /GROUPING\(s\.warehouse_id\) AS month_total/i)
    assert.match(sales.sql, /GROUP BY month, s\.warehouse_id WITH ROLLUP/i)
    assert.match(sales.sql, /month IS NOT NULL AND .*month_total.* OR .*month = \?/)
    assert.match(sales.sql, /ORDER BY .*gmv DESC, .*warehouse_id ASC/)
    assert.match(receipts.sql, /pe\.payment_date >= \? AND pe\.payment_date < \?/)
    assert.equal(calls.filter(c => c.sql.includes('GROUP BY so.id')).length, outside.length ? 2 : 1)
    for (const call of calls) {
      assert.equal(call.params.length, (call.sql.match(/\?/g) || []).length)
      assert.match(call.sql, /so\.warehouse_id IN \(\?\).*si_scope\.warehouse_id NOT IN \(\?\)/s)
    }
    assert.deepEqual(events.slice(2), ['commit', 'release'])
    if (outside.length) {
      for (const call of [extraSale, extraReceipt]) assert.deepEqual(call.params, [...outside, a, a])
      for (let i = 1; i <= 5; i++) {
        const fail = reportingFixture(i)
        await assert.rejects(fail.queries.fetchKpiReportRows(input), /统计读取失败/)
        assert.deepEqual(fail.events.slice(2), ['rollback', 'release'])
      }
    }
  }
})

test('KPI 各入口每个销售区间只汇总一次组合金额和销项税，分摊保留订单级精度', async () => {
  const scope = [7, 8]
  const input = { period: '2040-02', scopeWarehouseIds: scope, months: 2, offsetPeriods: -2 }
  for (const [method, ranges] of [
    ['fetchKpiReportRows', 2], ['fetchKpiRows', 2], ['fetchKpiTrendRows', 1], ['fetchKpiByWarehouseRows', 1],
  ]) {
    const { queries, calls } = reportingFixture()
    await queries[method](input)
    const sales = calls.filter(c => c.sql.includes('GROUP BY so.id'))
    assert.equal(sales.length, ranges, method)
    for (const { sql, params } of sales) {
      assert.equal(params.length, (sql.match(/\?/g) || []).length)
      assert.deepEqual({
        kit: (sql.match(/FROM sale_dispatch_groups dg\b/g) || []).length,
        tax: (sql.match(/FROM fin_invoices fi\b/g) || []).length,
        gross: (sql.match(/SUM\(CASE WHEN so\.status = 4 THEN soi\.amount/g) || []).length,
      }, { kit: 1, tax: 1, gross: 1 }, method)
      assert.match(sql, /dg\.confirmed_at IS NOT NULL AND dg\.active = 1/)
      assert.match(sql, /fi\.company_id = 1 AND fi\.invoice_type = 2.*fi\.status = 1 AND fi\.deleted_at IS NULL/s)
      assert.match(sql, /sr\.status = 3 AND sr\.deleted_at IS NULL/)
      assert.match(sql, /so\.sale_date >= \? AND so\.sale_date < \?.*si_scope\.warehouse_id NOT IN \(\?\)/s)
      // 折扣除法不能在订单原始数量汇总时就被截断。退货金额只在本单分摊时读取一次。
      const basis = sql.slice(sql.indexOf('SELECT so.id, so.sale_date'), sql.indexOf('GROUP BY so.id'))
      assert.match(basis, /AS items_amount/)
      assert.doesNotMatch(basis, /\/ NULLIF/)
      assert.equal((sql.match(/SUM\(sr\.total_amount\)/g) || []).length, 1)
      assert.match(sql, /SUM\(sr\.total_amount\)[\s\S]+AS gmv[\s\S]+SELECT so\.id, so\.sale_date/)
    }
  }
})

test('KPI 按数据库原始小计各自舍入，区分真实空仓和月小计，保留仅到账月份及完整成本口径', async () => {
  const { queries } = reportingFixture(null, sql => {
    if (sql.includes('WITH ROLLUP')) return [
      { month: '2040-02', month_total: 1, gmv: '100.0049', cost: '20.0051', orderCount: '2', estimatedCostAmount: '2.12', missingCostLineCount: '1' },
      { month: '2040-02', month_total: 0, warehouse_id: null, warehouse_name: '未归属', gmv: '50.0025', cost: '10', orderCount: 1, estimatedCostAmount: 0 },
      { month: '2040-02', month_total: 0, warehouse_id: 7, warehouse_name: '历史仓', gmv: '50.0024', cost: '10.0051', orderCount: 1, estimatedCostAmount: 2.12 },
    ]
    if (sql.includes('FROM payment_entries')) return [{ month: '2040-01', received: '44.20' }]
    return []
  })
  const data = plain(await queries.fetchKpiReportRows({ period: '2040-02', months: 3 }))
  const zero = { gmv: 0, grossProfit: 0, orderCount: 0, received: 0, avgOrderValue: 0 }
  const current = { gmv: 100, grossProfit: 80, orderCount: 2, received: 0, avgOrderValue: 50 }
  assert.deepEqual(data.current, { ...current, estimatedCostAmount: 2.12, missingCostLineCount: 1 })
  assert.deepEqual(data.previous, { ...zero, received: 44.2, estimatedCostAmount: 0, missingCostLineCount: 0 })
  assert.deepEqual(data.trend, [
    { month: '2039-12', ...zero }, { month: '2040-01', ...zero, received: 44.2 }, { month: '2040-02', ...current },
  ])
  assert.deepEqual(data.byWarehouse, [
    { warehouseId: 0, warehouseName: '未归属', gmv: 50, grossProfit: 40, orderCount: 1, avgOrderValue: 50 },
    { warehouseId: 7, warehouseName: '历史仓', gmv: 50, grossProfit: 40, orderCount: 1, avgOrderValue: 50 },
  ])
})

test('利润日期在取连接前校验，单边、空范围和末日保留，冻结依据和两榜共用的销售查询不包裹索引列', async () => {
  const invalid = reportingFixture()
  for (const params of [{ startDate: '2026-02-29' }, { endDate: '0999-01-01' }, { startDate: ['2024-02-29'] },
    { startDate: '2026-06-02', endDate: '2026-06-01' }, { endDate: '2026-04-31' }]) {
    await assert.rejects(invalid.api.profitAnalysis(params), { statusCode: 400, code: 'INVALID_PROFIT_DATE_RANGE' })
  }
  assert.equal(invalid.calls.length + invalid.events.length, 0)
  for (const [dates, values] of [
    [{}, []], [{ startDate: ' 2024-02-29 ' }, ['2024-02-29 00:00:00']],
    [{ endDate: '2024-03-01' }, ['2024-03-01']],
    [{ startDate: '1000-01-01', endDate: '9999-12-31' }, ['1000-01-01 00:00:00', '9999-12-31 23:59:59.999999']],
  ]) {
    const f = reportingFixture()
    await f.api.profitAnalysis({ ...dates, scopeWarehouseIds: [7] })
    assert.equal(f.calls.length, 6)
    for (const { sql, params } of f.calls.slice(0, 2)) {
      assert.doesNotMatch(sql, /DATE\(so\.created_at\)/i)
      assert.deepEqual(params, [...values, [7], [7]])
      assert.equal(params.length, (sql.match(/\?/g) || []).length)
    }
    assert.deepEqual(f.calls.slice(2).map(c => c.params), [[[7]], [[7]], [[7], [7]], [[7], [7]]])
    for (const { sql, params } of f.calls.slice(2)) assert.equal(params.length, (sql.match(/\?/g) || []).length)
  }
})

test('利润订单和商品各自取前 20，全量汇总一次，税额、订单和商品收入只展开一次', async () => {
  const { queries, calls } = reportingFixture()
  await queries.fetchProfitAnalysisRows({ startDate: '2040-02-01', endDate: '2040-02-29', scopeWarehouseIds: [7, 8] })
  const { sql, params } = calls[1]
  assert.match(sql, /WITH order_basis AS \(/)
  assert.equal((sql.match(/FROM sale_orders so\b/g) || []).length, 1)
  assert.equal((sql.match(/FROM fin_invoices fi\b/g) || []).length, 1)
  assert.equal((sql.match(/FROM sale_ordinary_return_receipts net_receipt\b/g) || []).length, 1)
  assert.equal((sql.match(/LIMIT 20\b/g) || []).length, 2)
  assert.match(sql, /SUM\(s\.total_amount\) OVER \(\).*ORDER BY gross_profit DESC, s\.created_at DESC, s\.id DESC\s+LIMIT 20/s)
  assert.match(sql, /p\.revenue_amount - p\.cost_amount AS gross_profit.*ORDER BY gross_profit DESC, p\.revenue_amount DESC, p\.id ASC\s+LIMIT 20/s)
  assert.match(sql, /so\.warehouse_id IN \(\?\).*si_scope\.warehouse_id NOT IN \(\?\)/s)
  assert.match(sql, /so\.status = 4 OR \(so\.status = 3 AND EXISTS.*si_s\.shipped_qty/s)
  assert.match(sql, /fi\.company_id = 1 AND fi\.invoice_type = 2.*fi\.status = 1 AND fi\.deleted_at IS NULL/s)
  assert.match(sql, /sr\.status = 3 AND sr\.deleted_at IS NULL/)
  assert.match(sql, /dg\.confirmed_at IS NOT NULL AND dg\.active = 1/)
  // 非整除分摊在 GROUP BY 里提前落列会丢失除法的内部精度，导致第 15 位税率差异。
  const basis = sql.slice(sql.indexOf('WITH order_basis AS'), sql.indexOf('GROUP BY so.id'))
  assert.doesNotMatch(basis, /AS shipped_before_tax|\/ NULLIF/)
  assert.match(sql, /GROUP BY so\.id[\s\S]+\/ NULLIF[\s\S]+AS shipped_before_tax/)
  assert.equal((sql.match(/FROM sale_dispatch_groups dg\b/g) || []).length, 1)
  // 分摊必须读取已物化的本单金额，不能把除法余数直接带入商品行。
  const amounts = sql.slice(sql.indexOf('sale_amounts AS ('), sql.indexOf('sale_top AS ('))
  assert.match(amounts, /AS shipped_net_amount[\s\S]+SUM\(o\.cost_amount\) OVER \(\) AS costAmount/)
  assert.match(sql, /FROM sale_amounts so\s+INNER JOIN sale_order_items soi/)
  assert.deepEqual(params, ['2040-02-01 00:00:00', '2040-02-29', [7, 8], [7, 8]])
  assert.equal(params.length, (sql.match(/\?/g) || []).length)
})

test('利润空榜和同 ID 的两榜独立映射，不把空行、内部列、日期和不同精度金额混在一起', async () => {
  const sale = {
    id: 17, created_at: new Date('2040-02-29T15:59:59Z'), total_amount: '0.001234567891', cost_amount: '0.000150',
    gross_profit: '0.001084567891', estimated_cost_amount: '0.000150', missing_cost_line_count: '0',
    saleAmount: '10000000.1234567891', costAmount: '100.000150', estimatedCostAmount: '2.12', missingCostLineCount: '4',
  }
  const product = {
    product_id: 17, code: '00017', name: '合成商品', unit: '个', article_number: null, spec: '', color: null,
    total_qty: '8.00', revenue_amount: '3.110014001', product_cost_amount: '2.000100', product_gross_profit: '1.109914001',
    product_estimated_cost_amount: '0.000000', product_missing_cost_line_count: '2',
  }
  const empty = Object.fromEntries([...Object.keys(sale), ...Object.keys(product)].map(k => [k, null]))
  for (const [wantSale, wantProduct] of [[true, true], [true, false], [false, true], [false, false]]) {
    const { queries } = reportingFixture(null, sql => sql.includes('WITH order_basis AS') ? [
      { ...empty, ...(wantSale ? sale : {}) }, { ...empty, ...(wantProduct ? product : {}) },
    ] : [])
    const data = structuredClone(await queries.fetchProfitAnalysisRows())
    assert.deepEqual(data.saleRows, wantSale ? [sale] : [])
    assert.deepEqual(data.productRows, wantProduct ? [{
      id: 17, code: '00017', name: '合成商品', unit: '个', article_number: null, spec: '', color: null,
      total_qty: '8.00', revenue_amount: '3.110014001', cost_amount: '2.000100', gross_profit: '1.109914001',
      estimated_cost_amount: '0.000000', missing_cost_line_count: '2',
    }] : [])
    assert.deepEqual(data.summaryRow, wantSale
      ? { saleAmount: sale.saleAmount, costAmount: sale.costAmount, estimatedCostAmount: '2.12', missingCostLineCount: '4' }
      : { saleAmount: 0, costAmount: 0, estimatedCostAmount: 0, missingCostLineCount: 0 })
  }
})
// Exercise the real document-scope SQL builder without loading the database pool.
const scopeFile = require.resolve('../backend/src/utils/saleDocumentScope')
const requireScope = require('node:module').createRequire(scopeFile)
const scopeModule = { exports: {} }
vm.runInNewContext(fs.readFileSync(scopeFile, 'utf8'), { module: scopeModule,
  require: name => name === './warehouseScope' ? {} : requireScope(name) }, { filename: scopeFile })
function load(code = fs.readFileSync(file, 'utf8'), dateHelpers = helpers, turnoverRow = null) {
  const calls = [], module = { exports: {} }
  const mocks = {
    '../../config/db': { pool: { query: async (sql, params) => {
      calls.push({ sql, params: plain(params) })
      return turnoverRow && sql.includes('AS inbound_qty') ? [[turnoverRow]] : [[]]
    } } },
    './reports.helpers': dateHelpers,
    '../../utils/saleDocumentScope': scopeModule.exports,
    '../../utils/backendTime': { beijingTodayYmd: () => '2026-11-18' },
    '../../utils/costBasis': require('../backend/src/utils/costBasis'),
    '../inventory/inventoryProjection': projection,
    '../../utils/warehouseScope': { scopeFilter: (ids, column) => !Array.isArray(ids) ? { sql: '', params: [] } : !ids.length ? { sql: ' AND 1=0', params: [] } : { sql: ` AND ${column} IN (?)`, params: [ids] } },
  }
  vm.runInNewContext(code, { module, process: { env: {} }, require: name => mocks[name] || {} }, { filename: file })
  return { svc: module.exports, calls }
}
function expected(call, params) {
  const dated = /(?:o|l|pw)\.created_at >= \?|(?:o|l|pw)\.created_at < DATE_ADD\(\?, INTERVAL 1 DAY\)/.test(call.sql)
  const turnover = call.sql.includes('AS proof_start')
  const bounded = params.startDate && params.endDate
  const out = turnover ? (bounded ? [params.startDate, params.endDate] : [null, null])
    : call.sql.includes('i.product_id = ?') ? [99] : []
  if (dated) { if (params.startDate) out.push(params.startDate); if (params.endDate) out.push(params.endDate) }
  if (Array.isArray(params.scopeWarehouseIds) && params.scopeWarehouseIds.length) {
    out.push(params.scopeWarehouseIds)
    // Sales reports bind the same warehouse scope to the header and every saved line.
    if (/(?:FROM|JOIN) sale_orders o\b/i.test(call.sql)) out.push(params.scopeWarehouseIds)
    if (turnover) out.push(params.scopeWarehouseIds, params.scopeWarehouseIds)
  }
  return out
}
const dates = [{}, { startDate: '2026-10-10' }, { endDate: '2026-10-12' }, { startDate: '2026-10-10', endDate: '2026-10-12' }]
for (const date of dates) for (const scopeWarehouseIds of [null, [], [2], [2, 3]]) {
  test(`five actual query functions bind dates and scope in order: ${JSON.stringify({ ...date, scopeWarehouseIds })}`, async () => {
    const f = load(), params = { ...date, scopeWarehouseIds, productId: 99 }
    for (const name of methods) await f.svc[name](params)
    assert.equal(f.calls.length, 11, 'nine date-dependent and two existing date-independent statements')
    for (const call of f.calls) {
      assert.deepEqual(call.params, expected(call, params), call.sql)
      assert.equal((call.sql.match(/\?/g) || []).length, call.params.length, call.sql)
      if (Array.isArray(scopeWarehouseIds) && !scopeWarehouseIds.length) assert.match(call.sql, /AND 1=0/)
    }
  })
}
test('existing date-independent warehouse valuation, wave 30-day summary and price-trend fallback remain explicit', async () => {
  const f = load(), params = { startDate: '2026-10-10', endDate: '2026-10-12', scopeWarehouseIds: [2], productId: 99 }
  await f.svc.fetchInventoryStatsRows(params); await f.svc.fetchWavePerformanceRows(params)
  const valuation = f.calls.find(c => c.sql.includes('AS total_value'))
  assert.deepEqual(valuation.params, [[2]])
  const summary = f.calls.find(c => c.sql.includes('AS total_waves'))
  assert.match(summary.sql, /INTERVAL 30 DAY/); assert.deepEqual(summary.params, [[2]])
  const trend = load(); await trend.svc.fetchPurchasePriceTrend({ productId: 99, scopeWarehouseIds: [2] })
  assert.match(trend.calls[0].sql, /INTERVAL 12 MONTH/); assert.deepEqual(trend.calls[0].params, [99, [2]])
})
test('restoring the extra end-date value is detected in all nine date-dependent actual statements', async () => {
  const broken = { ...helpers, buildTimestampDateFilter: (column, start, end) => {
    const value = helpers.buildTimestampDateFilter(column, start, end)
    if (start && end) value.params.push(end)
    return value
  } }
  const f = load(undefined, broken), params = { startDate: '2026-10-10', endDate: '2026-10-12', scopeWarehouseIds: [2, 3], productId: 99 }
  for (const name of methods) await f.svc[name](params)
  const invalid = f.calls.filter(call => { try { assert.deepEqual(call.params, expected(call, params)); return false } catch { return true } })
  assert.equal(invalid.length, 9)
  assert.throws(() => assert.deepEqual(invalid[0].params, expected(invalid[0], params)), assert.AssertionError)
})

// Known same-scope period endpoints and complete movements only. These aggregate
// fixtures do not establish that today's cache is a historical endpoint, execute
// SQL, or choose how incomplete historical windows should be presented.
// Reverse verification: before the sign fix, five of these eight cases fail.
const turnoverCases = [
  { name: 'opening100 in20 out20 ending100 control', incoming: '20.00', outgoing: '20.00', ending: '100.00', average: 100, rate: 0.2, days: 150 },
  { name: 'opening110 in20 out30 ending100', incoming: '20.00', outgoing: '30.00', ending: '100.00', average: 105, rate: 0.29, days: 105 },
  { name: 'opening100 inbound-only20 ending120', incoming: '20.00', outgoing: '0.00', ending: '120.00', average: 110, rate: 0, days: null },
  { name: 'opening100 outbound-only20 ending80', incoming: '0.00', outgoing: '20.00', ending: '80.00', average: 90, rate: 0.22, days: 135 },
  { name: 'missing dates preserve scoped current stock with unavailable turnover', incoming: '20.00', outgoing: '20.00', ending: '100.00', average: null, rate: null, days: null, noDates: true },
  { name: 'allowed two-decimal quantities opening1.25 in0.25 out0.50 ending1', incoming: '0.25', outgoing: '0.50', ending: '1.00', average: 1.125, rate: 0.44, days: 67.5 },
  { name: 'zero endpoint average retains zero rate control', incoming: '10.00', outgoing: '10.00', ending: '0.00', average: 0, rate: 0, days: null },
  { name: 'opening10 outbound10 ending0 has positive average', incoming: '0.00', outgoing: '10.00', ending: '0.00', average: 5, rate: 2, days: 15 },
]
for (const fixture of turnoverCases) {
  test(`inventory turnover respects known endpoint conservation: ${fixture.name}`, async () => {
    const f = load(undefined, helpers, {
      code: 'SYN-TURNOVER', name: '合成守恒', unit: '件',
      inbound_qty: fixture.incoming, outbound_qty: fixture.outgoing, current_qty: fixture.ending,
      period_end_qty: fixture.ending, period_change: Number(fixture.incoming) - Number(fixture.outgoing), history_gaps: 0, log_count: 2,
    })
    const params = fixture.noDates ? {} : { startDate: '2026-09-01', endDate: '2026-09-30' }
    const { turnover } = plain(await f.svc.fetchInventoryStatsRows(params))
    assert.equal(f.calls.length, 2, 'only the existing turnover and warehouse valuation reads')
    assert.match(f.calls[0].sql, /AS inbound_qty/)
    assert.match(f.calls[1].sql, /AS total_value/)
    assert.equal(turnover.length, 1)
    const row = turnover[0]
    assert.deepEqual({ currentQty: row.currentQty, avgStock: row.avgStock, turnRate: row.turnRate, turnDays: row.turnDays },
      { currentQty: Number(fixture.ending), avgStock: fixture.average, turnRate: fixture.rate, turnDays: fixture.days })
  })
}

test('history endpoint is distinct from current scoped stock and carries the selected warehouse', async () => {
  const f = load(undefined, helpers, {
    code: 'HIST', name: '合成', unit: '件', inbound_qty: '20.00', outbound_qty: '30.00',
    current_qty: '140.00', period_end_qty: '100.00', period_change: '-10.00', history_gaps: 0, log_count: 2,
  })
  const result = await f.svc.fetchInventoryStatsRows({ startDate: '2026-10-01', endDate: '2026-10-31', scopeWarehouseIds: [2] })
  const row = result.turnover[0]
  assert.equal(row.currentQty, 140)
  assert.equal(row.periodEndQty, 100)
  assert.equal(row.avgStock, 105)
  assert.match(f.calls[0].sql, /inventory_stock ip.*ip\.warehouse_id IN \(\?\)/s)
})

test('turnover marks incomplete history and a single movement unavailable without hiding current stock', async () => {
  for (const fixture of [
    { history_gaps: 1, log_count: 2, reason: 'stock_history_unavailable' },
    { history_gaps: 0, log_count: 1, reason: 'insufficient_movements' },
  ]) {
    const f = load(undefined, helpers, {
      code: 'HIST', name: '合成', unit: '件', current_qty: '120.00', period_end_qty: '100.00',
      inbound_qty: '20.00', outbound_qty: '0.00', period_change: '20.00', ...fixture,
    })
    const result = await f.svc.fetchInventoryStatsRows({ startDate: '2026-10-01', endDate: '2026-10-31' })
    const row = result.turnover[0]
    assert.deepEqual([row.currentQty, row.periodEndQty, row.avgStock, row.turnRate, row.turnDays, row.unavailableReason],
      [120, null, null, null, null, fixture.reason])
  }
})

function loadMetrics(query) {
  const filename = require.resolve('../backend/src/modules/reports/reports.metrics')
  const module = { exports: {} }
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, Date,
    require: name => ({
      './reports.query': query,
      './reports.helpers': helpers,
      '../../utils/backendTime': require('../backend/src/utils/backendTime'),
    })[name] || {},
  }, { filename })
  return module.exports
}

test('客户榜按客户 ID 和名称分组，向销售单明细透传同一 ID，保留历史无 ID 数据', async () => {
  const f = load()
  await f.svc.fetchSaleStatsRows({ scopeWarehouseIds: [2] })
  const rank = f.calls.find(c => c.sql.includes('GROUP BY o.customer_id'))
  assert.match(rank.sql, /SELECT\s+o\.customer_id,\s*o\.customer_name/)
  assert.match(rank.sql, /o\.status != 5/)
  assert.match(rank.sql, /LIMIT 20/)
  assert.deepEqual(rank.params, [[2], [2]])
  const metrics = loadMetrics({ fetchSaleStatsRows: async () => ({
    byMonth: [], byProduct: [],
    byCustomer: ['81', '82', null].map(customer_id => ({ customer_id, customer_name: '合成甲', order_count: '1', total_amount: '25.01' })),
  }) })
  const list = await metrics.saleStats({})
  assert.deepEqual(plain(list.byCustomer.map(r => r.customerId)), [81, 82, null])
  assert.ok(list.byCustomer.every(r => r.customerName === '合成甲' && r.orderCount === 1 && r.totalAmount === 25.01))
})

test('PDA 日统计按北京时间跨月，不受后端宿主时区影响，保留字符串和原数量', async () => {
  const tz = process.env.TZ
  const metrics = loadMetrics({ fetchPdaPerformanceRows: async ids => {
    assert.deepEqual(ids, [11])
    return { todaySummary: { scan_count: 2, pick_qty: 4.75 }, byOperator: [],
      daily: [new Date('2026-03-01T00:00:00+08:00'), '2026-03-02'].map(date => ({ date, scan_count: '2', pick_qty: '4.75' })) }
  } })
  try {
    for (const zone of ['UTC', 'America/Los_Angeles', 'Asia/Shanghai']) {
      process.env.TZ = zone
      const result = await metrics.pdaPerformance([11])
      assert.deepEqual(plain(result.daily), [
        { date: '2026-03-01', scanCount: 2, pickQty: 4.75 },
        { date: '2026-03-02', scanCount: 2, pickQty: 4.75 },
      ])
    }
  } finally {
    if (tz === undefined) delete process.env.TZ
    else process.env.TZ = tz
  }
})
