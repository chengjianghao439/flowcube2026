// Real service functions with a bounded SQL double; native HTTP/MySQL evidence is separate.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm')
const AppError = require('../backend/src/utils/AppError')
const money = require('../backend/src/utils/decimalMoney')
const cash = require('../backend/src/utils/cashMoney')
const settlement = require('../backend/src/constants/settlementType')
const root = path.resolve(__dirname, '../backend/src')
function load(file, deps, transform = source => source) {
  const filename = path.join(root, file), module = { exports: {} }
  vm.runInNewContext(transform(fs.readFileSync(filename, 'utf8')), { module, Date, require: name => {
    assert.ok(Object.hasOwn(deps, name), `Unstubbed dependency ${name}`)
    return deps[name]
  } }, { filename })
  return module.exports
}
function fixture({ total = '0.3000', paid = '0.1000', replay = false, settlementType = 1, type = 2, lockedSettlementType = settlementType, partyDeleted = false, transform } = {}) {
  const writes = [], events = [], calls = [], items = []
  let acquired = 0
  const conn = {
    async beginTransaction() { events.push('begin') }, async commit() { events.push('commit') }, async rollback() { events.push('rollback') }, release() { events.push('release') },
    async query(sql, params = []) {
      calls.push({ sql, params })
      if (/^(INSERT|UPDATE|DELETE)/.test(sql)) {
        writes.push({ sql, params })
        if (sql.startsWith('DELETE FROM expense_claim_items')) items.length = 0
        if (sql.startsWith('INSERT INTO expense_claim_items')) items.push(BigInt(Math.round(Number(params[3]) * 10000))) // SQL-double DECIMAL(14,4), not the service's guard.
        return [{ insertId: 21, affectedRows: 1 }]
      }
      if (/FROM payment_records WHERE id\s*=/.test(sql)) return [[{ settlement_type: sql.includes('FOR UPDATE') ? lockedSettlementType : settlementType, id: 5, type, order_no: 'SYNTHETIC-AR5', total_amount: total, paid_amount: paid, balance: money.moneyText(money.moneyUnits(total) - money.moneyUnits(paid)), status: 1, confirm_status: 1 }]]
      if (/^SELECT id, name FROM (supply_suppliers|sale_customers) WHERE/.test(sql)) {
        assert.ok(sql.startsWith('SELECT id, name FROM ' + (type === 1 ? 'supply_suppliers' : 'sale_customers') + ' WHERE id=? AND deleted_at IS NULL'))
        assert.doesNotMatch(sql, /is_active/)
        assert.deepEqual([...params], [8])
        events.push('party')
        return [partyDeleted && sql.endsWith('FOR SHARE') ? [] : [{ id: 8, name: '合成现名', is_active: 0 }]]
      }
      if (sql.includes('statement_id FROM reconciliation_statement_items')) return [[]]
      if (sql.includes('SELECT id FROM finance_accounts')) return [[{ id: 8 }]]
      if (sql.includes('FROM acct_accounts')) return [[{ code: params[0] || '6051', name: '其他业务收入', is_leaf: 1, is_active: 1 }]]
      if (sql.includes('FROM expense_categories')) return [[{ id: 3, name: 'SYNTHETIC-CATEGORY' }]]
      if (sql.includes('SUM(amount)')) return [[{ total: money.moneyText(items.reduce((a, b) => a + b, 0n)) }]]
      throw Error(`Unstubbed SQL: ${sql}`)
    },
  }
  const pool = { async getConnection() { acquired++; return conn }, query: conn.query.bind(conn) }
  const common = {
    '../../config/db': { pool }, '../../utils/AppError': AppError, '../../utils/decimalMoney': money, '../../utils/cashMoney': cash,
    '../../utils/pagination': {}, '../../utils/requestContext': { getRequestId: () => null },
    '../../utils/operationRequest': {
      async beginCreationOperationRequest() { return { enabled: false, replay, responseData: { id: 7, original: true } } },
      async beginResourceOperationRequest() { return { enabled: false, replay, responseData: { original: true } } },
      async completeOperationRequest(_conn, _state, data) { events.push({ receipt: data }) },
    },
    '../accounting/finance-period.guard': { async assertFinancePeriodOpen() { events.push('period'); return {} }, async tryRecordBackfillApplication() { events.push('backfill') } },
  }
  const payments = load('modules/payments/payments.service.js', {
    './payment-query': require('../backend/src/modules/payments/payment-query'),
    './payment-balances': require('../backend/src/modules/payments/payment-balances'),
    './party-identity': require('../backend/src/modules/payments/party-identity'),
    './payment-intent': require('../backend/src/modules/payments/payment-intent'),
    ...common, '../../constants/settlementType': settlement,
    './payment-events.service': { PAYMENT_EVENT: { CREATED: 'created', PAYMENT_RECORDED: 'paid' }, async record(_conn, event) { events.push({ paymentEvent: event }) } },
    './reconciliation-statements.service': { async refreshSettlement() { events.push('statement') } },
    '../finance/finance-accounts.service': { DIRECTION: { IN: 1, OUT: 2 }, BIZ_TYPE: { RECEIPT: 1, PAYMENT: 2 }, async recordTransaction(_conn, data) { events.push({ account: data }) } },
  }, transform)
  const claims = load('modules/finance/expense-claims.service.js', {
    ...common, '../../utils/backendTime': {}, '../../utils/codeGenerator': { async generateDailyCode() { return 'SYNTHETIC-EX21' } },
    '../../constants/documentStatusRules': { assertStatusAction() { return { from: [1], to: 1 } } },
    '../../utils/statusTransition': { async lockStatusRow() { return { id: 21, status: 1, applicant_id: 7 } } },
    '../../utils/selfApprove': {}, './finance-accounts.service': {},
  }, transform)
  return { payments, claims, writes, events, calls, acquired: () => acquired }
}
const operator = { operatorId: 7, operatorName: 'SYNTHETIC', roleId: 2 }
const manual = amount => ({ type: 2, orderNo: 'SYNTHETIC-AR', partyName: 'SYNTHETIC', totalAmount: amount, dueDate: '2026-10-14', settlementType: 1, creditAccountCode: '6051' })
const pay = (f, amount, accountId = 8) => f.payments.recordPayment(5, { amount, paymentDate: '2026-10-14', accountId }, operator, 'original-key')
const claim = amounts => ({ title: 'SYNTHETIC', items: amounts.map(amount => ({ categoryId: 3, amount, happenedAt: '2026-10-14' })) })
const invalidPrecision = e => e.statusCode === 400 && e.code === 'CASH_PRECISION_INVALID'
// 模拟打开表单时存在、保存前已删除的主档。普通快照仍有旧值，当前读应拒绝新增。
for (const [type, table] of [[1, 'supply_suppliers'], [2, 'sale_customers']]) {
  test(table + ' 仅名称唯一匹配的新增预收预付必须锁定主档，保留停用及不明确归属', async () => {
    const { resolveReceiptParty } = require('../backend/src/modules/payments/party-identity')
    const party = { type, partyName: '合成旧名', allocations: [] }
    function conn(id, deletedAt) {
      return { query: async (sql, args) => {
        if (sql.includes('FROM party_identity_names')) {
          assert.deepEqual(args, [type, party.partyName])
          return [[{ party_id: id }]]
        }
        assert.ok(id, '无匹配或重名时不猜测主档')
        assert.deepEqual(args, [id])
        assert.ok(sql.includes('FROM ' + table + ' WHERE id=?'))
        assert.ok(sql.endsWith('FOR SHARE'))
        return [[{ id, deleted_at: deletedAt, is_active: 0 }]]
      } }
    }
    await assert.rejects(resolveReceiptParty(conn(8, '2026-01-20'), party),
      e => e.statusCode === 400 && /已删除/.test(e.message) && /核对/.test(e.message))
    assert.equal(await resolveReceiptParty(conn(8, null), party), 8)
    assert.equal(await resolveReceiptParty(conn(null, null), party), null)
  })

  test(table + ' 手工账款写入前锁定所选编号，删除先完成则不建账', async () => {
    const body = { ...manual(13.57), type, partyId: 8 }
    const gone = fixture({ type, partyDeleted: true })
    await assert.rejects(gone.payments.createManual(body, operator, null), { statusCode: 404 })
    assert.deepEqual(gone.events, ['begin', 'party', 'rollback', 'release'])
    assert.equal(gone.writes.length, 0)
    const current = fixture({ type })
    await current.payments.createManual(body, operator, null)
    assert.deepEqual(current.events.slice(0, 2), ['begin', 'party'])
    const insert = current.writes.find(x => x.sql.startsWith('INSERT INTO payment_records'))
    assert.equal(insert.params[0], type)
    assert.equal(insert.params[2], '合成现名')
    assert.equal(insert.params.at(-1), 8)
  })
  test(table + ' 明示编号的预收预付等删除提交后复核，不因停用而扩大限制', async () => {
    const { resolveReceiptParty } = require('../backend/src/modules/payments/party-identity')
    const party = { type, partyId: 8, partyName: '合成旧名', allocations: [] }
    const conn = gone => ({ async query(sql, params) {
      assert.deepEqual(params, [8])
      assert.ok(sql.startsWith('SELECT id FROM ' + table + ' WHERE id=? AND deleted_at IS NULL'))
      assert.doesNotMatch(sql, /is_active/)
      return [gone && sql.endsWith('FOR SHARE') ? [] : [{ id: 8, is_active: 0 }]]
    } })
    await assert.rejects(resolveReceiptParty(conn(true), party), e => e.statusCode === 400 && e.message === '往来单位不存在')
    assert.equal(await resolveReceiptParty(conn(false), party), 8)
  })
}

test('手工账款非分有效小数在任何SQL写入/回执前400', async () => {
  for (const value of [12.3456, 0.0001, 12.34567, 0.00004]) {
    const f = fixture(); await assert.rejects(f.payments.createManual(manual(value), operator, 'key'), invalidPrecision)
    assert.equal(f.writes.length, 0); assert.ok(!f.events.some(e => e.receipt))
  }
})
test('旧直付账户有无都拒非分金额；不写账款、entry、事件、资金或回执', async () => {
  for (const accountId of [null, 8]) {
    const f = fixture(); await assert.rejects(pay(f, 0.00004, accountId), invalidPrecision)
    assert.equal(f.writes.length, 0); assert.ok(!f.events.some(e => e.paymentEvent || e.account || e.receipt))
  }
})
test('直付0.1+0.2精确清零，SQL四位文本/API数值/事件与回执一致', async () => {
  const f = fixture(), result = await pay(f, 0.2)
  assert.equal(result.newPaid, 0.3); assert.equal(result.newBalance, 0); assert.equal(result.status, 3)
  const update = f.writes.find(x => x.sql.startsWith('UPDATE payment_records'))
  assert.deepEqual(Array.from(update.params.slice(0, 3)), ['0.3000', '0.0000', 3])
  assert.equal(f.writes.find(x => x.sql.startsWith('INSERT INTO payment_entries')).params[1], '0.2000')
  const event = f.events.find(x => x.paymentEvent).paymentEvent.payload
  assert.equal(event.newPaid, result.newPaid); assert.equal(event.newBalance, result.newBalance)
})
test('旧四位末额拒绝为新现金，合法分也不能静默清旧fractional账', async () => {
  const f = fixture({ total: '12.3456', paid: '12.3455' })
  await assert.rejects(pay(f, 0.0001, 8), invalidPrecision)
  assert.equal(f.writes.length, 0)
  await assert.rejects(pay(f, 0.01, 8), e => e.statusCode === 409 && e.code === 'CASH_LEGACY_PRECISION_REVIEW_REQUIRED')
  assert.equal(f.writes.length, 0)
})
test('合法分末额.01结清12.34必须指定资金账户，无账户按 PAYMENT_ACCOUNT_REQUIRED 拒绝', async () => {
  const fNoAcct = fixture({ total: '12.3400', paid: '12.3300' })
  await assert.rejects(pay(fNoAcct, 0.01, null), e => e.statusCode === 400 && e.code === 'PAYMENT_ACCOUNT_REQUIRED')
  assert.equal(fNoAcct.writes.length, 0)
  const f = fixture({ total: '12.3400', paid: '12.3300' }), result = await pay(f, 0.01, 8)
  assert.equal(result.newPaid, 12.34); assert.equal(result.newBalance, 0)
  assert.equal(f.writes.find(x => x.sql.startsWith('INSERT INTO payment_entries')).params[1], '0.0100')
  assert.equal(f.events.filter(x => x.account).length, 1)
})
test('合法手工金额12.34/.01保留兼容四位存储文本而实际值为分', async () => {
  for (const amount of [12.34, 0.01]) {
    const f = fixture(); await f.payments.createManual(manual(amount), operator, null)
    const insert = f.writes.find(x => x.sql.startsWith('INSERT INTO payment_records'))
    assert.equal(insert.params[3], money.moneyText(money.moneyUnits(amount))); assert.equal(insert.params[4], insert.params[3])
  }
})
test('报销新建所有明细先验，第二行五位也没有单头/明细写入', async () => {
  const f = fixture(); await assert.rejects(f.claims.create(claim([1, 0.00004]), operator), invalidPrecision)
  assert.equal(f.writes.length, 0)
})
test('报销草稿编辑金额拒绝先于title更新/旧明细删除', async () => {
  const f = fixture(); await assert.rejects(f.claims.update(21, claim([12.34567]), operator), invalidPrecision)
  assert.equal(f.writes.length, 0)
})
test('报销合法分明细与精确SUM文本同事务保存，API保留数字', async () => {
  const f = fixture(), result = await f.claims.create(claim([12.34, 0.01]), operator)
  assert.equal(result.totalAmount, 12.35)
  assert.deepEqual(f.writes.filter(x => x.sql.startsWith('INSERT INTO expense_claim_items')).map(x => x.params[3]), ['12.3400', '0.0100'])
  assert.equal(f.writes.find(x => x.sql.startsWith('UPDATE expense_claims SET total_amount')).params[0], '12.3500')
})
test('反向验证删实际现金分闸门会丢失第三四位输入拒绝', async () => {
  const f = fixture({ transform: source => source.replace("cashCents(totalAmount, { label: '账款总额' })", '') })
  await assert.rejects(async () => assert.rejects(f.payments.createManual(manual(12.3456), operator, 'key'), invalidPrecision), e => e.code === 'ERR_ASSERTION' && /Missing expected rejection/.test(e.message))
  assert.ok(f.writes.length > 0)
})
test('反向验证恢复浮点累计会拒绝合法0.1+.2，证明固定点计算必要', async () => {
  const f = fixture({ transform: source => source.replace('const newPaidUnits = moneyUnits(record.paid_amount) + amountUnits', 'const newPaidUnits = moneyUnits(Number(record.paid_amount) + amount)') })
  await assert.rejects(pay(f, 0.2), e => e.statusCode === 400 && e.code === 'MONEY_PRECISION_INVALID')
  assert.equal(f.writes.length, 0)
})
test('反向删报销输入分闸门会先写错误明细才被合计后卫409拦住', async () => {
  const f = fixture({ transform: source => source.replace("cashCents(it.amount, { label: '报销明细金额' })", '') })
  await assert.rejects(f.claims.create(claim([12.3456]), operator), e => e.statusCode === 409 && e.code === 'CASH_LEGACY_PRECISION_REVIEW_REQUIRED')
  assert.ok(f.writes.length > 0)
})

const monthlyDirectError = e => e.statusCode === 409 && e.code === 'MONTHLY_PAYMENT_REQUIRES_STATEMENT' && e.message === '月结账款请通过对账单核销付款'
test('月结快照拒绝200/300逐笔付款，不能写账款、entry、事件、资金或回执', async () => {
  for (const type of [1, 2]) for (const settlementType of [2, '2']) for (const amount of [200, 300]) {
    const f = fixture({ total: '1000.0000', paid: '0.0000', settlementType, type })
    await assert.rejects(pay(f, amount, 8), monthlyDirectError)
    assert.equal(f.writes.length, 0)
    assert.equal(f.events.length, 0, '月结在事务/幂等回执/资金写入前拒绝')
  }
})
test('月结旧成功键也不能绕过直付限制；不改写历史回执', async () => {
  const f = fixture({ settlementType: 2, replay: true })
  await assert.rejects(pay(f, 0.2, 8), monthlyDirectError)
  assert.equal(f.writes.length, 0); assert.equal(f.events.length, 0)
})
test('月结跨期补录申请与批准执行也拒绝直付', async () => {
  for (const mode of ['apply', 'execute']) {
    const f = fixture({ settlementType: 2 })
    await assert.rejects(f.payments.recordPayment(5, { amount: 0.2, paymentDate: '2026-10-14', accountId: 8 }, operator, 'key', { backfill: { mode } }), monthlyDirectError)
    assert.equal(f.writes.length, 0); assert.equal(f.events.length, 0)
  }
})
test('锁内复核结算快照，预检后变月结仍然拒绝且回滚', async () => {
  const f = fixture({ settlementType: 1, lockedSettlementType: 2 })
  await assert.rejects(pay(f, 0.2, 8), monthlyDirectError)
  assert.equal(f.writes.length, 0); assert.ok(f.events.includes('rollback'))
  assert.ok(!f.events.some(e => e.paymentEvent || e.account || e.receipt))
})

test('现结应付仍可逐笔付款，账户/账款/entry与事件正常写入', async () => {
  const f = fixture({ type: 1 }), result = await pay(f, 0.2, 8)
  assert.equal(result.newBalance, 0); assert.equal(result.status, 3)
  assert.equal(f.writes.filter(x => x.sql.startsWith('INSERT INTO payment_entries')).length, 1)
  assert.equal(f.events.filter(x => x.account).length, 1)
  assert.equal(f.events.filter(x => x.paymentEvent).length, 1)
})

// Same source rows as the payment list and settlement-detail endpoint. The transaction double
// records attempted writes too, so a rollback cannot disguise a partial approval loop.
function confirmationFixture() {
  const rows = [1, 2].map(id => ({ id, type: 1, order_id: id + 10, order_no: 'PO' + id,
    party_name: '合成单位', total_amount: '30.0000', paid_amount: '0.0000', balance: '30.0000', status: 1, confirm_status: 0 }))
  const lines = rows.map(r => ({ purchase_order_id: r.order_id, task_id: r.id + 40, task_no: 'IN' + r.id, item_id: r.id + 20,
    purchase_item_id: r.id + 30, product_name: '合成零件', putaway_qty: '3.00', unit_price: '10.0000', amount: '30.0000' }))
  const returns = [], calls = [], writes = [], events = []
  const conn = {
    beginTransaction: async () => calls.push('begin'), commit: async () => calls.push('commit'),
    rollback: async () => calls.push('rollback'), release: () => calls.push('release'),
    query: async (raw, args = []) => {
      const sql = raw.replace(/\s+/g, ' ').trim()
      calls.push(sql)
      if (/^(SET TRANSACTION|START TRANSACTION)/.test(sql)) return [{}]
      if (sql.includes('FROM payment_records WHERE id=?')) return [[rows.find(row => row.id === args[0])]]
      if (sql.includes('FROM payment_records WHERE id IN')) {
        assert.match(sql, /ORDER BY id FOR UPDATE$/)
        assert.deepEqual(Array.from(args[0]), [1, 2])
        return [rows]
      }
      if (sql.startsWith('SELECT items.*, totals.*')) {
        assert.deepEqual(Array.from(args), [1, 1, 20, 0])
        assert.equal(sql.split('FROM payment_records pr WHERE pr.type=?').length, 3)
        return [rows.map(row => ({ ...row, row_count: 2, sum_total: 60, sum_paid: 0, sum_balance: 60 }))]
      }
      if (sql.includes('FROM inbound_tasks it') || sql.includes('FROM purchase_returns')) {
        assert.doesNotMatch(sql, /FOR UPDATE|FOR SHARE/)
        const ids = [args[0]].flat()
        return [(sql.includes('FROM inbound_tasks it') ? lines : returns).filter(r => ids.includes(r.purchase_order_id))]
      }
      if (sql.startsWith('UPDATE payment_records')) { writes.push(args); return [{ affectedRows: 1 }] }
      throw Error('Unexpected confirmation SQL: ' + sql)
    },
  }
  const svc = load('modules/payments/payments.service.js', {
    './payment-query': require('../backend/src/modules/payments/payment-query'),
    './payment-balances': require('../backend/src/modules/payments/payment-balances'),
    './party-identity': require('../backend/src/modules/payments/party-identity'),
    './payment-intent': require('../backend/src/modules/payments/payment-intent'),
    'node:crypto': require('node:crypto'), '../../config/db': { pool: { getConnection: async () => conn, query: conn.query } },
    '../../utils/AppError': AppError, '../../utils/decimalMoney': money, '../../utils/cashMoney': cash,
    '../../utils/pagination': require('../backend/src/utils/pagination'), '../../constants/settlementType': settlement,
    '../../utils/exportRows': require('../backend/src/utils/exportRows'), '../../utils/requestContext': { getRequestId: () => null },
    '../../utils/operationRequest': {}, './reconciliation-statements.service': {}, '../finance/finance-accounts.service': {},
    './payment-events.service': { PAYMENT_EVENT: { CREATED: 'created' }, record: async (_conn, event) => events.push(event) },
  })
  return { svc, rows, lines, returns, calls, writes, events }
}
const previewChanged = { statusCode: 409, code: 'PAYMENT_CONFIRMATION_CHANGED' }
for (const batch of [false, true]) {
  for (const change of ['amount', 'putaway', 'return', 'amountOnly', 'versionOnly']) {
    test(`${batch ? '批量' : '单笔'}确认核对上架、退货和金额，${change} 变化不落任何一行`, async () => {
      const f = confirmationFixture()
      const old = []
      for (const id of [1, 2]) {
        const detail = await f.svc.settlementDetail(id)
        old.push({ id, ...detail.record.confirmationPreview })
      }
      const { id, ...last } = old[1]
      if (change === 'amount') f.rows[1].total_amount = '70.0000'
      if (change === 'putaway') f.lines[1].task_no = 'IN-replaced'
      if (change === 'return') f.returns.push({ purchase_order_id: 12, id: 9, return_no: 'RT9', total_amount: '0.0000' })
      if (change === 'amountOnly') last.totalAmount = '30.0001'
      if (change === 'versionOnly') last.version = '0'.repeat(64)
      f.calls.length = 0
      const run = batch ? f.svc.batchConfirmRecords([2, 1], operator, [old[0], { id, ...last }]) : f.svc.confirmRecord(id, operator, last)
      await assert.rejects(run, previewChanged)
      assert.deepEqual(f.writes, [])
      assert.deepEqual(f.events, [])
      assert.deepEqual(f.calls.slice(-2), ['rollback', 'release'])
      assert.match(f.calls[1], /payment_records .* FOR UPDATE$/)
      assert.equal(f.calls.filter(sql => sql.includes('FROM inbound_tasks it')).length, 1)
      assert.equal(f.calls.filter(sql => sql.includes('FROM purchase_returns')).length, 1)
    })
  }
}
test('待确认列表按页读取原单，一致快照与单笔明细相同，旧查询不额外读取', async () => {
  const f = confirmationFixture()
  const plain = await f.svc.findAll({ type: 1 })
  assert.equal(plain.list[0].confirmationPreview, undefined)
  assert.equal(f.calls.length, 1)
  assert.deepEqual({ ...plain.summary }, { totalAmount: 60, paidAmount: 0, balance: 60 })
  assert.equal(plain.pagination.total, 2)
  assert.equal(plain.list.length, 2)
  assert.match(f.calls[0], /COUNT\(\*\).*SUM\(pr.total_amount\).*SUM\(pr.paid_amount\).*SUM\(pr.balance\)/)
  assert.match(f.calls[0], /ORDER BY pr.created_at DESC, pr.id DESC LIMIT \? OFFSET \?/)
  f.calls.length = 0
  const { list } = await f.svc.findAll({ type: 1, includeConfirmation: '1' })
  assert.match(f.calls[1], /CONSISTENT SNAPSHOT/)
  assert.deepEqual(f.calls.slice(-2), ['commit', 'release'])
  assert.equal(f.calls.filter(s => s.includes('FROM inbound_tasks it')).length, 1)
  assert.equal(f.calls.filter(s => s.includes('FROM purchase_returns')).length, 1)
  for (const item of list) {
    const info = await f.svc.settlementDetail(item.id)
    assert.equal(info.lines.length, 1)
    assert.deepEqual(item.confirmationPreview, info.record.confirmationPreview)
    assert.match(item.confirmationPreview.version, /^[0-9a-f]{64}$/)
  }
  const previews = list.map(({ id, confirmationPreview }) => ({ id, ...confirmationPreview }))
  assert.equal((await f.svc.batchConfirmRecords([2, 1, 1], operator, previews)).confirmed, 2)
  assert.equal(f.events.length, 2)
  assert.equal(f.writes.length, 2)
})
test('批量预览不能遗漏、重复或夹带其他 ID，既有 ID 客户端仍按原规则', async () => {
  const f = confirmationFixture()
  const a = { id: 1, ...(await f.svc.settlementDetail(1)).record.confirmationPreview }
  for (const confirmations of [[], [a], [a, a], [a, { ...a, id: 3 }], null]) {
    await assert.rejects(f.svc.batchConfirmRecords([1, 2], operator, confirmations), { statusCode: 400 })
  }
  assert.equal(f.writes.length, 0)
  f.rows[0].confirm_status = 1
  f.calls.length = 0
  const result = await f.svc.batchConfirmRecords([1, 2], operator)
  assert.deepEqual({ ...result }, { requested: 2, confirmed: 1 })
  assert.equal((await f.svc.confirmRecord(2, operator)).confirmStatus, 1)
  assert.equal(f.calls.filter(sql => sql.includes('FROM inbound_tasks it')).length, 0)
})
test('历史四位金额原样比对，不能舍入到分后确认', async () => {
  const f = confirmationFixture()
  f.rows[0].total_amount = '30.0031'
  const preview = (await f.svc.settlementDetail(1)).record.confirmationPreview
  assert.equal(preview.totalAmount, '30.0031')
  f.rows[0].total_amount = '30.0032'
  await assert.rejects(f.svc.confirmRecord(1, operator, preview), previewChanged)
  assert.equal(f.writes.length, 0)
  const latest = (await f.svc.settlementDetail(1)).record.confirmationPreview
  assert.equal((await f.svc.confirmRecord(1, operator, latest)).confirmStatus, 1)
  assert.equal(f.events[0].payload.totalAmount, 30.0032)
})

test('原账款用同一精度核对净余额，溢付只能有零余额，含分以下原值仍需待核', () => {
  const { assertRecordBalance } = require('../backend/src/modules/payments/payment-balances')
  const check = (total_amount, paid_amount, balance) => assertRecordBalance({ total_amount, paid_amount, balance })
  for (const args of [['1.00', '0.90', '0.09'], ['1.00', '0.90', '0.11'], ['1', '1.01', '0.01'],
    ['1', '-0.01', '1.01'], ['-0.01', '0', '0'], ['1', '1.01', '-0.01']]) {
    assert.throws(() => check(...args), { statusCode: 409, code: 'PAYMENT_BALANCE_REVIEW_REQUIRED' })
  }
  assert.throws(() => check('1.0001', '0.9001', '0.1'), { code: 'CASH_LEGACY_PRECISION_REVIEW_REQUIRED' })
  check('0.30', '0.10', '0.20')
  check('1', '1.01', '0')
  check('0', '0.01', '0.0000')
})

test('按原账款当前读生效调整，累计整数分，冲销不重复扣减', async () => {
  const { activeAdjustmentCents, netAfterAdjustments } = require('../backend/src/modules/payments/record-adjustments')
  const base = { status: 1, party_type: 1, party_id: 23, amount: '0.10' }
  const read = rows => activeAdjustmentCents({ async query(sql, params) {
    assert.match(sql, /FROM payment_adjustments WHERE payment_record_id=\? ORDER BY id FOR SHARE/)
    assert.deepEqual(params, [73])
    return [rows]
  } }, { id: 73, party_id: 23 }, 1)
  assert.equal(await read([]), 0n)
  const adjustments = await read([base, { ...base, amount: '0.20' }, { ...base, status: 2 }])
  assert.equal(adjustments, 30n)
  assert.equal(netAfterAdjustments(30n, adjustments), 0n)
  assert.equal(netAfterAdjustments(31n, adjustments), 1n)
  const mismatch = { statusCode: 409, code: 'PAYMENT_ADJUSTMENT_REVIEW_REQUIRED' }
  assert.throws(() => netAfterAdjustments(29n, adjustments), mismatch)
  for (const wrong of [{ amount: '0' }, { amount: '-0.01' }, { party_id: 7 }, { party_type: 2 }, { status: 0 }]) {
    await assert.rejects(read([base, { ...base, ...wrong }]), mismatch)
  }
  await assert.rejects(read([{ ...base, amount: '0.1101' }]), { code: 'CASH_LEGACY_PRECISION_REVIEW_REQUIRED' })
})

test('分批收发货即使原账款未填往来编号，也核对原单和生效折让', async () => {
  const { activeAdjustmentCents } = require('../backend/src/modules/payments/record-adjustments')
  const mismatch = { statusCode: 409, code: 'PAYMENT_ADJUSTMENT_REVIEW_REQUIRED' }
  for (const type of [1, 2]) {
    const read = (owner, adjustment, status = 1) => activeAdjustmentCents({
      query: async () => [[{ status, amount: '0.01', party_type: type, party_id: adjustment }]],
    }, { id: 82, party_id: owner }, type, 21)
    const twoParties = [21, 22].map(party_id => ({ status: 1, party_id, party_type: type, amount: '0.01' }))
    await assert.rejects(activeAdjustmentCents({ query: async () => [twoParties] }, { id: 82 }, type), mismatch)
    await assert.rejects(read(null, 22), mismatch)
    await assert.rejects(read(22, 22), mismatch)
    await assert.rejects(read(22, null), mismatch)
    assert.equal(await read(null, 22, 2), 0n)
    assert.equal(await read(21, null), 1n)
    assert.equal(await read(null, '21'), 1n)
    assert.equal(await read(null, null), 1n)
  }
})

test('往来筛选只接受单个安全十进制编号，有编号必有方向，仅省略方向时允许两侧合查', () => {
  const { parsePartyScope, positiveId } = require('../backend/src/modules/payments/payment-query')
  for (const value of [[], ['1'], ['1','1'], {}, 0, '0', ' ', '-1', '+1', '1e2', '1.0', '0x10', true, false, Infinity, 1.1, '9007199254740992']) {
    assert.throws(() => parsePartyScope(1, value), e => e.statusCode === 400)
    assert.throws(() => parsePartyScope(value), e => e.statusCode === 400)
    assert.throws(() => positiveId(value, '编号'), e => e.statusCode === 400)
  }
  assert.deepEqual(parsePartyScope('2','00071'), { type: 2, partyId: 71 })
  assert.deepEqual(parsePartyScope(1, 9007199254740991), { type: 1, partyId: 9007199254740991 })
  assert.deepEqual(parsePartyScope('',null), { type: null, partyId: null })
  assert.throws(() => parsePartyScope('', 71), e => e.statusCode === 400)
  assert.throws(() => parsePartyScope(3), e => e.statusCode === 400)
})
