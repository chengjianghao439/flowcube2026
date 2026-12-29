// 真实 controller/service + 严格数据库边界 stub；不代替 HTTP/MySQL 验收。
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const AppError = require('../backend/src/utils/AppError')
const base = path.join(__dirname, '../backend/src')
function load(relative, deps, transform = source => source) {
  const filename = path.join(base, relative), module = { exports: {} }
  vm.runInNewContext(transform(fs.readFileSync(filename, 'utf8')), { module, require: name => {
    if (name === '../../utils/creditAmounts') return require('../backend/src/utils/creditAmounts')
    if (Object.hasOwn(deps, name)) return deps[name]
    if(name==='node:crypto')return require('node:crypto')
    if(name==='../../utils/cashMoney')return require('../backend/src/utils/cashMoney')
    throw Error(`未 stub 依赖 ${name}`)
  } }, { filename })
  return module.exports
}
require('./helpers/finance-operation-receipt-checks')(load)
const warehouseScope = load('utils/warehouseScope.js', { '../config/db': {}, './AppError': AppError })
const helperPath = path.join(base, 'utils/saleDocumentScope.js')
const saleScope = fs.existsSync(helperPath) ? load('utils/saleDocumentScope.js', { './AppError': AppError, './warehouseScope': warehouseScope, './sqlIdentifier': require('../backend/src/utils/sqlIdentifier') }) : {}
const copy = value => JSON.parse(JSON.stringify(value))
const actor = { userId: 9, operatorId: 9, realName: '合成人员', operatorName: '合成人员', roleId: 2 }
function fixture({ pending = [], lines = [1, 2], header = 1, replay = false, status = 1, missingSale = false, periodClosed = false, paid = 100, owner = 9, zeroQuantity = false } = {}) {
  const events = [], queries = []
  const sale = { id: 11, sale_order_id: 11, order_no: 'SO11', warehouse_id: header, customer_id: 3, customer_name: '合成客户', total_amount: 100, discount_amount: 0, credit_limit:10, paid_amount:paid, balance:100-paid, payment_record_id: 41, status: 1 }
  const refund = { id: 21, refund_no: 'RF21', sale_order_id: 11, sale_order_no: 'SO11', warehouse_id: header, customer_name: '合成客户', status, amount: 10, payment_record_id: 41, account_id: 1, refund_date: '2026-10-13' }
  const credit = { id: 31, override_no: 'CO31', sale_order_id: 11, sale_order_no: 'SO11', customer_id: 3, customer_name: '合成客户', status, applicant_id: owner, this_amount: 100, over_amount: 90, credit_limit: 10, used_credit: 0 }
  const db = {
    async beginTransaction() { events.push('begin') }, async commit() { events.push('commit') }, async rollback() { events.push('rollback') }, release() { events.push('release') },
    async query(sql, params = []) {
      if (sql === 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED') { events.push('committed-read'); return [] }
      if (sql === 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ') { events.push('repeatable'); return [] }
      if (sql === 'START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY') { events.push('snapshot'); return [] }
      queries.push({ sql, params: copy(params) })
      if (/COUNT\(\*\)/.test(sql)) return [[{ total: 1 }]]
      // 销售单仅是范围子查询时，主表仍返回申请快照。
      if (/^SELECT \* FROM sale_credit_overrides c /.test(sql)) return /AND 1=0/.test(sql) ? [[]] : [[credit]]
      if (/FROM sale_customers/.test(sql)) return [[{name:sale.customer_name,credit_limit:sale.credit_limit}]]
      if (/FROM sale_orders/.test(sql)) return [missingSale ? [] : [sale]]
      if (/FROM sale_order_items/.test(sql)) return [lines.map(warehouse_id => ({ warehouse_id, quantity: zeroQuantity ? 0 : 1 }))]
      if (/FROM finance_accounts/.test(sql)) return [[{ id: 1, is_active: 1, company_id: 1 }]]
      if (/SELECT[\s\S]*FROM refund_orders/.test(sql)) return /status IN \(1, 2\)/.test(sql) ? [pending.map(amount => ({ amount }))] : [[refund]]
      if (/^\s*SELECT\b/.test(sql) && /FROM sale_credit_overrides/.test(sql)) return sql.includes('status IN') ? [[]] : [[credit]]
      if (/FROM reconciliation_statement_items/.test(sql)) return [[]]
      if (/FROM payment_records/.test(sql)) return [[{ id: 41, payment_record_id: 41, type: 2, order_id: 11, order_no: 'SO11', total_amount:100, paid_amount:paid, balance:100-paid }]]
      if (/^SELECT id FROM finance_period_backfills WHERE company_id=1 AND biz_type='refund' AND biz_id=\? AND status IN \(0,1\) LIMIT 1$/.test(sql)) {
        assert.deepEqual(copy(params), [21])
        return [[]]
      }
      if (/INSERT INTO refund_orders/.test(sql)) { events.push('refund-create'); return [{ insertId: 21 }] }
      if (/INSERT INTO sale_credit_overrides/.test(sql)) { events.push('credit-create'); return [{ insertId: 31 }] }
      if (/INSERT|UPDATE/.test(sql)) { events.push('write'); return [{ affectedRows: 1 }] }
      throw Error(`未 stub SQL ${sql}`)
    },
  }
  const pool = { query: db.query.bind(db), async getConnection() { return db } }
  const statusTransition = {
    async lockStatusRow(_db, { table }) { events.push('lock-' + table); return table === 'refund_orders' ? refund : credit },
    async compareAndSetStatus() { events.push('status-write') },
  }
  const rules = { assertStatusAction(_type, action, current) {
    if (action === 'execute' && current !== 2) throw new AppError('状态不允许', 409)
    return { from: [current], to: action === 'execute' ? 3 : 2 }
  } }
  const refundSvc = load('modules/refunds/refund-orders.service.js', {
    '../../utils/dateRange': require('../backend/src/utils/dateRange'),
    '../../utils/readSnapshot': require('../backend/src/utils/readSnapshot'),
    './refund-orders.proof': require('../backend/src/modules/refunds/refund-orders.proof'),
    '../payments/advance-refund-proof': require('../backend/src/modules/payments/advance-refund-proof'),
    '../payments/party-identity': require('../backend/src/modules/payments/party-identity'),
    '../payments/payment-balances': require('../backend/src/modules/payments/payment-balances'),
    '../../config/db': { pool }, '../../utils/AppError': AppError,
    '../../utils/backendTime': { beijingTodayYmd: () => '2026-10-13' }, '../../utils/codeGenerator': { async generateDailyCode() { events.push('number'); return 'RF21' } },
    '../../utils/statusTransition': statusTransition, '../../constants/documentStatusRules': rules, '../../utils/requestContext': { getRequestId: () => null },
    '../../utils/operationRequest': { async beginResourceOperationRequest() { events.push('request'); return { replay, responseData: { id: 21, refundNo: 'RF21', amount: 10 } } }, async completeOperationRequest() { events.push('receipt') } },
    '../payments/payment-events.service': { PAYMENT_EVENT: { REFUND: 'refund' }, async record() { events.push('payment-event') } },
    '../payments/reconciliation-statements.service': { async refreshSettlement() {} }, '../finance/finance-accounts.service': {},
    '../../utils/pagination': { normalizePagination: ({ page = 1, pageSize = 20 }) => ({ page, pageSize, offset: (page - 1) * pageSize }) },
    '../../utils/warehouseScope': warehouseScope, '../../utils/saleDocumentScope': saleScope,
    '../../utils/selfApprove': { async assertNotSelfApproval() {} },
  })
  const creditPolicy = { ...require('../backend/src/modules/credit-overrides/credit-overrides.policy'),async orderBasis(){return 'synthetic-basis'},async loadActor(){return {...actor,warehouseIds:null,permissions:[],allowSelfApprove:false}} }
  const creditActions = load('modules/credit-overrides/credit-overrides.actions.js',{'../../config/db':{pool},'../../utils/AppError':AppError,'../../engine/approvalEngine':{},'../../utils/saleDocumentScope':saleScope,'../../utils/operationRequest':{},'./credit-overrides.policy':creditPolicy})
  const creditSvc = load('modules/credit-overrides/credit-overrides.service.js', {
    '../../utils/readSnapshot': require('../backend/src/utils/readSnapshot'),
    '../../config/db': { pool }, '../../utils/AppError': AppError, '../../utils/codeGenerator': { async generateDailyCode() { events.push('number'); return 'CO31' } },
    '../../utils/creditExposure': { async getSaleCreditExposure(_conn, _customerId, _orderId, thisAmount) { return { used: 0, thisAmount } } }, '../sale/sale.contracts': { getNetOrderAmount: (total, discount) => total - discount, isApprovedOverrideApplicable: () => true },
    '../../constants/documentStatusRules': rules, '../../utils/statusTransition': statusTransition,
    '../../utils/pagination': { normalizePagination: ({ page = 1, pageSize = 20 }) => ({ page, pageSize, offset: (page - 1) * pageSize }) },
    '../../utils/saleDocumentScope': saleScope,
    '../../engine/approvalEngine': { INSTANCE_STATUS: { APPROVED: 3 }, async getLatestInstanceByBiz() { events.push('approval-read'); return null }, async startApproval() { events.push('approval-write'); return { instanceId: 61 } }, async getActiveInstanceByBiz() { return null } },
    './credit-overrides.actions':creditActions, './credit-overrides.policy':creditPolicy,
    './credit-overrides.validity':require('../backend/src/modules/credit-overrides/credit-overrides.validity'),
    '../../utils/selfApprove': { async assertNotSelfApproval(applicantId, actorId) { if (applicantId === actorId) throw new AppError('不能自批', 403) } },
  })
  return { db, pool, queries, events, refundSvc, creditSvc }
}
const denied = e => e.statusCode === 403 && e.code === 'WAREHOUSE_SCOPE_DENIED'
function noBusinessWrite(f) { assert.ok(f.events.every(e => !['refund-create', 'credit-create', 'number', 'write', 'status-write', 'payment-event', 'receipt', 'backfill', 'commit'].includes(e)), f.events.join(',')) }
test('退款详情按全部保存明细仓：A头+A/B明细对A范围拒绝', async () => {
  const f = fixture()
  await assert.rejects(f.refundSvc.findById(21, [1]), denied)
  noBusinessWrite(f)
})
test('退款创建/确认/取消/执行拒绝外仓明细，业务和原回执不写', async () => {
  for (const action of ['create', 'submit', 'cancel', 'execute']) {
    const f = fixture({ status: action === 'execute' ? 2 : 1 })
    const call = action === 'create' ? () => f.refundSvc.create({ saleOrderId: 11, amount: 10 }, actor, [1])
      : action === 'cancel' ? () => f.refundSvc.cancel(21, [1])
        : () => f.refundSvc[action](21, actor, [1], 'original-key')
    await assert.rejects(call(), denied)
    noBusinessWrite(f)
    assert.ok(!f.events.includes('request'), `${action}拒绝不进入原键`)
  }
})
test('退款成功原键先核当前全SO范围，终态原键仍可回原结果而不再写业务', async () => {
  for (const scope of [[1, 2], null]) {
    const f = fixture({ replay: true, status: 3 })
    assert.equal((await f.refundSvc.execute(21, actor, scope, 'original-key')).id, 21)
    noBusinessWrite(f)
    assert.ok(f.events.indexOf('lock-refund_orders') < f.events.indexOf('request'))
  }
  const revoked = fixture({ replay: true, status: 3 })
  await assert.rejects(revoked.refundSvc.execute(21, actor, [1], 'original-key'), denied)
  assert.ok(!revoked.events.includes('request')); noBusinessWrite(revoked)
})
test('退款创建同时提供原单编号和单号时不能静默忽略冲突，权限检查在来源提示之前', async () => {
  const input = { saleOrderId: 11, saleOrderNo: 'SO12', amount: 1, accountId: 1 }
  const scoped = fixture()
  await assert.rejects(scoped.refundSvc.create(input, actor, [1]), denied)
  noBusinessWrite(scoped)
  const full = fixture()
  await assert.rejects(full.refundSvc.create(input, actor, [1, 2]), { statusCode: 409, code: 'REFUND_SOURCE_MISMATCH' })
  noBusinessWrite(full)
  assert.equal((await full.refundSvc.create({ ...input, saleOrderNo: 'SO11' }, actor, [1, 2])).id, 21)
})

test('在途退款不得用合计掩盖单笔非分金额，范围拒绝优先且不生成单号', async () => {
  const pending = ['0.0040', '0.0060']
  const input = { saleOrderId: 11, amount: 99.99, accountId: 1 }
  const scoped = fixture({ pending })
  await assert.rejects(scoped.refundSvc.create(input, actor, [1]), denied)
  noBusinessWrite(scoped)
  const full = fixture({ pending })
  await assert.rejects(full.refundSvc.create(input, actor, [1, 2]),
    { statusCode: 409, code: 'CASH_LEGACY_PRECISION_REVIEW_REQUIRED' })
  noBusinessWrite(full)
  const valid = fixture({ pending: ['0.0100'] })
  assert.equal((await valid.refundSvc.create(input, actor, [1, 2])).id, 21)
})

test('退款金额上限保留，scope授权不能放开财务闸门', async () => {
  const amount = fixture({ lines: [1], paid: 5 })
  await assert.rejects(amount.refundSvc.create({ saleOrderId: 11, amount: 10, accountId: 1 }, actor, [1]), e => e.code === 'REFUND_EXCEED_PAID')
  noBusinessWrite(amount)
})
test('信用列表/COUNT共享SO整单谓词和参数，不先分页再裁剪；空scope拒绝全部', async () => {
  for (const scopeWarehouseIds of [[1, 2], [], null]) {
    const f = fixture()
    const { list } = await f.creditSvc.findAll({ keyword: '合成', startDate: '2026-10-01', endDate: '2026-10-13', scopeWarehouseIds })
    assert.deepEqual(copy(list.map(r => [r.overrideNo, r.usedCredit, r.overAmount])), scopeWarehouseIds?.length === 0 ? [] : [['CO31', 0, 90]])
    const qs = f.queries.filter(q => q.sql.includes('FROM sale_credit_overrides c'))
    assert.equal(qs.length, 2)
    if (scopeWarehouseIds === null) { assert.ok(qs.every(q => !q.sql.includes('scope_order'))); continue }
    if (!scopeWarehouseIds.length) { assert.ok(qs.every(q => /AND 1=0/.test(q.sql))); continue }
    assert.ok(qs.every(q => /EXISTS \(SELECT 1 FROM sale_orders scope_order/.test(q.sql) && /NOT EXISTS \(SELECT 1 FROM sale_order_items scope_item/.test(q.sql) && /COALESCE\(scope_item\.warehouse_id,\s*scope_order\.warehouse_id\)/.test(q.sql)))
    assert.deepEqual(qs[0].params.slice(0, -2), qs[1].params)
    assert.deepEqual(qs[1].params.slice(-2), [scopeWarehouseIds, scopeWarehouseIds])
  }
})
test('退款详情固定整单权限时点，拒绝时回滚，追溯也显式声明隔离级别', async () => {
  for (const trace of [false, true]) {
    const f = fixture()
    await assert.rejects(f.refundSvc.findById(21, [1], { trace }), denied)
    assert.deepEqual(f.events, ['repeatable','snapshot','rollback','release'])
    assert.ok(!f.queries.some(q => /FOR SHARE|FOR UPDATE|finance_account_transactions/.test(q.sql)))
  }
  const normal = fixture()
  assert.equal((await normal.refundSvc.findById(21, [1,2])).id, 21)
  assert.deepEqual(normal.events, ['repeatable','snapshot','commit','release'])
})
test('退款列表与COUNT共享整单仓谓词、日期绑定顺序，空/null范围维持合同', async () => {
  for (const scopeWarehouseIds of [[1, 2], [], null]) {
    const f = fixture()
    await f.refundSvc.findAll({ keyword: '合成', startDate: '2026-10-01', endDate: '2026-10-13', scopeWarehouseIds })
    assert.deepEqual(f.events, ['repeatable','snapshot','commit','release'])
    const qs = f.queries.filter(q => q.sql.includes('FROM refund_orders ro'))
    assert.equal(qs.length, 2)
    if (scopeWarehouseIds === null) { assert.ok(qs.every(q => !q.sql.includes('scope_order'))); continue }
    if (!scopeWarehouseIds.length) { assert.ok(qs.every(q => /AND 1=0/.test(q.sql))); continue }
    assert.ok(qs.every(q => /EXISTS \(SELECT 1 FROM sale_orders scope_order/.test(q.sql) && /COALESCE\(scope_item\.warehouse_id,\s*scope_order\.warehouse_id\)/.test(q.sql)))
    assert.deepEqual(qs[1].params.slice(0, -2), qs[0].params)
    assert.deepEqual(qs[0].params.slice(-2), [scopeWarehouseIds, scopeWarehouseIds])
  }
})
test('信用详情越仓拒绝先于审批资料读取；创建越仓不写信用快照/取号', async () => {
  const detail = fixture()
  await assert.rejects(detail.creditSvc.findById(31, [1]), denied)
  assert.ok(!detail.events.includes('approval-read'))
  const create = fixture()
  await assert.rejects(create.creditSvc.create({ saleOrderId: 11, reason: '合成原因' }, actor, [1]), denied)
  noBusinessWrite(create)
})
test('同仓/多仓/null允许信用创建与退款草稿，NULL行沿头仓', async () => {
  for (const scope of [[1, 2], null]) {
    const f = fixture()
    assert.equal((await f.creditSvc.create({ saleOrderId: 11 }, actor, scope)).id, 31)
    assert.equal((await f.refundSvc.create({ saleOrderId: 11, amount: 10, accountId: 1 }, actor, scope)).id, 21)
  }
  const fallback = fixture({ lines: [null, 1] })
  assert.equal((await fallback.creditSvc.findById(31, [1])).id, 31)
  for (const service of ['refundSvc', 'creditSvc']) {
    const empty = fixture({ lines: [1] })
    await assert.rejects(empty[service].findById(service === 'refundSvc' ? 21 : 31, []), denied)
  }
})
test('数量0的保存外仓行也拒绝，写事务用当前共享读，详情不加写锁', async () => {
  const zero = fixture({ zeroQuantity: true })
  await assert.rejects(zero.creditSvc.findById(31, [1]), denied)
  assert.ok(zero.queries.some(q => /FROM sale_order_items/.test(q.sql)))
  assert.ok(zero.queries.every(q => !/FOR SHARE|FOR UPDATE/.test(q.sql)))
  const write = fixture({ lines: [1] })
  await write.creditSvc.create({ saleOrderId: 11 }, actor, [1])
  const auth = write.queries.filter(q => /SELECT id, warehouse_id FROM sale_orders|SELECT warehouse_id FROM sale_order_items/.test(q.sql))
  assert.equal(auth.length, 2); assert.ok(auth.every(q => /FOR SHARE$/.test(q.sql)))
})
const receipt = { status: 'success', resourceType: 'refund_order', resourceId: 21, data: { id: 21, refundNo: 'RF21', amount: 10 } }
test('退款创建回执按实际命中动作核对申请编号、退款号与全部销售行仓，兼容旧固定键', async () => {
  for (const matchedAction of ['refund.order.create', 'refund.order.create.1234567890123456', 'refund.order.create.aa00112233445566']) {
    const context = { matchedAction, requestedAction: 'refund' }
    const f = fixture()
    await assert.rejects(receiptModule().assertRefundReceipt(f.db, receipt, [1], context), denied)
    await receiptModule().assertRefundReceipt(f.db, receipt, [1,2], context)
    assert.ok(f.queries.every(q => /^SELECT/.test(q.sql)))
    for (const changed of [{ resourceId: 20 }, { resourceType: 'sale_order' }, { data: { id: 21, refundNo: 'OTHER' } }, { status: 'pending' }]) {
      await assert.rejects(receiptModule().assertRefundReceipt(f.db, { ...receipt, ...changed }, [1,2], context),
        e => e.code === 'REFUND_RECEIPT_INVALID')
    }
  }
})
test('退款执行回执不可借用同键其他单据的身份或结果', async () => {
  const f = fixture()
  for (const [requestedAction, matchedAction] of [
    ['refund.execute.22', 'refund.execute'], ['refund.execute.22', 'refund.execute.21'],
    ['refund.order.create', 'refund.execute.21'], ['refund.execute.21', 'refund.order.create'],
  ]) {
    await assert.rejects(receiptModule().assertRefundReceipt(f.db, receipt, [1,2], { requestedAction, matchedAction }),
      e => e.code === 'REFUND_RECEIPT_INVALID')
  }
})
const receiptModule = transform => load('modules/refunds/refund-orders.scope.js', { '../../utils/AppError': AppError, '../../utils/saleDocumentScope': saleScope }, transform)
test('本人退款GET实际命中action核原资源与全SO范围，exact/base/宽prefix仍同范围且只读', async () => {
  for (const requestedAction of ['refund.execute.21', 'refund.execute', 'refund']) {
    const f = fixture(), context = { requestedAction, matchedAction: 'refund.execute.21' }
    await receiptModule().assertRefundReceipt(f.db, receipt, [1, 2], context)
    await receiptModule().assertRefundReceipt(f.db, receipt, null, context)
    await assert.rejects(receiptModule().assertRefundReceipt(f.db, receipt, [1], context), denied)
    assert.ok(f.queries.every(q => /^SELECT/.test(q.sql) && !/FOR SHARE|FOR UPDATE|sys_role|permission/.test(q.sql)))
  }
})
test('本人退款GET身份矛盾/强转伪ID拒绝且不读资料，pending/notfound/非实际命中域不虚构资源', async () => {
  for (const changed of [{ resourceType: 'sale_order' }, { resourceId: true }, { resourceId: '21.0' }, { data: { id: 22 } }, { data: { id: true } }]) {
    const f = fixture()
    await assert.rejects(receiptModule().assertRefundReceipt(f.db, { ...receipt, ...changed }, [1, 2], { matchedAction: 'refund.execute.21' }), e => e.code === 'REFUND_RECEIPT_INVALID')
    assert.equal(f.queries.length, 0)
  }
  const action = fixture()
  await assert.rejects(receiptModule().assertRefundReceipt(action.db, receipt, null, { matchedAction: 'refund.execute.22' }), e => e.code === 'REFUND_RECEIPT_INVALID')
  assert.equal(action.queries.length, 0)
  for (const [data, context] of [[{ status: 'pending' }, { matchedAction: 'refund.execute.21' }], [{ status: 'not_found' }, { matchedAction: 'refund.execute.21' }], [receipt, { requestedAction: 'refund.execute', matchedAction: 'sale.reserve.21' }]]) {
    const f = fixture(); await receiptModule().assertRefundReceipt(f.db, data, [1], context); assert.equal(f.queries.length, 0)
  }
})
test('缺来源只在纯模型failclosed，不构造实际孤儿历史；同款helper保护动态列名', async () => {
  const f = fixture({ missingSale: true })
  await assert.rejects(f.refundSvc.findById(21, [1]), denied)
  await assert.rejects(f.creditSvc.findById(31, [1]), denied)
  assert.throws(() => saleScope.saleDocumentScopeFilter([1], 'c.sale_order_id) OR 1=1'), e => e.code === 'INTERNAL_CONFIG')
})
test('反向移除本人回执scope门，既定越仓反例立即无法拒绝', async () => {
  const transformed = receiptModule(source => source.replace("  await assertSaleDocumentInScope(db, scopeWarehouseIds, refund.sale_order_id, { entityName: '退款单' })", ''))
  const f = fixture()
  await assert.rejects(async () => { await assert.rejects(transformed.assertRefundReceipt(f.db, receipt, [1], { matchedAction: 'refund.execute.21' }), denied) }, e => e.code === 'ERR_ASSERTION' && e.message.includes('Missing expected rejection'))
})
test('信用controller只用认证用户仓范围，不接受query/body自称scope', async () => {
  const calls = [], service = { async findAll(...a) { calls.push(['list', ...a]); return {} }, async findById(...a) { calls.push(['detail', ...a]); return {} }, async create(...a) { calls.push(['create', ...a]); return {} } }
  const ctrl = load('modules/credit-overrides/credit-overrides.controller.js', {
    '../../utils/requestKey': require('../backend/src/utils/requestKey'),
    '../../utils/pagination': require('../backend/src/utils/pagination'),
    './credit-overrides.service': service,
    '../../utils/response': { successResponse() {} },
    '../../utils/operator': { getOperatorFromRequest: () => actor },
  })
  for (const warehouseIds of [[1], [], null]) {
    await ctrl.list({ query: { scopeWarehouseIds: null }, user: { warehouseIds } }, {}, e => { throw e })
    await ctrl.detail({ params: { id: 31 }, user: { warehouseIds } }, {}, e => { throw e })
    await ctrl.create({ body: { saleOrderId: 11, scopeWarehouseIds: null }, user: { warehouseIds } }, {}, e => { throw e })
    assert.deepEqual(calls.at(-3)[1].scopeWarehouseIds, warehouseIds)
    assert.deepEqual(calls.at(-2)[2], warehouseIds)
    assert.deepEqual(calls.at(-1)[3], warehouseIds)
    const previous = calls.length
    await assert.rejects(ctrl.list({
      query: { pageSize: ['1', '2'], scopeWarehouseIds: null }, user: { warehouseIds },
    }, {}, e => { throw e }), e => e.statusCode === 400 && e.message === '分页参数无效')
    assert.equal(calls.length, previous)
  }
})
test('既有credit submit/cancel本人门、自批门未被scope修复替代', async () => {
  for (const action of ['submit', 'cancel']) {
    const f = fixture({ owner: 8 })
    await assert.rejects(f.creditSvc[action](31, actor), e => e.statusCode === 403)
    noBusinessWrite(f)
  }
  for (const action of ['approve', 'reject']) {
    const f = fixture()
    await assert.rejects(action === 'reject' ? f.creditSvc.reject(31, { reason: '合成驳回' }, actor) : f.creditSvc.approve(31, actor), e => e.statusCode === 403)
    noBusinessWrite(f)
  }
})

test('放行申请详情、仓库校验和实例共用只读连接，拒绝时回滚且不查审批', async () => {
  for (const allowed of [true, false]) {
    const f = fixture()
    f.pool.query = () => assert.fail('详情不能绕过只读快照')
    const read = () => f.creditSvc.findById(31, allowed ? [1,2] : [1])
    if (allowed) assert.equal((await read()).id, 31)
    else await assert.rejects(read, denied)
    assert.deepEqual(f.events, ['repeatable','snapshot', ...(allowed ? ['approval-read','commit'] : ['rollback']), 'release'])
  }
})

test('放行列表同一快照读取分页，纯草稿仍核经办人权限，不读取审批任务', async () => {
  const f = fixture()
  f.pool.query = () => assert.fail('列表不能绕过只读快照')
  const r = await f.creditSvc.findAll({ scopeWarehouseIds:[1,2], actorId: actor.userId })
  assert.equal(r.list[0].canManage, false)
  assert.equal(r.list[0].isSelfApproval, true)
  assert.equal(r.list[0].canApprove, false)
  assert.equal(r.list[0].currentTaskId, null)
  assert.deepEqual(f.events, ['repeatable','snapshot','commit','release'])
  assert.ok(!f.queries.some(q => q.sql.includes('approval_instance_tasks')))
})

test('异常退款过滤条件应在查询之前给出明确错误，避免无效筛选扩大结果', async () => {
  const f = fixture()
  for (const input of [{ keyword: ['A'] }, { saleOrderNo: ['SO11'] }, { status: [1] }, { status: '1.0' }, { status: 0 }, { status: NaN }]) {
    await assert.rejects(f.refundSvc.findAll(input), { statusCode: 400, code: 'INVALID_REFUND_FILTER' })
  }
  for (const input of [{ startDate: '2026-02-29' }, { endDate: ['2026-10-01'] }, { startDate: '2026-10-12', endDate: '2026-10-01' }]) {
    await assert.rejects(f.refundSvc.findAll(input), { statusCode: 400, code: 'INVALID_REFUND_DATE_RANGE' })
  }
  assert.deepEqual(f.events, [])
  assert.deepEqual(f.queries, [])
})
