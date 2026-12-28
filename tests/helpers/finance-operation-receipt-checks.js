// 真正的通用请求查询、权限加载与领域校验。只替换已经登录的用户、无关领域和数据库边界。
const { test } = require('node:test')
const assert = require('node:assert/strict')
const AppError = require('../../backend/src/utils/AppError')
const { PERMISSIONS: P } = require('../../backend/src/constants/permissions')
const actor = 61
const fingerprint = 'a1b2c3d4a1b2c3d4'
const cases = [
  ['hr.line', '1.83.18', P.HR_PAYROLL_MANAGE, P.HR_PAYROLL_VIEW, 'hr_payroll_line', 18, { id: 18, payrollId: 83, grossEntered: true, gross: 980 }],
  ['finance.account.adjust', 27, P.FINANCE_ACCOUNT_ADJUST, P.FINANCE_ACCOUNT_VIEW, 'finance_account', 27, { id: 27, balance: 500, diff: 8 }],
  ['finance.expense.create', fingerprint, P.FINANCE_EXPENSE_CREATE, P.FINANCE_EXPENSE_VIEW, 'expense_claim', 85, { id: 85, claimNo: 'EX', totalAmount: 86 }],
  ['expense.pay', 85, P.FINANCE_EXPENSE_PAY, P.FINANCE_EXPENSE_VIEW, 'expense_claim', 85, { id: 85, amount: 86, status: 4 }],
  ['payment.receipt.create', fingerprint, P.PAYMENT_EXECUTE, P.PAYMENT_VIEW, 'payment_receipt', 82, { id: 82, receiptNo: 'RC', amount: 20, balance: 20, settledAmount: 0, applied: [] }],
  ['payment.receipt.settle', 82, P.PAYMENT_EXECUTE, P.PAYMENT_VIEW, 'payment_receipt', 82, { id: 82, receiptNo: 'RC', balance: 4, settledAmount: 16, applied: [{ recordId: 43, amount: 16 }] }],
  ['payment.receipt.refund', 82, P.PAYMENT_EXECUTE, P.PAYMENT_VIEW, 'payment_receipt', 82, { receiptId: 82, receiptNo: 'RC', refundAmount: 8, balance: 12 }],
  ['payment.record.create', fingerprint, P.PAYMENT_CREATE, P.PAYMENT_VIEW, null, null, { id: 43, settlementType: 1 }],
  ['payment.record.pay', 43, P.PAYMENT_EXECUTE, P.PAYMENT_VIEW, 'payment_record', 43, { newPaid: 16, newBalance: 4, status: 2, entryId: 34 }],
  ['payment.record.convertExcess', 43, P.PAYMENT_EXECUTE, P.PAYMENT_VIEW, 'payment_record', 43, { recordId: 43, receiptId: 82, receiptNo: 'RC', amount: 8, remainingExcess: 0 }],
  ['payment.record.adjust', 43, P.PAYMENT_CONFIRM, P.PAYMENT_VIEW, 'payment_adjustment', 73, { id: 73, recordId: 43, adjustNo: 'PA', amount: 5, newBalance: 7, status: 2 }],
]
const denied = { statusCode: 403, code: 'PERMISSION_DENIED' }
const mismatch = { statusCode: 409, code: 'FINANCE_OPERATION_RECEIPT_INVALID' }
const noop = async () => {}

function fixture(load, base) {
  const [, tail, write, view, resourceType, resourceId, data] = cases.find(row => row[0] === base)
  const row = { action: base + '.' + tail, request_key: 'synthetic', user_id: actor, status: 1,
    resource_type: resourceType, resource_id: resourceId, response_json: JSON.stringify(data) }
  const state = { rows: [row], row, write, view, applicant: actor, missing: false, permissions: [write], reads: 0 }
  const pool = {
    async query(sql, values = []) {
      const q = sql.replace(/\s+/g, ' ').trim()
      assert.match(q, /^SELECT /i)
      assert.doesNotMatch(q, /FOR UPDATE|FOR SHARE/i)
      const args = Array.from(values)
      if (q.startsWith('SELECT permission FROM sys_role_permissions')) return [state.permissions.map(permission => ({ permission }))]
      if (q.startsWith('SELECT * FROM operation_requests WHERE request_key')) {
        return [state.rows.filter(r => r.request_key === args[0] && r.action === args[1] && r.user_id === args[2])]
      }
      if (q.startsWith('SELECT action, resource_id FROM operation_requests')) {
        const [key, userId, action] = args
        return [state.rows.filter(r => r.request_key === key && r.user_id === userId &&
          (r.action === action || r.action.startsWith(action + '.') || r.action.startsWith(action + ':'))).slice(0, 2)]
      }
      state.reads++
      const found = (condition, result) => [condition && !state.missing ? [result] : []]
      const match = (...expected) => JSON.stringify(args) === JSON.stringify(expected)
      if (/FROM hr_payroll_lines/.test(q)) {
        assert.match(q, /JOIN hr_payrolls .*JOIN hr_employees /)
        assert.match(q, /p\.company_id\s*=\s*\?/)
        assert.match(q, /e\.company_id\s*=\s*\?/)
        return found(match(18, 83, 1, 1), { id: 18 })
      }
      if (/FROM finance_accounts/.test(q)) {
        assert.match(q, /deleted_at IS NULL/)
        return found(match(27), { id: 27 })
      }
      if (/FROM expense_claims/.test(q)) {
        assert.match(q, /deleted_at IS NULL/)
        return found(match(85), { id: 85, claim_no: 'EX', applicant_id: state.applicant })
      }
      if (/FROM payment_receipts/.test(q)) {
        assert.match(q, /deleted_at IS NULL/)
        return found(match(82) || match(84), { id: args[0], receipt_no: 'RC', operator_id: actor })
      }
      if (/FROM payment_adjustments/.test(q)) {
        assert.match(q, /payment_record_id/)
        return found(match(73, 43, actor), { id: 73, adjust_no: 'PA' })
      }
      if (/FROM payment_entries/.test(q)) {
        assert.match(q, /e\.receipt_id IS NULL/)
        assert.match(q, /e\.amount\s*>\s*0/)
        return found(match(34, 43, actor), { id: 34 })
      }
      if (/FROM payment_records/.test(q)) {
        if (/PAYMENT_RECORD_CREATED/.test(q)) return found(match(43, actor), { id: 43 })
        if (/PAYMENT_RECORDED/.test(q)) return found(match(82, 43, actor, '82'), { id: 43, receipt_no: 'RC', original_no: 'RC' })
        return found(match(43), { id: 43 })
      }
      assert.fail('未声明的回执查询 ' + q)
    },
  }
  const db = { pool }
  const loadRole = load('middleware/loadRolePermissions.js', {
    '../config/db': db, '../utils/AppError': AppError, '../constants/warehouseDuties': require('../../backend/src/constants/warehouseDuties'),
  })
  const auth = load('middleware/auth.js', {
    './opLogger': {}, jsonwebtoken: {}, '../utils/AppError': AppError, './loadRolePermissions': loadRole, '../config/env': {},
    '../modules/auth/currentAuthUser': {}, '../modules/auth/sessionFamilies': {}, '../utils/requestContext': {},
    '../modules/auth/auth-audit.service': { recordAuthAudit: noop, AUTH_AUDIT_EVENT: {} },
  })
  const common = { '../../utils/AppError': AppError, '../../config/db': db, '../../middleware/auth': auth,
    '../../constants/permissions': { PERMISSIONS: P }, '../../middleware/companyScope': require('../../backend/src/middleware/companyScope') }
  const guard = 'modules/finance/finance-operation-receipt.js'
  const controller = load('modules/system/system.controller.js', {
    ...common,
    '../../utils/logger': {}, '../../utils/response': require('../../backend/src/utils/response'),
    '../../utils/operationRequest': load('utils/operationRequest.js', {
      '../config/db': db, './AppError': AppError, './runtimeLifecycle': {},
    }),
    get '../finance/finance-operation-receipt'() { return load(guard, common) },
    '../packages/packages.receipt-guard': {}, './system.split-device': { ensureSplitReceiptDevice: noop },
    '../inbound-tasks/inbound-tasks.create-receipt': { ensureInboundCreateReceiptView: noop, assertInboundCreateReceipt: noop },
    '../inbound-tasks/inbound-tasks.edit-receipt': { ensureInboundEditReceiptView: noop, assertInboundEditReceipt: noop },
    '../print-jobs/print-jobs.reprint-intent': { ensureReprintReceiptPermission: noop, assertReprintReceiptScope: noop },
    '../inventory/inventory.split-receipt': { assertSplitReceipt: noop },
    '../sale/sale.commercial-receipts': { assertReceiptScope: noop },
  })
  state.query = async (action = row.action, { userId = actor, company = 1, roleId = 9, requestFingerprint } = {}) => {
    const req = { user: { userId, roleId, warehouseIds: [] }, params: { key: 'synthetic' },
      headers: { 'x-company-id': String(company) }, query: { action, requestFingerprint } }
    let body
    await controller.requestStatus(req, { status(code) { assert.equal(code, 200); return this }, json(result) { body = result.data } }, e => { throw e })
    assert.ok(body)
    return JSON.parse(JSON.stringify(body))
  }
  return state
}

module.exports = function financeOperationReceiptChecks(load) {
  test('报销付款原键协议仅在支持的动作上声明，未命中也核对当前权限', async () => {
    const f = fixture(load, 'expense.pay')
    assert.equal((await f.query()).expenseRequestVersion, 1)
    assert.equal((await f.query('expense')).expenseRequestVersion, 1)
    for (const action of ['expense.pay', 'expense.pay.85', 'expense.pay:85']) {
      const none = await f.query(action, { userId: actor + 1 })
      assert.equal(none.status, 'not_found')
      assert.equal(none.expenseRequestVersion, 1)
    }
    for (const action of ['expense', 'expense.payment', 'expense.pay.0', 'expense.pay.85.more']) {
      const none = await f.query(action, { userId: actor + 1 })
      assert.equal(none.expenseRequestVersion, undefined)
    }
    assert.equal((await fixture(load, 'finance.expense.create').query()).expenseRequestVersion, undefined)
    f.permissions = []
    await assert.rejects(f.query('expense.pay.85', { userId: actor + 1 }), denied)
  })

  for (const [base, , write, view, , , data] of cases) {
    test('财务回执的原操作权、只读、撤权、恢复与原资源 ' + base, async () => {
      const f = fixture(load, base)
      assert.ok(write && view)
      assert.deepEqual((await f.query()).data, data)
      assert.deepEqual((await f.query(base)).data, data)
      assert.equal((await f.query(base, { userId: actor + 1 })).status, 'not_found')
      f.permissions = []
      const before = f.reads
      for (const action of [f.row.action, base, base.split('.')[0]]) await assert.rejects(f.query(action), denied)
      assert.equal(f.reads, before)
      f.permissions = [view]
      assert.deepEqual((await f.query(base)).data, data)
      if (base !== 'hr.line') assert.deepEqual((await f.query(base, { company: 7 })).data, data)
      f.permissions = [write]
      assert.deepEqual((await f.query()).data, data)
      f.missing = true
      await assert.rejects(f.query(), e => [404, 409].includes(e.statusCode))
      f.missing = false
      f.row.resource_type = 'wrong'
      await assert.rejects(f.query(), mismatch)
    })
  }

  test('报销付款原操作员可查他人的原付款，仅持查看时限本人，查看全部须与查看同时存在', async () => {
    const f = fixture(load, 'expense.pay')
    f.applicant = actor + 2
    assert.equal((await f.query()).data.amount, 86)
    f.permissions = [P.FINANCE_EXPENSE_VIEW]
    await assert.rejects(f.query('expense.pay'), { statusCode: 403, code: 'EXPENSE_VIEW_DENIED' })
    f.permissions = [P.FINANCE_EXPENSE_VIEW_ALL]
    await assert.rejects(f.query(), denied)
    f.permissions.push(P.FINANCE_EXPENSE_VIEW)
    assert.equal((await f.query()).data.amount, 86)
    const creation = fixture(load, 'finance.expense.create')
    creation.applicant = actor + 2
    await assert.rejects(creation.query(undefined, { roleId: 1 }), mismatch)
  })

  test('工资按原账套、原单和员工所属账套核对，管理员也不能跨账套错认', async () => {
    const f = fixture(load, 'hr.line')
    for (const roleId of [9, 1]) {
      await assert.rejects(f.query('hr.line', { company: 2, roleId }), { statusCode: 404 })
      assert.equal((await f.query(undefined, { company: 1, roleId })).data.gross, 980)
    }
    f.row.action = 'hr.line.1.84.18'
    await assert.rejects(f.query(), mismatch)
    f.row.action = 'hr.line.1.83.18'
    f.row.resource_id = 19
    await assert.rejects(f.query(), mismatch)
  })

  test('账款调整按源账款绑定，不能让同号的调整单充当另一张原账款', async () => {
    const f = fixture(load, 'payment.record.adjust')
    assert.equal((await f.query()).data.recordId, 43)
    assert.equal((await f.query('payment.record.adjust:43')).resourceId, 73)
    await assert.rejects(f.query('payment.record.adjust.73'), mismatch)
    await assert.rejects(f.query('payment.record.adjust:73'), mismatch)
    assert.equal((await f.query('payment.record.adjust.75')).status, 'not_found')
    f.row.action = 'payment.record.adjust.73'
    await assert.rejects(f.query(), mismatch)
    f.row.action = 'payment.record.adjust.43'
    f.row.response_json = JSON.stringify({ id: 73, recordId: 43, adjustNo: 'PA2' })
    await assert.rejects(f.query(), mismatch)
    f.permissions = [P.PAYMENT_EXECUTE]
    await assert.rejects(f.query(), denied)
  })

  test('旧固定动作和无资源元数据的手工创建回执保留，分录、单号和历史动作错配拒绝', async () => {
    const pay = fixture(load, 'payment.record.pay')
    pay.row.action = 'payment.record.pay'
    pay.row.response_json = JSON.stringify({ newPaid: 5, newBalance: 4, status: 2 })
    assert.equal((await pay.query('payment.record.pay.43')).data.newPaid, 5)
    pay.row.response_json = JSON.stringify({ entryId: 99, newPaid: 5, newBalance: 4, status: 2 })
    await assert.rejects(pay.query(), mismatch)
    pay.row.response_json = JSON.stringify({ id: 43, settlementType: 1 })
    await assert.rejects(pay.query(), mismatch)
    const create = fixture(load, 'payment.record.create')
    create.row.action = 'payment.record.create'
    create.row.response_json = '{"id":43}'
    assert.equal((await create.query()).data.id, 43)
    create.row.action = 'payment.record.create.not-a-fingerprint'
    await assert.rejects(create.query(), mismatch)
    const receipt = fixture(load, 'payment.receipt.create')
    receipt.row.response_json = '{"id":82,"receiptNo":"WRONG"}'
    await assert.rejects(receipt.query(), mismatch)
    const convert = fixture(load, 'payment.record.convertExcess')
    convert.row.response_json = '{"recordId":43,"receiptNo":"RC","receiptId":84}'
    await assert.rejects(convert.query(), mismatch)
  })

  test('同键多笔核销基础查询待核实，精确查询分别恢复，原动作错配不认领', async () => {
    const f = fixture(load, 'payment.receipt.settle')
    f.rows.push({ ...f.row, action: 'payment.receipt.settle.84', resource_id: 84, response_json: '{"id":84,"receiptNo":"RC","applied":[]}' })
    assert.equal((await f.query('payment.receipt.settle')).status, 'not_found')
    assert.equal((await f.query('payment.receipt.settle.82')).data.id, 82)
    assert.equal((await f.query('payment.receipt.settle.84')).data.id, 84)
    assert.equal((await f.query('payment.receipt.refund.82')).status, 'not_found')
    f.rows.pop()
    f.row.action = 'payment.receipt.settle.84'
    await assert.rejects(f.query('payment.receipt.settle.82'), mismatch)
  })

  test('未完成和失败状态仍需权限，未知业务和原有资金权限独立处理', async () => {
    const f = fixture(load, 'finance.account.adjust')
    for (const [value, status] of [[0, 'pending'], [2, 'failed']]) {
      f.row.status = value
      f.permissions = [f.write]
      assert.equal((await f.query()).status, status)
      f.permissions = []
      await assert.rejects(f.query(), denied)
    }
    f.row.status = 1
    f.row.action = 'payment.other'
    assert.equal((await f.query()).status, 'success')
    for (const action of ['finance.account.create', 'finance.transfer.create', 'finance.other.create']) {
      f.row.action = action
      f.permissions = [P.FINANCE_ACCOUNT_VIEW]
      await assert.rejects(f.query(), denied)
      f.permissions = [action === 'finance.account.create' ? P.FINANCE_ACCOUNT_CREATE : P.FINANCE_ACCOUNT_ADJUST]
      assert.equal((await f.query()).fundRequestVersion, 1)
      await assert.rejects(f.query(action, { requestFingerprint: 'a'.repeat(64) }), { statusCode: 409, code: 'FINANCE_REQUEST_MISMATCH' })
    }
  })
}
