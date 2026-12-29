const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const path = require('node:path')
const root = path.resolve(__dirname, '..')
const AppError = require('../backend/src/utils/AppError')
const contracts = require('../backend/src/modules/sale/sale.contracts')

function shipping(approved = null, frozenNet = null, onApproval = () => {}, used = 0) {
  const sandbox = { module: { exports: {} }, require: name => {
    if (name === '../../utils/creditAmounts') return require('../backend/src/utils/creditAmounts')
    if (name === '../../utils/AppError') return AppError
    if (name === '../../utils/creditExposure') return { getSaleCreditExposure: async () => ({ used, thisAmount: frozenNet }), hasCreditOverridePermission: async () => true }
    if (name === './sale.contracts') return contracts
    if (name === '../credit-overrides/credit-overrides.service') return { hasApprovedOverride: async (_id, info) => { onApproval(info); return approved } }
    return {}
  } }
  vm.runInNewContext(fs.readFileSync(path.join(root, 'backend/src/modules/sale/sale.credit.js'), 'utf8'), sandbox)
  return sandbox.module.exports.assertCreditWithinLimit
}
const db = { query: async sql => {
  if (sql.includes('sale_customers')) return [[{ id: 7, credit_limit: 100 }]]
  if (sql.includes('payment_records')) return [[{ paid_amount: 0 }]]
  if (sql.includes('sale_orders')) return [[{ id: 11, customer_id: 7, total_amount: 120, discount_amount: 0 }]]
  throw Error('Unexpected SQL: ' + sql)
} }
test('超额出库：管理员也不能凭身份直放', async () => {
  await assert.rejects(shipping()(db, 7, 120, { userId: 1, roleId: 1 }, 11), { code: 'CREDIT_LIMIT_EXCEEDED' })
})
test('超额出库：旧直放权也必须先取得审批', async () => {
  await assert.rejects(shipping()(db, 7, 120, { userId: 9, roleId: 4 }, 11), { code: 'CREDIT_LIMIT_EXCEEDED' })
})
test('批准后的仓库作业不再要求仓管有直放权限', async () => {
  await shipping(91)(db, 7, 120, { userId: 9, roleId: 2 }, 11)
})
test('旧申请缺少版本证明时不能静默视为有效批准', () => {
  assert.equal(contracts.isApprovedOverrideApplicable({ customer_id: 7, credit_limit: 100, this_amount: 120, over_amount: 20 }, { customerId: 7, creditLimit: 100, thisAmount: 120, overAmount: 20 }), false)
})

test('商业内容证明覆盖等额换商品/改仓/改量改价，但保留占库和部分发运进度', async () => {
  const policy = require('../backend/src/modules/credit-overrides/credit-overrides.policy')
  const order = { id: 11, customer_id: 7, warehouse_id: 2, total_amount: '120.0000', discount_amount: '0.00', commercial_revision: 0 }
  const item = { id: 19, product_id: 8, warehouse_id: 2, unit: '个', quantity: '2.00', unit_price: '60.0000' }
  const basis = (head = order, row = item) => policy.orderBasis({ query: async () => [[row]] }, head)
  const original = await basis()
  assert.equal(await basis({ ...order, status: 3, task_id: 91 }, { ...item, reserved_qty: 2, shipped_qty: 1 }), original)
  for (const head of [{ ...order, customer_id: 9 }, { ...order, warehouse_id: 3 }, { ...order, commercial_revision: 1 }]) assert.notEqual(await basis(head), original)
  for (const row of [{ ...item, product_id: 9 }, { ...item, warehouse_id: 3 }, { ...item, quantity: '1.00', unit_price: '120.0000' }]) assert.notEqual(await basis(order, row), original)
})

test('自行审批豁免不会授业务权限，必须有理由，管理员也不自动获得自批豁免', () => {
  const policy = require('../backend/src/modules/credit-overrides/credit-overrides.policy')
  const actor = { userId: 7, roleId: 2, allowSelfApprove: true, permissions: policy.ACTION_PERMISSIONS }
  assert.equal(policy.canAct(actor, 7), true)
  assert.equal(policy.canAct({ ...actor, permissions: [] }, 7), false)
  assert.throws(() => policy.assertAction({ ...actor, roleId: 1, allowSelfApprove: false }, 7, '原因'), { code: 'SELF_APPROVAL_DENIED' })
  assert.throws(() => policy.assertAction(actor, 7, ''), { code: 'SELF_APPROVAL_REASON_REQUIRED' })
  policy.assertAction(actor, 7, '本人承担本次授信审核')
  policy.assertAction({ ...actor, allowSelfApprove: false }, 9, '')
})

test('审批锁后读取当前实例及节点，避免等待订单锁后仍用旧RR节点', async () => {
  const queries = []
  const sandbox = { module: { exports: {} }, require: name => name === '../utils/AppError' ? AppError : {} }
  vm.runInNewContext(fs.readFileSync(path.join(root, 'backend/src/engine/approvalEngine.js'), 'utf8'), sandbox)
  const conn = { query: async sql => { queries.push(sql); return sql.includes('FROM approval_instances') ? [[{ id: 61, current_step: 2 }]] : [[{ id: 72, step_order: 2 }]] } }
  const got = await sandbox.module.exports.getActiveInstanceByBiz(conn, { bizType: 'sale_credit_override', bizId: 11, currentRead: true })
  assert.equal(got.tasks[0].id, 72)
  assert.ok(queries.every(sql => sql.endsWith(' FOR SHARE')))
})

test('已发后同单继续派发按冻结金额扣除已收，核审批按整单冻结金额，未授信批准不能直放', async () => {
  const seen = []
  const own = { id: 11, customer_id: 7, total_amount: 180, discount_amount: 3 }
  const current = paid => ({ query: async sql => {
    if (sql.includes('sale_customers')) return [[{ id: 7, credit_limit: 157.20 }]]
    if (sql.includes('payment_records')) return [[{ paid_amount: paid }]]
    throw Error('Unexpected SQL: ' + sql)
  } })
  const issue = (approval, paid) => shipping(approval,177.3,info=>seen.push(info))(current(paid),7,177,{ userId:9 },11,{orderRow:own})
  await assert.rejects(issue(null,20),{code:'CREDIT_LIMIT_EXCEEDED'})
  assert.equal(seen[0].thisAmount,177.3)
  assert.equal(seen[0].overAmount,0.10)
  assert.equal((await issue(91,20)).approvedOverrideId,91)
  assert.equal(await issue(null,20.10),null)
  assert.equal(seen.length,2)
})

test('发往仓库前的授信比较精确到万分之一，足额不查特批，超额保留审批和隐藏金额规则', async () => {
  const customer = limit => ({ query: (sql, params) => sql.includes('sale_customers') ? [[{ id: 7, credit_limit: limit }]] : db.query(sql, params) })
  const approved = []
  const gate = shipping(99, 0.2, check => approved.push(check), 0.1)
  await gate(customer('0.3000'), 7, 0.2, {}, 11)
  assert.deepEqual(approved, [])
  await gate(customer('0.2999'), 7, 0.2, {}, 11)
  assert.equal(approved[0].overAmount, 0.0001)
  const blocked = shipping(null, 0.2, undefined, 0.1)
  await assert.rejects(blocked(customer('0.2999'), 7, 0.2, {}, 11, { hideCreditAmounts: true }), e =>
    e.code === 'CREDIT_LIMIT_EXCEEDED' && !JSON.stringify(e).includes('0.2999') && !e.message.includes('0.0001'))
})

test('销售增额改单沿用四位授信边界，同额免查，足额通过，欠万分之一明确拦截', async () => {
  const checked = []
  const sandbox = { module: { exports: {} }, require: name => {
    if (name === '../../utils/AppError') return AppError
    if (name === '../../utils/creditAmounts') return require('../backend/src/utils/creditAmounts')
    if (name === '../../utils/lockOrder') return { recordLockAcquisition: (_db, ...keys) => checked.push(keys) }
    if (name === '../../utils/creditExposure') return { getCustomerCreditUsed: async (_, id, options) => {
      assert.equal(id, 7)
      assert.equal(options.excludeSaleOrderId, 11)
      return 0.1
    } }
    if (name === './sale.contracts') return contracts
    return {}
  } }
  vm.runInNewContext(fs.readFileSync(path.join(root, 'backend/src/modules/sale/sale.adjust-command.js'), 'utf8'), sandbox)
  const adjust = (limit, frozenAmounts) => sandbox.module.exports.assertCreditForAdjustedOrder({
    async query(sql, args) {
      assert.match(sql, /FROM sale_customers WHERE id = \? FOR UPDATE/)
      assert.equal(args[0], 7)
      return [[{ credit_limit: limit }]]
    },
  }, { orderRow: { id: 11, customer_id: 7, total_amount: 0.1, discount_amount: 0 }, newTotal: 0.2, frozenAmounts })
  await adjust('0.0000', { before: 0.1, after: 0.1 })
  assert.deepEqual(checked, [])
  await adjust('0.3000')
  await assert.rejects(adjust('0.2999', { before: 0.12, after: 0.2 }), error =>
    error.code === 'CREDIT_LIMIT_EXCEEDED' && error.data?.overBy === 0.0001 && /¥0\.0001/.test(error.message))
  assert.deepEqual(checked, [['inventory', 'customer'], ['inventory', 'customer']])
})
