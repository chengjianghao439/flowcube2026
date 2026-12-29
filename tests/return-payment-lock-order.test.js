// Real helpers and statement projection; all SQL/event boundaries are offline.
// Reverse: reject statement-before-payment or remove current projection option => failures below.
const { test, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const AppError = require('../backend/src/utils/AppError')
const base = path.resolve(__dirname, '../backend/src')
const unknown = []
afterEach(() => { assert.deepEqual(unknown.splice(0), []) })
function load(file, deps) {
  const filename = path.join(base, file), module = { exports: {} }
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { module, require: name => {
    if (Object.hasOwn(deps, name)) return deps[name]
    unknown.push(`require ${file}: ${name}`); throw Error(`Unstubbed require ${file}: ${name}`)
  } }, { filename })
  return module.exports
}
function fixture({ movedMember = false, movedRecord = false, paid = 20, balance = 100 - paid, projectionRows, snapshotEmpty = false, currentExists = true, recordType = 1, adjustments = [] } = {}) {
  const events = [], updates = [], sqls = [], statementBindings = []
  const record = { id: 5, type: recordType, order_id: 10, order_no: recordType === 2 ? 'SO10' : 'PO10', total_amount: 100, paid_amount: paid, balance }
  const conn = { query: async (sql, params = []) => {
    sqls.push(sql)
    if (sql.includes('FROM payment_adjustments')) {
      assert.equal(params[0], 5)
      assert.match(sql, /ORDER BY id FOR SHARE$/)
      assert.ok(events.includes('AP') && !events.includes('writeAP'))
      events.push('adjustments:S')
      return [adjustments]
    }
    if (sql.includes('FROM payment_records WHERE')) {
      if (sql.includes('FOR UPDATE')) { events.push('AP'); return [[{ ...record, id: movedRecord ? 6 : 5 }]] }
      if (sql.includes('FOR SHARE')) { events.push('currentPresence'); return [currentExists ? [{ ...record }] : []] }
      events.push('peek'); return [snapshotEmpty ? [] : [{ ...record }]]
    }
    if (/SELECT (?:DISTINCT )?statement_id/.test(sql)) {
      const members = movedMember && /FOR SHARE|FOR UPDATE/.test(sql) ? [2, 20] : [2, 10]
      return [members.map(statement_id => ({ statement_id }))]
    }
    if (sql.includes('FROM reconciliation_statements') && sql.includes('FOR UPDATE')) { events.push(`stmt:${params[0]}`); return [[{ id: params[0], status: 2 }]] }
    if (sql.includes('FROM reconciliation_statement_items i')) {
      if (/FOR SHARE|FOR UPDATE/.test(sql)) return [projectionRows || [{ total_amount: 90, paid_amount: paid, balance: 90 - paid }, { total_amount: 40, paid_amount: 10, balance: 30 }]]
      return [[{ total: 999, paid: 0 }]] // RR read view established before a lock wait.
    }
    if (sql.includes('SELECT status FROM reconciliation_statements')) return [[{ status: 2 }]]
    if (sql.includes('UPDATE payment_records')) { events.push('writeAP'); updates.push(params); return [{ affectedRows: 1 }] }
    if (sql.includes('UPDATE reconciliation_statements')) {
      events.push('projection'); statementBindings.push(params)
      // Bindings may be exact DECIMAL4 text. Existing assertions inspect the
      // stored projection value; preserve and separately test the raw binding.
      const decimal = require('../backend/src/utils/decimalMoney')
      updates.push(params.map((value, index) => index < 3 ? Number(decimal.moneyText(decimal.moneyUnits(value))) : value))
      return [{ affectedRows: 1 }]
    }
    unknown.push(`SQL ${sql}`); throw Error(`Unexpected SQL ${sql}`)
  } }
  const statements = load('modules/payments/reconciliation-statements.service.js', {
    './payment-query': require('../backend/src/modules/payments/payment-query'),
    '../../utils/exportRows': require('../backend/src/utils/exportRows'),
    '../../config/db': {}, '../../utils/AppError': AppError, '../../utils/cashMoney': require('../backend/src/utils/cashMoney'),
    '../../utils/codeGenerator': {}, '../../utils/decimalMoney': require('../backend/src/utils/decimalMoney'), '../../constants/settlementType': { SETTLEMENT_TYPE: { MONTHLY: 2 } }, '../../utils/pagination': {},
  })
  const helpers = load('modules/returns/returns.helpers.js', {
    '../payments/party-identity': require('../backend/src/modules/payments/party-identity'),
    '../payments/payment-balances': require('../backend/src/modules/payments/payment-balances'),
    '../payments/record-adjustments': require('../backend/src/modules/payments/record-adjustments'),
    '../../utils/AppError': AppError, '../../utils/codeGenerator': {}, '../../utils/cashMoney': require('../backend/src/utils/cashMoney'),
    '../payments/payment-events.service': { PAYMENT_EVENT: {}, record: async actual => { assert.equal(actual, conn); events.push('event') } },
    '../payments/reconciliation-statements.service': statements, '../../utils/requestContext': { getRequestId: () => null },
  })
  return { conn, helpers, statements, events, updates, sqls, statementBindings }
}
const returnScope = load('utils/warehouseScope.js', { '../config/db': {}, './AppError': AppError })
function saleCreateFixture({ replay = false, warehouse = 8, line = 8, returned = 0, unavailable = false, missingMaster, poolFactory } = {}) {
  const events = [], writes = []
  const order = { id: 10, order_no: 'SO10', customer_id: 3, warehouse_id: 8 }
  const conn = {
    beginTransaction: async () => events.push('begin'), rollback: async () => events.push('rollback'),
    commit: async () => events.push('commit'), release: () => events.push('release'),
    async query(sql, args) {
      if (sql.includes('FROM operation_requests')) {
        assert.match(sql, /WHERE id=\? FOR SHARE$/)
        assert.equal(args[0], 45)
        return [[{ resource_type: 'sale_return', resource_id: 11 }]]
      }
      if (sql.includes('FROM sale_returns r')) {
        assert.match(sql, /WHERE r.id=\? FOR SHARE NOWAIT$/)
        assert.equal(args[0], 11)
        if (unavailable) throw Object.assign(Error('busy'), { code: 'ER_LOCK_NOWAIT' })
        return [[{ id: 11, return_no: 'SR11', warehouse_id: warehouse, source_id: 10, order_id: 10, order_warehouse_id: 8, item_warehouse_id: line }]]
      }
      const table = /^SELECT id FROM (sale_customers|inventory_warehouses) WHERE id=\? AND deleted_at IS NULL FOR SHARE$/.exec(sql)?.[1]
      if (table) {
        assert.equal(writes.length, 0)
        assert.equal(args[0], table === 'sale_customers' ? 3 : 8)
        events.push(table)
        return [table === missingMaster ? [] : [{ id: args[0], is_active: 0 }]]
      }
      if (sql.startsWith('SELECT * FROM sale_orders')) {
        assert.match(sql, /FOR SHARE$/)
        events.push('SO')
        return [args[0] === (sql.includes('order_no=?') ? order.order_no : order.id) ? [order] : []]
      }
      if (sql.startsWith('SELECT warehouse_id FROM sale_order_items')) return [[{ warehouse_id: line }]]
      if (sql.startsWith('SELECT id FROM sale_order_items')) {
        assert.match(sql, /FOR UPDATE$/)
        events.push('SOI')
        return [[{ id: 101 }]]
      }
      if (sql.startsWith('SELECT soi.id,')) return [[{ id: 101, product_id: 4, unit_price: 8, shipped_qty: 2, resolved_warehouse_id: line }]]
      if (sql.startsWith('SELECT sri.sale_item_id,')) {
        assert.match(sql, /FOR SHARE$/)
        return [[{ sale_item_id: 101, quantity: returned }]]
      }
      if (sql.startsWith('INSERT INTO sale_return')) { writes.push(args); return [{ insertId: 11 }] }
      unknown.push(sql); throw Error('unexpected SQL')
    },
  }
  const pool = poolFactory ? poolFactory(conn) : {
    getConnection: async () => conn,
    async query() { throw Error('POOL_REENTRY: 销退事务不得重复借连接') },
  }
  const receipt = 'modules/returns/returns.create-receipt.js'
  const service = load('modules/returns/returns-sale.service.js', {
    '../../utils/readSnapshot': require('../backend/src/utils/readSnapshot'),
    '../../constants/saleOrderStatus': require('../backend/src/constants/saleOrderStatus'),
    '../../config/db': { pool }, '../../utils/AppError': AppError, '../../utils/cashMoney': require('../backend/src/utils/cashMoney'),
    '../../utils/warehouseScope': returnScope, '../../utils/requestContext': { getRequestId() { return null } },
    '../../utils/statusTransition': {}, '../../constants/documentStatusRules': {}, '../../utils/saleDocumentScope': {}, '../../utils/pagination': {},
    '../sale/sale.commercial-store': { assertModel() {}, assertRequestKey() {}, assertRevision() {} }, '../sale/sale.commercial-returns': {},
    '../sale/sale.ordinary-return-money': { async prepareCreate() { return null } },
    '../return-tasks/return-tasks.service': {}, '../../engine/containerEngine': {},
    './return-events.service': { RETURN_EVENT: {}, record: async db => assert.equal(db, conn) },
    './returns.helpers': { genNo: async () => 'SR11' },
    '../../utils/unitConversion': { foldEntryItems: async (_db, items) => items.map(i => ({ ...i, entryQty: i.quantity, conversionRate: 1 })) },
    './returns.create-receipt': load(receipt, { '../../utils/AppError': AppError, '../../utils/warehouseScope': returnScope }),
    '../../utils/operationRequest': {
      async beginCreationOperationRequest(db, { action }) {
        assert.equal(db, conn); assert.equal(action, 'saleReturn.create')
        return { id: 45, replay, responseData: { id: 11, returnNo: 'SR11' } }
      },
      async completeOperationRequest(db, _state, result) {
        assert.equal(db, conn); assert.equal(result.resourceType, 'sale_return'); assert.equal(result.resourceId, 11)
      },
    },
  })
  const create = options => service.createSR({
    operator: { userId: 7, realName: '合成' }, requestKey: 'same-key', customerId: 3, warehouseId: 8, scopeWarehouseIds: [8],
    items: [{ productId: 4, sourceItemId: 101, quantity: 2, unitPrice: 99 }], ...options,
  })
  return { create, events, writes }
}
test('销退只给原单号、只给 ID 和两者一致均复用同一连接，保留来源锁与原价', async () => {
  const { boundPoolAcquisition } = require('../backend/src/utils/boundedPool')
  for (const source of [{ saleOrderNo: 'SO10' }, { saleOrderId: 10 }, { saleOrderId: 10, saleOrderNo: 'SO10' }]) {
    let acquisitions = 0
    const f = saleCreateFixture({ poolFactory: conn => boundPoolAcquisition({
      async getConnection() {
        assert.equal(++acquisitions, 1, '锁定原销售单后不得重复借连接')
        return conn
      },
    }, { warnCooldownMs: Infinity }) })
    assert.deepEqual({ ...await f.create(source) }, { id: 11, returnNo: 'SR11' })
    assert.equal(acquisitions, 1)
    assert.deepEqual(f.events, ['begin', 'SO', 'SOI', 'commit', 'release'])
    assert.deepEqual(Array.from(f.writes[0]).slice(5, 8), [10, 'SO10', 16])
    assert.equal(f.writes[1][0][0][13], 8)
  }
})
test('销退双填冲突、来源消失、明细越仓、已占完额度均不落单', async () => {
  for (const [options, source, expected] of [
    [{}, { saleOrderId: 10, saleOrderNo: 'SO99' }, 'SALE_RETURN_SOURCE_INVALID'],
    [{}, { saleOrderNo: 'SO99' }, 404],
    [{ line: 9 }, { saleOrderNo: 'SO10' }, 'WAREHOUSE_SCOPE_DENIED'],
    [{ returned: 2 }, { saleOrderNo: 'SO10' }, 409],
  ]) {
    const f = saleCreateFixture(options)
    await assert.rejects(f.create(source), e => (e.code || e.statusCode) === expected)
    assert.deepEqual(f.events.slice(-2), ['rollback', 'release'])
    assert.equal(f.writes.length, 0)
  }
})
test('普通销退允许完整无源，拒绝脱离原单的来源行，历史同键优先保留已知结果', async () => {
  const manual = saleCreateFixture()
  const item = { productId: 4, quantity: 2, unitPrice: 99 }
  assert.deepEqual({ ...await manual.create({ items: [item] }) }, { id: 11, returnNo: 'SR11' })
  assert.deepEqual(Array.from(manual.writes[0]).slice(5, 8), [null, null, 198])
  assert.equal(manual.writes[1][0][0][1], null)
  assert.deepEqual(manual.events, ['begin', 'sale_customers', 'inventory_warehouses', 'commit', 'release'])
  const orphan = saleCreateFixture()
  await assert.rejects(orphan.create({ items: [item, { ...item, sourceItemId: 101 }] }), { code: 'SALE_RETURN_SOURCE_INVALID', statusCode: 409 })
  assert.deepEqual(orphan.events, ['begin', 'rollback', 'release'])
  assert.equal(orphan.writes.length, 0)
  const history = saleCreateFixture({ replay: true })
  assert.deepEqual({ ...await history.create({}) }, { id: 11, returnNo: 'SR11' })
  assert.equal(history.writes.length, 0)
})
test('手工销退客户或仓库已删除时拒绝新建，原仓域校验先行', async () => {
  const items = [{ productId: 4, quantity: 2, unitPrice: 99 }]
  for (const missingMaster of ['sale_customers', 'inventory_warehouses']) {
    const f = saleCreateFixture({ missingMaster })
    await assert.rejects(f.create({ items }), {
      statusCode: 404, message: missingMaster === 'sale_customers' ? '客户不存在' : '仓库不存在',
    })
    assert.deepEqual(f.events.slice(-2), ['rollback', 'release'])
    assert.equal(f.writes.length, 0)
  }
  const outside = saleCreateFixture()
  await assert.rejects(outside.create({ warehouseId: 9, items }), { code: 'WAREHOUSE_SCOPE_DENIED' })
  assert.deepEqual(outside.events, [])
})
test('销退旧键按已存退单和原销售单全仓核验，锁忙需原键重试', async () => {
  for (const [options, expected] of [[{}, null], [{ warehouse: 9 }, 'WAREHOUSE_SCOPE_DENIED'], [{ line: 9 }, 'WAREHOUSE_SCOPE_DENIED'], [{ unavailable: true }, 'REQUEST_IN_PROGRESS']]) {
    const f = saleCreateFixture({ replay: true, ...options })
    if (expected) await assert.rejects(f.create({}), e => e.code === expected)
    else assert.deepEqual({ ...await f.create({}) }, { id: 11, returnNo: 'SR11' })
    assert.deepEqual(f.events, ['begin', 'rollback', 'release'])
    assert.equal(f.writes.length, 0)
  }
})
const input = { recordType: 1, orderId: 10, orderNo: 'PO10', returnNo: 'PR11', returnType: 'purchase', amount: 10, operator: { userId: 9 } }
test('return adjustment locks all statements ascending before current AP; original money and event preserved', async () => {
  const f = fixture()
  const result = await f.helpers.adjustPaymentRecordForReturn(f.conn, input)
  assert.deepEqual(f.events.filter(e => e.startsWith('stmt') || e === 'AP'), ['stmt:2', 'stmt:10', 'AP'])
  assert.equal(result.newTotal, 90); assert.equal(result.newBalance, 70)
  assert.equal(f.updates[0][0], 90); assert.equal(f.updates[0][3], 5)
  assert.ok(f.events.includes('event'))
})
test('statement membership drift after AP wait rejects without locking a new statement or writing money', async () => {
  const f = fixture({ movedMember: true })
  await assert.rejects(f.helpers.adjustPaymentRecordForReturn(f.conn, input), e => e.code === 'RETURN_PAYMENT_CONTEXT_CHANGED')
  assert.ok(!f.events.includes('stmt:20')); assert.equal(f.updates.length, 0)
})
test('latest payment identity drift rejects without applying return to another record', async () => {
  const f = fixture({ movedRecord: true })
  await assert.rejects(f.helpers.adjustPaymentRecordForReturn(f.conn, input), e => e.code === 'RETURN_PAYMENT_CONTEXT_CHANGED')
  assert.equal(f.updates.length, 0)
})
test('return refresh uses current complete member rows after locks rather than old RR aggregate', async () => {
  const f = fixture()
  await f.helpers.adjustPaymentRecordForReturn(f.conn, input)
  const projections = f.updates.slice(1)
  assert.equal(projections.length, 2)
  for (const args of projections) { assert.equal(args[0], 130); assert.equal(args[1], 30); assert.equal(args[2], 100) }
})
test('paid80 / total100 / return30 decouples return from refund and records excessPaidAmount=10', async () => {
  const f = fixture({ paid: 80 })
  const res = await f.helpers.adjustPaymentRecordForReturn(f.conn, { ...input, amount: 30 })
  assert.equal(res.newTotal, 70)
  assert.equal(res.newBalance, 0)
  assert.equal(res.excessPaidAmount, 10)
  assert.ok(f.updates.length >= 1)
  // Default strict headroom check still rejects 409 when allowExcessCredit is not set,
  // while allowExcessCredit=true permits return execution without blocking warehouse logistics.
  await assert.rejects(f.helpers.assertReturnPaymentHeadroom(f.conn, { ...input, amount: 30 }), e => e.statusCode === 409)
  await assert.doesNotReject(f.helpers.assertReturnPaymentHeadroom(f.conn, { ...input, amount: 30, allowExcessCredit: true }))
})
test('other statement refresh callers retain their original aggregate/default read contract', async () => {
  const f = fixture()
  const result = await f.statements.refreshSettlement(f.conn, 2)
  assert.equal(result.total, 999)
  assert.ok(!f.sqls.some(sql => /FOR SHARE|FOR UPDATE/.test(sql)))
})
test('current member projection retains four-decimal monetary totals instead of binary summation tails', async () => {
  const f = fixture({ projectionRows: [{ total_amount: '0.1000', paid_amount: '0.1000' }, { total_amount: '0.2000', paid_amount: '0.2000' }] })
  const result = await f.statements.refreshSettlement(f.conn, 2, { currentRead: true })
  assert.equal(result.total, 0.3); assert.equal(result.paid, 0.3)
  assert.equal(f.updates[0][0], 0.3); assert.equal(f.updates[0][1], 0.3)
})
test('statement fixture retains exact raw DECIMAL4 bindings as well as stored values', async () => {
  const f = fixture({ projectionRows: [{ total_amount: '0.3000', paid_amount: '0.1000' }] })
  const result = await f.statements.refreshSettlement(f.conn, 2, { currentRead: true })
  assert.equal(result.balance, 0.2)
  assert.deepEqual(Array.from(f.statementBindings[0]).slice(0, 3), ['0.3000', '0.1000', '0.2000'])
  assert.deepEqual(Array.from(f.updates[0]).slice(0, 3), [0.3, 0.1, 0.2])
})
const saleInput = { ...input, recordType: 2, orderNo: 'SO10', returnNo: 'SR11', returnType: 'sale' }
test('退货冲减无论新旧来源都在原账款锁内校验折让归属，传入的预锁上下文必须匹配本单', async () => {
  for (const item of [input, saleInput]) {
    for (const existingContext of [false, true]) {
      const f = fixture({ recordType: item.recordType, adjustments: [
        { party_type: item.recordType, party_id: 4, amount: '0.30', status: 1 },
      ] })
      const paymentContext = existingContext ? await f.helpers.lockReturnPaymentRecord(f.conn, item) : null
      await assert.rejects(f.helpers.adjustPaymentRecordForReturn(f.conn, { ...item, sourcePartyId: 3, paymentContext }),
        { statusCode: 409, code: 'PAYMENT_ADJUSTMENT_REVIEW_REQUIRED' })
      assert.ok(f.events.includes('adjustments:S'))
      assert.deepEqual(f.updates, [])
    }
    const f = fixture({ recordType: item.recordType })
    const paymentContext = await f.helpers.lockReturnPaymentRecord(f.conn, item)
    for (const changed of [{ orderId: 11 }, { recordType: 3 - item.recordType }, { orderNo: 'OTHER' }]) {
      await assert.rejects(f.helpers.adjustPaymentRecordForReturn(f.conn, { ...item, ...changed, paymentContext }),
        { statusCode: 409, code: 'RETURN_PAYMENT_CONTEXT_CHANGED' })
    }
    assert.deepEqual(f.updates, [])
  }
})

test('普通销售退货在应收锁内核对折让，不能以原成交额覆盖或多扣原折让', async () => {
  const setup = () => fixture({ recordType: 2, adjustments: [{ party_type: 2, amount: '0.30', status: 1 }] })
  const f = setup()
  const result = await f.helpers.adjustPaymentRecordForReturn(f.conn, { ...saleInput, expectedTotal: 100.30 })
  assert.equal(result.newTotal, 90)
  assert.equal(result.newBalance, 70)
  assert.ok(f.events.includes('adjustments:S'))
  for (const expectedTotal of [100.29, 100, 100.31]) {
    const bad = setup()
    await assert.rejects(bad.helpers.adjustPaymentRecordForReturn(bad.conn, { ...saleInput, expectedTotal }),
      { statusCode: 409, code: 'SALE_RETURN_NET_BASIS_REQUIRED' })
    assert.deepEqual(bad.updates, [])
  }
})
test('ordinary sale return empty RR identity but current AR exists rejects before statements, money or events', async () => {
  const f = fixture({ snapshotEmpty: true, recordType: 2 })
  await assert.rejects(f.helpers.adjustPaymentRecordForReturn(f.conn, saleInput), e => e.code === 'RETURN_PAYMENT_CONTEXT_CHANGED')
  assert.deepEqual(f.events, ['peek', 'currentPresence'])
  assert.equal(f.updates.length, 0)
  assert.ok(f.sqls.every(sql => sql.includes('FROM payment_records WHERE')))
})
test('ordinary sale return truly missing current AR retains null and performs no writes or statement locks', async () => {
  const f = fixture({ snapshotEmpty: true, currentExists: false, recordType: 2 })
  assert.equal(await f.helpers.adjustPaymentRecordForReturn(f.conn, saleInput), null)
  assert.deepEqual(f.events, ['peek', 'currentPresence'])
  assert.equal(f.updates.length, 0)
  assert.ok(f.sqls.every(sql => sql.includes('FROM payment_records WHERE')))
})

test('PR explicit headroom opt-in supplies exact RF source; ordinary sale/manual or no exact PO retain old unstructured 409', async () => {
  const f = fixture({ paid: 80 })
  await assert.rejects(f.helpers.assertReturnPaymentHeadroom(f.conn, { ...input, amount: 30, purchaseReturnId: 11 }), e => {
    assert.equal(e.code, 'PURCHASE_RETURN_REFUND_REQUIRED')
    assert.equal(e.data.purchaseReturnId, 11); assert.equal(e.data.purchaseOrderId, 10)
    assert.match(e.message, /负余额/); return e.statusCode === 409
  })
  for (const variant of [{ ...saleInput, purchaseReturnId: 11 }, { ...input }, { ...input, orderId: null, purchaseReturnId: 11 }, { ...input, recordType: 0, purchaseReturnId: 11 }]) {
    await assert.rejects(f.helpers.assertReturnPaymentHeadroom(f.conn, { ...variant, amount: 30 }), e => e.statusCode === 409 && !e.code && !e.data)
  }
  assert.equal(f.updates.length, 0)
})

test('采购和销售退货在确认与最终冲账分别核对原余额，旧账差额与负实收均不得被自动改写', async () => {
  for (const item of [input, saleInput]) {
    for (const fault of [
      { balance: 80.01 }, { balance: 79.99 }, { paid: -1, balance: 101 }, { paid: 101, balance: 0.01 },
    ]) {
      for (const phase of ['confirm', 'locked', 'direct']) {
        const f = fixture({ ...fault, recordType: item.recordType })
        const paymentContext = phase === 'locked' ? await f.helpers.lockReturnPaymentRecord(f.conn, item) : null
        const attempt = phase === 'confirm'
          ? f.helpers.assertReturnPaymentHeadroom(f.conn, { ...item, allowExcessCredit: true })
          : f.helpers.adjustPaymentRecordForReturn(f.conn, { ...item, paymentContext })
        await assert.rejects(attempt, { statusCode: 409, code: 'PAYMENT_BALANCE_REVIEW_REQUIRED' })
        assert.equal(f.updates.length, 0)
        assert.ok(!f.events.includes('event'))
      }
    }
    const credit = fixture({
      recordType: item.recordType, paid: 99.99, balance: 0.01,
      projectionRows: [{ total_amount: 99, paid_amount: 99.99, balance: 0 }],
    })
    const preview = await credit.helpers.assertReturnPaymentHeadroom(credit.conn, { ...item, amount: 1, allowExcessCredit: true })
    assert.equal(preview.excessCredit, 0.99)
    const applied = await credit.helpers.adjustPaymentRecordForReturn(credit.conn, { ...item, amount: 1 })
    assert.deepEqual([applied.newTotal, applied.newBalance, applied.excessPaidAmount, applied.status], [99, 0, 0.99, 3])
  }
})

test('确认和实际退货均不得以负冲减额增记原账款', async () => {
  for (const source of [input, saleInput]) {
    const f = fixture({ recordType: source.recordType })
    const negative = { ...source, amount: -0.01, allowExcessCredit: true }
    await assert.rejects(f.helpers.assertReturnPaymentHeadroom(f.conn, negative),
      { statusCode: 409, code: 'RETURN_AMOUNT_REVIEW_REQUIRED' })
    await assert.rejects(f.helpers.adjustPaymentRecordForReturn(f.conn, negative),
      { statusCode: 409, code: 'RETURN_AMOUNT_REVIEW_REQUIRED' })
    assert.equal(f.updates.length, 0)
    assert.ok(!f.events.includes('event'))
  }
})

test('退货分摊复用同一连接和原账款的折让依据，复制或二次冲减须拒绝', async () => {
  const f = fixture({ recordType: 2, adjustments: [{ status: 1, party_type: 2, party_id: 9, amount: '0.30' }] })
  const params = { ...saleInput, sourcePartyId: 9 }
  const paymentContext = await f.helpers.lockReturnPaymentRecord(f.conn, params)
  const apply = (conn, context) => f.helpers.adjustPaymentRecordForReturn(conn,
    { ...params, paymentContext: context, expectedTotal: 100.30 })
  const changed = { statusCode: 409, code: 'RETURN_PAYMENT_CONTEXT_CHANGED' }
  await assert.rejects(apply({ query: async () => { throw Error('不得交给另一连接') } }, paymentContext), changed)
  await assert.rejects(apply(f.conn, { ...paymentContext }), changed)
  assert.equal(f.updates.length, 0)
  assert.equal(paymentContext.adjusted, 30n)
  assert.equal(f.events.filter(e => e === 'adjustments:S').length, 1)
  const applied = await apply(f.conn, paymentContext)
  assert.equal(applied.newTotal, 90)
  await assert.rejects(apply(f.conn, paymentContext), changed)
  assert.equal(f.events.filter(e => e === 'adjustments:S').length, 1)
  assert.equal(f.events.filter(e => e === 'writeAP').length, 1)
})
