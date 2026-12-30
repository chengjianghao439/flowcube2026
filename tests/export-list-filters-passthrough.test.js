#!/usr/bin/env node
'use strict'

/**
 * 列表导出「筛选透传」契约测试（纯单元，无需 DB）。
 *
 * 规则：导出必须与页面同口径——**列表接口 findAll 支持的每一个筛选，导出都必须原样透传**。
 * 否则用户在页面上筛选后点导出，会拿到未按条件过滤的全量，与所见不符。
 *
 * 为什么必须机械守：2026-09-18 审计修掉了「账款导出丢筛选」，但同一文件里
 * 对账单（getStatementsExportPayload）与收付款单（getPaymentReceiptsExportPayload）
 * 犯了完全相同的错误，**存活至今**——因为既有测试
 * `prelaunch-scope-export.smoke.test.js` 的循环恰好只断言了 `keyword`，
 * 而 keyword 是全仓唯一被正确透传的参数，其余参数无人验证。
 * 这类「同一防护只装一半」的缺陷在页面/接口/守卫都全绿时完全不可见。
 *
 * 判定口径（刻意不硬编码参数清单）：**从 findAll 实际解构的查询入参解析出筛选键**，
 * 再断言导出把其中每一个都传了下去。这样测的是「列表接口支持什么」，而不是
 * 「导出实现里写了什么」——避免测试跟着实现一起错。
 *
 * 运行：node --test tests/export-list-filters-passthrough.test.js
 */

const path = require('path')

// 纯函数夹具只安装禁止调用的数据库边界，不执行真实配置。
const offlineDbPath = require.resolve('../backend/src/config/db')
let unexpectedDbCalls = 0
function unexpectedDbCall() {
  unexpectedDbCalls++
  throw new Error('Pure fixture must not call the database')
}
require.cache[offlineDbPath] = { id: offlineDbPath, filename: offlineDbPath, loaded: true, exports: {
  pool: { query: unexpectedDbCall, execute: unexpectedDbCall, getConnection: unexpectedDbCall },
} }
require('node:test').after(() => assert.equal(unexpectedDbCalls, 0, 'No swallowed DB calls in pure fixture'))

// 导出模块的导入链会到达 auth，但本测试不认证；仅缓存惰性环境边界，
// 真实 config/env 及 dotenv 继续由执行围栏禁止。
const offlineEnvPath = require.resolve('../backend/src/config/env')
require.cache[offlineEnvPath] = { id: offlineEnvPath, filename: offlineEnvPath, loaded: true, exports: {
  env: Object.freeze({ NODE_ENV: 'test', IS_PROD: false }),
} }
const { test } = require('node:test')
const assert = require('node:assert/strict')


const exportService = require(path.resolve(__dirname, '../backend/src/modules/export/export.service'))

const { parseFilterKeys } = require('./helpers/exportFilterKeys')

// 商品档案读取真实商品服务和导出映射。替身只给 SQL 返回合成行，记录是否使用同一只读连接。
const { EXPORT_MAX_ROWS: productLimit } = require('../backend/src/utils/exportRows')
async function productFixture({ rows, total = rows.length, fault }, run) {
  const { pool } = require(offlineDbPath)
  const original = { query: pool.query, getConnection: pool.getConnection }
  const calls = [], events = []
  const read = async (sql, params, source) => {
    if (sql === 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ') return events.push('isolation')
    if (sql === 'START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY') return events.push('snapshot')
    const kind = /FROM product_units/.test(sql) ? 'units' : /^SELECT COUNT/.test(sql) ? 'count' : 'data'
    calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params, source, kind })
    events.push(source + '.' + kind)
    if (fault === kind) throw new Error('fixture ' + kind)
    if (kind === 'units') return [[]]
    assert.match(sql, /FROM product_items p/)
    return kind === 'count' ? [[{ total }]] : [rows]
  }
  pool.query = (sql, params) => read(sql, params, 'pool')
  pool.getConnection = async () => {
    events.push('acquire')
    return {
      query: (sql, params) => read(sql, params, 'conn'),
      async commit() { events.push('commit') },
      async rollback() { events.push('rollback') },
      release() { events.push('release') },
    }
  }
  try {
    await run({ calls, events })
  } finally {
    Object.assign(pool, original)
  }
}

test('商品导出在同一快照内复用全部列表筛选和排序，保持 17 列、主单位、旧 A 价与空值', async () => {
  const products = require('../backend/src/modules/products/products.service')
  const filters = { keyword: ' P!_% ', categoryId: 12, supplierId: 5, status: '0', minPrice: 0, maxPrice: '86.4321' }
  assert.deepEqual(parseFilterKeys(products.findAll).sort(), Object.keys(filters).sort())
  const rows = [
    { id: 8, code: 'P1', sku_code: 'S1', name: '配件', unit: '件', article_number: 'A1', spec: '宽', color: '红',
      barcode: '001', cost_price: '1.2345', sale_price_a: null, sale_price: '1.9876', sale_price_b: '0.0000',
      sale_price_c: null, sale_price_d: '2.4321', is_active: 0, remark: '合成' },
    { id: 3, code: 'P2', category_name: '分类', supplier_name: '供应商', sale_price_a: '0', sale_price: '99', is_active: 1 },
  ]
  for (const query of [filters, { ...filters, keyword: ' ', status: '1' }, {}]) {
    await productFixture({ rows }, async ({ calls, events }) => {
      const list = await products.findAll({ ...query, pageSize: 50000 })
      assert.equal(list.pagination.pageSize, 500)
      assert.deepEqual(events, ['pool.data', 'pool.count', 'pool.units'])
      const [page, count] = calls.splice(0)
      events.length = 0
      const payload = await exportService.getProductsExportPayload({ ...query, page: 93, pageSize: 1, exportLimit: 1 })
      assert.deepEqual(events, ['acquire', 'isolation', 'snapshot', 'conn.count', 'conn.data', 'commit', 'release'])
      const [bounded, data] = calls
      assert.match(bounded.sql, /^SELECT COUNT\(\*\) AS total FROM \(SELECT p.id FROM product_items p WHERE .+ LIMIT \?\)/)
      assert.ok(bounded.sql.includes(count.sql.slice(count.sql.indexOf('FROM product_items p')) + ' LIMIT ?'))
      assert.deepEqual(bounded.params, [...count.params, productLimit + 1])
      if (query === filters) {
        assert.deepEqual(count.params, [...Array(6).fill('%P!!!_!%%'), 12, '0', 5, 0, 86.4321])
        assert.match(data.sql, /ORDER BY search_rank ASC, p\.created_at DESC, p\.id DESC LIMIT \?$/)
      } else {
        assert.doesNotMatch(data.sql, /search_rank/)
        assert.match(data.sql, /ORDER BY p\.created_at DESC, p\.id DESC LIMIT \?$/)
      }
      assert.doesNotMatch(data.sql, /p\.\*|OFFSET|product_units/)
      assert.match(data.sql, /p\.sale_price\b/)
      assert.ok(data.sql.endsWith(page.sql.slice(page.sql.indexOf('FROM product_items p')).replace(/ OFFSET \?$/, '')))
      assert.deepEqual(data.params, [...page.params.slice(0, -2), productLimit + 1])
      assert.equal(payload.sheetName, '商品档案')
      assert.equal(payload.columns.length, 17)
      assert.equal(payload.columns.find(c => c.key === 'supplier_name').wrapText, true)
      assert.deepEqual(payload.rows[0], {
        code: 'P1', sku_code: 'S1', name: '配件', category_name: '—', supplier_name: '—', unit: '件', article_number: 'A1',
        spec: '宽', color: '红', barcode: '001', cost_price: 1.2345, sale_price_a: 1.9876, sale_price_b: 0,
        sale_price_c: '', sale_price_d: 2.4321, is_active: '停用', remark: '合成',
      })
      assert.equal(payload.rows[1].sale_price_a, 0)
      assert.equal(payload.rows[1].supplier_name, '供应商')
      assert.equal(payload.rows[1].category_name, '分类')
    })
  }
})

test('商品导出空表、跨原分页和恰达上限均只读两次，不能被传入的页号或上限截断', async () => {
  for (const size of [0, 501, productLimit]) {
    const rows = Array.from({ length: size }, (_, i) => ({ id: i + 1, code: 'P' + i }))
    await productFixture({ rows }, async ({ events }) => {
      const payload = await exportService.getProductsExportPayload({ page: 99, pageSize: 1, exportLimit: 2 })
      assert.deepEqual(events, ['acquire', 'isolation', 'snapshot', 'conn.count', 'conn.data', 'commit', 'release'])
      assert.deepEqual(payload.rows.map(row => row.code), rows.map(row => row.code))
    })
  }
})

test('商品导出拒绝超限、异常计数、缺行、多行和重复编号，查询失败回滚且释放连接', async () => {
  for (const [total, rows, beforeDetail, fault] of [
    [productLimit + 1, [], true], [Number.NaN, [], true], [-1, [], true], [1.5, [], true],
    [2, [{ id: 1 }]], [1, [{ id: 1 }, { id: 2 }]], [2, [{ id: 1 }, { id: '1' }]],
    [1, [], true, 'count'], [1, [], false, 'data'],
  ]) {
    await productFixture({ rows, total, fault }, async ({ events }) => {
      await assert.rejects(exportService.getProductsExportPayload({ pageSize: 999999, exportLimit: 999999 }), e => {
        if (fault) return e.message === 'fixture ' + fault
        if (total > productLimit) return e.statusCode === 400 && e.code === 'EXPORT_ROW_LIMIT_EXCEEDED'
        return e.statusCode === 409 && e.code === 'EXPORT_DATA_CHANGED'
      })
      assert.deepEqual(events, ['acquire', 'isolation', 'snapshot', 'conn.count', ...(beforeDetail ? [] : ['conn.data']), 'rollback', 'release'])
    })
  }
})


test('单张对账单按导出上限整单拒绝，抬头与明细共用快照，正常查看仍完整', async () => {
  const { pool } = require(offlineDbPath)
  const { EXPORT_MAX_ROWS } = require('../backend/src/utils/exportRows')
  const statements = require('../backend/src/modules/payments/reconciliation-statements.service')
  const original = { query: pool.query, getConnection: pool.getConnection }
  const entries = Array.from({ length: EXPORT_MAX_ROWS }, (_, i) => ({
    record_id: i + 1, type: 2, total_amount: '0.01', paid_amount: '0', balance: '0.01', status: 1,
  }))
  const snapshots = [], limits = []
  async function read(sql, params) {
    if (/FROM reconciliation_statements WHERE/.test(sql)) return [[{ id: 5, type: 2, status: 1, statement_no: 'ST5' }]]
    assert.match(sql, /FROM reconciliation_statement_items i/)
    assert.match(sql, /ORDER BY r\.created_at ASC, r\.id ASC/)
    assert.equal(params[0], 5)
    const limit = /LIMIT \?/.test(sql) ? params[1] : undefined
    limits.push(limit)
    return [entries.slice(0, limit)]
  }
  pool.query = read
  pool.getConnection = async () => ({
    async query(sql, params) {
      if (sql.startsWith('SET TRANSACTION')) {
        assert.equal(sql, 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
        snapshots.push('isolation')
        return
      }
      if (sql.startsWith('START TRANSACTION')) {
        assert.match(sql, /CONSISTENT SNAPSHOT, READ ONLY/)
        snapshots.push('begin')
        return
      }
      snapshots.push('read')
      return read(sql, params)
    },
    async commit() { snapshots.push('commit') },
    async rollback() { snapshots.push('rollback') },
    release() { snapshots.push('release') },
  })
  try {
    const atLimit = await exportService.getStatementDetailExportPayload(5)
    assert.equal(atLimit.meta.statementNo, 'ST5')
    assert.equal(atLimit.items.length, EXPORT_MAX_ROWS)
    assert.equal(atLimit.items.at(-1).recordId, EXPORT_MAX_ROWS)
    entries.push({ ...entries[0], record_id: EXPORT_MAX_ROWS + 1 })
    await assert.rejects(exportService.getStatementDetailExportPayload(5), { statusCode: 400, code: 'EXPORT_ROW_LIMIT_EXCEEDED' })
    assert.equal((await statements.findById(5)).items.length, EXPORT_MAX_ROWS + 1)
    assert.deepEqual(limits, [EXPORT_MAX_ROWS + 1, EXPORT_MAX_ROWS + 1, undefined])
    const committed = ['isolation', 'begin', 'read', 'read', 'commit', 'release']
    const rejected = ['isolation', 'begin', 'read', 'read', 'rollback', 'release']
    assert.deepEqual(snapshots, [...committed, ...rejected, ...committed])
  } finally {
    Object.assign(pool, original)
  }
})

test('筛选守卫覆盖首参解构、快照内解构和新增筛选，拒绝解析不全', () => {
  assert.deepEqual(parseFilterKeys(async function findAll({ page, pageSize, type, extra } = {}, conn = pool) {}), ['type', 'extra'])
  assert.deepEqual(parseFilterKeys(async function findAll(query = {}, conn = pool) {
    const preview = query.includeConfirmation === '1' && query.type === '1'
    const { page, pageSize, type, more = '' } = query
    const { offset } = normalizePagination({ page, pageSize })
  }), ['type', 'more'])
  assert.throws(() => parseFilterKeys(async function findAll(query = {}) {
    const { page, pageSize, type } = other
  }), /直接解构/)
  assert.throws(() => parseFilterKeys(async function findAll(query = {}) {
    const { page, pageSize, type } = query
    return query.missing
  }), /未解构的查询字段/)
  assert.throws(() => parseFilterKeys(async function findAll({ page, pageSize, type, ...rest } = {}) {}), /未识别/)
  assert.throws(() => parseFilterKeys(async function findAll({ page, pageSize } = {}) {}), /未解析出/)
})

/** 每个值都可辨识，便于断言「传下去的是同一个值，没被丢/被改写」。 */
const PROBE_VALUE = 'PROBE'

const CASES = [
  {
    name: '账款列表',
    servicePath: '../backend/src/modules/payments/payments.service',
    exportMethod: 'getPaymentsExportPayload',
  },
  {
    name: '收付款单列表',
    servicePath: '../backend/src/modules/payments/payment-receipts.service',
    exportMethod: 'getPaymentReceiptsExportPayload',
  },
  {
    name: '对账单列表',
    servicePath: '../backend/src/modules/payments/reconciliation-statements.service',
    exportMethod: 'getStatementsExportPayload',
  },
  {
    name: '费用报销列表',
    servicePath: '../backend/src/modules/finance/expense-claims.service',
    exportMethod: 'getExpenseClaimsExportPayload',
  },
]

for (const testCase of CASES) {
  test(`${testCase.name}导出透传列表接口支持的每一个筛选`, async () => {
    const service = require(path.resolve(__dirname, testCase.servicePath))
    const filterKeys = parseFilterKeys(service.findAll)
    assert.ok(filterKeys.length > 0, `${testCase.name}：未解析出任何筛选键，口径失效`)

    const received = []
    const original = service.findAll
    const { pool } = require(offlineDbPath)
    const connection = { query: async () => {}, commit: async () => {}, release() {} }
    pool.getConnection = async () => connection
    service.findAll = async (query, conn) => {
      if (['getPaymentsExportPayload', 'getPaymentReceiptsExportPayload', 'getStatementsExportPayload'].includes(testCase.exportMethod)) assert.equal(conn, connection)
      received.push(query)
      return { list: [], pagination: { total: 0 } }
    }

    try {
      const query = {}
      for (const key of filterKeys) query[key] = PROBE_VALUE
      await exportService[testCase.exportMethod](query)
    } finally {
      service.findAll = original
      pool.getConnection = unexpectedDbCall
    }

    assert.equal(received.length, 1, `${testCase.name}：导出应恰好调用一次列表接口`)
    const passed = received[0]
    const missing = filterKeys.filter(key => !(key in passed))
    assert.deepEqual(
      missing, [],
      `${testCase.name}导出丢弃了这些筛选（页面筛了、导出却不过滤）：${missing.join(', ')}`,
    )
    for (const key of filterKeys) {
      assert.equal(
        String(passed[key]), String(PROBE_VALUE),
        `${testCase.name}：筛选 ${key} 未被原样透传（收到 ${JSON.stringify(passed[key])}）`,
      )
    }
  })
}

test('采购导出按经办人编号和逾期状态筛选，原经办人名称筛选仍可用', async () => {
  const { pool } = require(offlineDbPath)
  const queries = []
  pool.query = async (sql, params) => { queries.push({ sql, params }); return [[]] }
  try {
    await exportService.getPurchaseExportPayload({ operatorId: '19', overdueOnly: 'true', scopeWarehouseIds: [5] })
    await exportService.getPurchaseExportPayload({ operator: '合成经办人', scopeWarehouseIds: [] })
  } finally {
    pool.query = unexpectedDbCall
  }
  assert.match(queries[0].sql, /o\.warehouse_id IN \(\?\).*o\.operator_id = \?.*o\.status IN \(1,2\) AND o\.expected_date IS NOT NULL AND o\.expected_date < CURDATE\(\)/s)
  assert.deepEqual(queries[0].params, [[5], 19])
  assert.match(queries[1].sql, /AND 1=0.*o\.operator_name LIKE \?/s)
  assert.deepEqual(queries[1].params, ['%合成经办人%'])
})

test('销售导出和列表应用相同的客户关键词、普通排序和待办顺序', async () => {
  const { pool } = require(offlineDbPath)
  const queries = []
  pool.query = async (sql, params) => { queries.push({ sql: sql.replace(/\s+/g, ' '), params }); return [[]] }
  try {
    await exportService.getSaleExportPayload({ keyword: '合成A%_店', status: 1, scopeWarehouseIds: [3, 8] })
    await exportService.getSaleExportPayload({ focus: 'pending', keyword: '合成', scopeWarehouseIds: [3] })
  } finally {
    pool.query = unexpectedDbCall
  }
  assert.equal(queries.length, 2)
  const [normal, pending] = queries
  for (const { sql } of queries) {
    assert.match(sql, /AND \(o\.order_no LIKE \? OR o\.customer_name LIKE \?\)/)
    assert.doesNotMatch(sql, /合成/)
  }
  assert.deepEqual(normal.params, [[3, 8], [3, 8], '%合成A%_店%', '%合成A%_店%', 1])
  assert.deepEqual(pending.params, [[3], [3], '%合成%', '%合成%'])
  assert.doesNotMatch(normal.sql, /focus_task|focus_credit/)
  assert.match(normal.sql, /ORDER BY o\.created_at DESC,\s*o\.id DESC LIMIT 10001$/)
  assert.match(pending.sql, /o\.status IN \(1,2,3,6\) OR EXISTS .*focus_task\.status<>8.*focus_task\.adjustment_requested_at IS NOT NULL/)
  assert.match(pending.sql, /ORDER BY CASE WHEN EXISTS .*focus_task\.status<>8.*THEN 0 WHEN EXISTS .*focus_credit.*focus_proof\.expires_at > NOW\(\).*NOT EXISTS .*focus_newer\.id>focus_credit\.id.*THEN 1 ELSE 2 END, o\.created_at ASC,\s*o\.id ASC LIMIT 10001$/)
})

test('销售导出保留前九列，追加真实折后金额，并隐藏内部冻结依据', async () => {
  const { pool } = require(offlineDbPath)
  const frozen = {
    order_id: 11, warehouse_id: 1, basis_origin: 'first_real_ship',
    gross_basis: '200', discount_basis: '3', net_basis: '197',
    source_snapshot: { version: 2, items: [{ id: 301, productId: 9, warehouseId: 1, quantity: '10', unitPrice: '20', amount: '200' }] },
    lines: [{ id: 301, product_id: 9, warehouse_id: 1, quantity: '9', shipped_qty: '6', unit_price: '20' }],
  }
  const input = [
    { total_amount: '180', discount_amount: '3', _frozenAmount: JSON.stringify(frozen) },
    { total_amount: '180', discount_amount: '3', _frozenAmount: { ...frozen, lines: [] } },
    { total_amount: '30', discount_amount: '5', _frozenAmount: null },
    { total_amount: '10.1234', discount_amount: '0.0034', _frozenAmount: null },
    { total_amount: '1.0000', discount_amount: '1.1', _frozenAmount: null },
    { total_amount: '0.01', discount_amount: '0', _frozenAmount: { ...frozen, discount_basis: '200', net_basis: '0' } },
    { total_amount: '42', discount_amount: null, _frozenAmount: '{' },
  ]
  let count = 0
  pool.query = async sql => {
    count++
    assert.match(sql, /frozen_basis\.order_id=o\.id/)
    assert.match(sql, /commercial_model.*<>'kit-v1'/)
    assert.match(sql, /o\.discount_amount/)
    return [input]
  }
  try {
    const payload = await exportService.getSaleExportPayload({})
    assert.equal(count, 1)
    assert.deepEqual(payload.columns.map(c => c.header),
      ['单号', '客户', '仓库', '状态', '金额', '销售日期', '经办人', '创建时间', '备注', '折后金额'])
    assert.deepEqual(payload.columns.map(c => c.key),
      ['order_no', 'customer_name', 'warehouse_name', 'status_name', 'total_amount', 'sale_date', 'operator_name', 'created_at', 'remark', 'net_amount'])
    const expected = [177.3, 177, 25, 10.12, 0, 0, 42]
    assert.deepEqual(payload.rows, input.map(({ total_amount }, i) => ({ total_amount, net_amount: expected[i] })))
  } finally {
    pool.query = unexpectedDbCall
  }
})

test('销售导出按已应用的经办人编号查询并保留整单仓库范围', async () => {
  const { pool } = require(offlineDbPath)
  const queries = []
  pool.query = async (sql, params) => { queries.push({ sql, params }); return [[]] }
  try {
    await exportService.getSaleExportPayload({ operatorId: '19', scopeWarehouseIds: [5], startDate: '2026-11-13' })
    await exportService.getSaleExportPayload({ operatorId: '', scopeWarehouseIds: [] })
  } finally {
    pool.query = unexpectedDbCall
  }
  assert.equal(queries.length, 2)
  const [filtered, unfiltered] = queries
  assert.match(filtered.sql, /o\.warehouse_id IN \(\?\)/)
  assert.match(filtered.sql, /NOT EXISTS \(SELECT 1 FROM sale_order_items si WHERE si\.order_id=o\.id AND si\.warehouse_id NOT IN \(\?\)\)/)
  assert.match(filtered.sql, /o\.operator_id\s*=\s*\?/)
  assert.deepEqual(filtered.params, [[5], [5], 19, '2026-11-13 00:00:00'])
  assert.match(unfiltered.sql, /AND 1=0/)
  assert.doesNotMatch(unfiltered.sql, /operator_id/)
  assert.deepEqual(unfiltered.params, [])
})

test('库存流水导出同时保留授权范围、业务筛选和单边日期', async () => {
  const { pool } = require(offlineDbPath)
  const queries = []
  pool.query = async (sql, params) => { queries.push({ sql, params }); return [[]] }
  try {
    await exportService.getInventoryLogsExportPayload({
      type: '2', productId: '19', warehouseId: '7', endDate: '2026-11-13', scopeWarehouseIds: [5],
    })
  } finally {
    pool.query = unexpectedDbCall
  }
  assert.equal(queries.length, 1)
  assert.match(queries[0].sql, /l\.warehouse_id IN \(\?\).*l\.type = \?.*l\.product_id = \?.*l\.warehouse_id = \?.*l\.created_at < DATE_ADD\(\?, INTERVAL 1 DAY\)/s)
  assert.doesNotMatch(queries[0].sql, /l\.created_at >=/)
  assert.deepEqual(queries[0].params, [[5], 2, 19, 7, '2026-11-13'])
})

test('空串与 null 的筛选不应被当成非法值导致导出报错', async () => {
  const service = require(path.resolve(__dirname, '../backend/src/modules/payments/reconciliation-statements.service'))
  const original = service.findAll
  const received = []
  const { pool } = require(offlineDbPath)
  pool.getConnection = async () => ({ query: async () => {}, commit: async () => {}, release() {} })
  service.findAll = async (query) => {
    received.push(query)
    return { list: [], pagination: { total: 0 } }
  }
  try {
    // 前端清除筛选后常发出 `customerId=`/`partyId=` 这类空串；findAll 对它们会
    // `Number('') === 0` 判非法并 400，故导出必须在透传前把空串规范掉。
    await exportService.getStatementsExportPayload({
      type: '2', statementNo: '', partyName: '', customerId: '', partyId: '',
      startDate: '', endDate: '', minAmount: '', maxAmount: '',
    })
  } finally {
    service.findAll = original
    pool.getConnection = unexpectedDbCall
  }
  assert.equal(received.length, 1)
  const passed = received[0]
  for (const key of ['customerId', 'partyId']) {
    assert.ok(
      passed[key] === null || passed[key] === undefined,
      `空串 ${key} 必须规范为 null/undefined 后透传，实收 ${JSON.stringify(passed[key])}`,
    )
  }
})

test('当前库存表仅把能精确往返的常规小数写成数字，保留范围和超限拒绝', async () => {
  const { pool } = require(offlineDbPath)
  const { EXPORT_MAX_ROWS } = require('../backend/src/utils/exportRows')
  const queries = []
  const samples = ['-0.000001', '123456789.123456', '1234567890.123456', '-987654320246345.678766']
  pool.query = async (sql, params) => {
    queries.push({ sql, params })
    return [queries.length === 1
      ? samples.map(value => ({ quantity: '1.00', cost_price: '3.0400', unit_cost_source: 'avg_cost', value }))
      : new Array(EXPORT_MAX_ROWS + 1)]
  }
  try {
    const book = await exportService.getStockExportPayload([7])
    assert.deepEqual(book.rows.map(r => r.value), [-0.000001, 123456789.123456, samples[2], samples[3]])
    assert.deepEqual(book.rows.map(r => r.cost_price), [3.04, 3.04, 3.04, 3.04])
    assert.equal(book.rows[0].quantity, 1)
    await assert.rejects(exportService.getStockExportPayload([]), { code: 'EXPORT_ROW_LIMIT_EXCEEDED' })
  } finally {
    pool.query = unexpectedDbCall
  }
  assert.equal(queries.length, 2)
  assert.match(queries[0].sql, /ip\.warehouse_id IN \(\?\)/)
  assert.deepEqual(queries[0].params, [[7], EXPORT_MAX_ROWS + 1])
  assert.doesNotMatch(queries[0].sql, /sale_price/)
  assert.match(queries[1].sql, /1=0/)
})
