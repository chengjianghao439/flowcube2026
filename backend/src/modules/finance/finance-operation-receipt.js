const { pool } = require('../../config/db')
const { PERMISSIONS: P } = require('../../constants/permissions')
const { requireAnyPermission, hasPermission } = require('../../middleware/auth')
const { companyIdOf } = require('../../middleware/companyScope')
const AppError = require('../../utils/AppError')

// 查询限定在原操作者。权限按原操作或对应详情二选一，不把查看权限变成写入条件。
// 开户、转账和其他收支的原操作权限及指纹协议仍由 system.controller 单独校验。
const actions = {
  'hr.line': [P.HR_PAYROLL_MANAGE, P.HR_PAYROLL_VIEW, 'hr_payroll_line'],
  'finance.account.adjust': [P.FINANCE_ACCOUNT_ADJUST, P.FINANCE_ACCOUNT_VIEW, 'finance_account'],
  'finance.expense.create': [P.FINANCE_EXPENSE_CREATE, P.FINANCE_EXPENSE_VIEW, 'expense_claim'],
  'expense.pay': [P.FINANCE_EXPENSE_PAY, P.FINANCE_EXPENSE_VIEW, 'expense_claim'],
  'payment.receipt.create': [P.PAYMENT_EXECUTE, P.PAYMENT_VIEW, 'payment_receipt'],
  'payment.receipt.settle': [P.PAYMENT_EXECUTE, P.PAYMENT_VIEW, 'payment_receipt'],
  'payment.receipt.refund': [P.PAYMENT_EXECUTE, P.PAYMENT_VIEW, 'payment_receipt'],
  'payment.record.create': [P.PAYMENT_CREATE, P.PAYMENT_VIEW, 'payment_record'],
  'payment.record.pay': [P.PAYMENT_EXECUTE, P.PAYMENT_VIEW, 'payment_record'],
  'payment.record.convertExcess': [P.PAYMENT_EXECUTE, P.PAYMENT_VIEW, 'payment_record'],
  'payment.record.adjust': [P.PAYMENT_CONFIRM, P.PAYMENT_VIEW, 'payment_adjustment'],
}

function invalid() {
  throw new AppError('原操作结果与单据不一致，请保留原请求并核对', 409, 'FINANCE_OPERATION_RECEIPT_INVALID')
}

function id(value) {
  if (!Number.isSafeInteger(value) || value <= 0) invalid()
  return value
}

function resourceSuffix(base, action) {
  if (action === base) return null
  const match = /^[.:]([1-9]\d*)$/.exec(action.slice(base.length))
  if (!match || !action.startsWith(base)) invalid()
  return id(Number(match[1]))
}

async function checkPayroll(req, receipt, action) {
  const match = /^hr\.line\.([1-9]\d*)\.([1-9]\d*)\.([1-9]\d*)$/.exec(action)
  if (!match) invalid()
  const [companyId, payrollId, lineId] = match.slice(1).map(value => id(Number(value)))
  if (companyId !== companyIdOf(req)) throw new AppError('工资单不存在', 404)
  if (receipt.status === 'success' && (receipt.resourceId !== lineId || receipt.data.id !== lineId || receipt.data.payrollId !== payrollId)) invalid()
  const [[line]] = await pool.query(
    `SELECT l.id FROM hr_payroll_lines l
       JOIN hr_payrolls p ON p.id=l.payroll_id
       JOIN hr_employees e ON e.id=l.employee_id
      WHERE l.id=? AND l.payroll_id=? AND p.company_id=? AND e.company_id=?`,
    [lineId, payrollId, companyId, companyId],
  )
  if (!line) throw new AppError('工资明细不存在', 404)
}

async function checkExpense(req, claimId, creation) {
  const [[claim]] = await pool.query(
    'SELECT applicant_id, claim_no FROM expense_claims WHERE id=? AND deleted_at IS NULL', [claimId],
  )
  if (!claim) invalid()
  const own = Number(claim.applicant_id) === Number(req.user.userId)
  if (creation) {
    if (!own || claim.claim_no !== creation.claimNo) invalid()
  } else if (!own && !hasPermission(req, P.FINANCE_EXPENSE_PAY) && !hasPermission(req, P.FINANCE_EXPENSE_VIEW_ALL)) {
    throw new AppError('无权查看他人的费用报销单', 403, 'EXPENSE_VIEW_DENIED')
  }
}

// 只核对原资源的身份。后续核销、调账、再录工资等都可能改变当前数值。
async function checkPaymentRecord(base, recordId, data, userId) {
  if (base === 'payment.record.create') {
    // 手工建账历来只回传正文中的 id，按同事务写入的创建事件校验操作者。
    const [[record]] = await pool.query(
      `SELECT r.id FROM payment_records r JOIN payment_record_events e ON e.payment_record_id=r.id
        WHERE r.id=? AND e.created_by=? AND e.event_type='PAYMENT_RECORD_CREATED' LIMIT 1`, [recordId, userId],
    )
    if (!record) invalid()
  } else if (base === 'payment.record.pay') {
    // 早期登记回执仅记录原账款，没有 entryId。
    if (!Number.isFinite(data.newPaid) || !Number.isFinite(data.newBalance) || ![2, 3].includes(data.status)) invalid()
    const [[record]] = Object.hasOwn(data, 'entryId')
      ? await pool.query(
        `SELECT e.id FROM payment_entries e JOIN payment_records r ON r.id=e.record_id
          WHERE e.id=? AND e.record_id=? AND e.operator_id=? AND e.receipt_id IS NULL AND e.amount>0`,
        [id(data.entryId), recordId, userId],
      )
      : await pool.query('SELECT id FROM payment_records WHERE id=?', [recordId])
    if (!record) invalid()
  } else if (base === 'payment.record.convertExcess') {
    // 转预收事件写入新单号和编号。后续用同一张预收单核销的事件另含 balanceAfter。
    const [[receipt]] = await pool.query(
      `SELECT t.receipt_no, e.payload_json->>'$.receiptNo' AS original_no FROM payment_records r JOIN payment_record_events e ON e.payment_record_id=r.id
         JOIN payment_receipts t ON t.id=? AND t.deleted_at IS NULL AND t.operator_id=e.created_by
        WHERE r.id=? AND e.created_by=? AND e.event_type='PAYMENT_RECORDED'
          AND e.payload_json->>'$.receiptId'=?
          AND e.payload_json->>'$.balanceAfter' IS NULL LIMIT 1`, [id(data.receiptId), recordId, userId, String(data.receiptId)],
    )
    if (!receipt || receipt.receipt_no !== data.receiptNo || receipt.original_no !== data.receiptNo) invalid()
  } else if (base === 'payment.record.adjust') {
    const [[adjustment]] = await pool.query(
      `SELECT a.adjust_no FROM payment_adjustments a JOIN payment_records r ON r.id=a.payment_record_id
        WHERE a.id=? AND a.payment_record_id=? AND a.operator_id=?`, [id(data.id), recordId, userId],
    )
    if (!adjustment || adjustment.adjust_no !== data.adjustNo) invalid()
  }
}

async function assertFinanceOperationReceipt(req, res, receipt, context) {
  const requested = String(context.requestedAction).trim()
  // 未匹配时只为合法的报销付款查询声明能力，不因任意前缀或其它财务动作改变返回约定。
  const missing = !context.matchedAction && receipt.status === 'not_found'
  if (missing && !/^expense\.pay(?:[.:][1-9]\d*)?$/.test(requested)) return
  const action = context.matchedAction ?? (missing ? requested : '')
  const base = Object.keys(actions).find(key => action === key || action.startsWith(key + '.') || action.startsWith(key + ':'))
  if (!base) return
  const [write, view, resource] = actions[base]
  const check = requireAnyPermission([write, view])
  await new Promise((resolve, reject) => check(req, res, error => error ? reject(error) : resolve()))

  if (base === 'expense.pay') {
    resourceSuffix(base, action)
    receipt.expenseRequestVersion = 1
    if (missing) return
  }
  const byPrefix = requested === base || base.startsWith(requested + '.')
  const success = receipt.status === 'success'
  const data = receipt.data
  const legacyCreate = base === 'payment.record.create' && receipt.resourceId == null && receipt.resourceType == null
  if (success && (!data || typeof data !== 'object' || Array.isArray(data) ||
      (!legacyCreate && receipt.resourceType !== resource))) invalid()

  if (base === 'hr.line') {
    if (!byPrefix && requested !== action) invalid()
    return checkPayroll(req, receipt, action)
  }

  let target
  if (base.endsWith('.create')) {
    if (action !== base && !/^\.[a-f0-9]{16}$/.test(action.slice(base.length))) invalid()
    if (!byPrefix && requested !== action) invalid()
  } else {
    const original = resourceSuffix(base, action)
    const asked = byPrefix ? null : resourceSuffix(base, requested)
    if (original && asked && original !== asked) invalid()
    target = original ?? asked
  }
  if (!success) {
    if (base === 'expense.pay' && !hasPermission(req, write) && !hasPermission(req, P.FINANCE_EXPENSE_VIEW_ALL)) {
      await checkExpense(req, id(target))
    }
    return
  }

  // 调账 action 的尾号属于原账款，resourceId 和 data.id 则是调整单编号，二者可能碰巧同号。
  const resourceId = id(legacyCreate ? data.id : receipt.resourceId)
  const recordId = base === 'payment.record.adjust' ? id(data.recordId) : resourceId
  if (target && target !== recordId) invalid()
  if (base !== 'payment.record.pay') {
    const field = base === 'payment.record.convertExcess' ? 'recordId' : base === 'payment.receipt.refund' ? 'receiptId' : 'id'
    if (data[field] !== resourceId) invalid()
  }

  if (resource === 'expense_claim') return checkExpense(req, resourceId, base === 'finance.expense.create' ? data : null)
  if (resource === 'finance_account') {
    const [[account]] = await pool.query('SELECT id FROM finance_accounts WHERE id=? AND deleted_at IS NULL', [resourceId])
    if (!account) invalid()
    return
  }
  const userId = Number(req.user.userId)
  if (resource === 'payment_receipt') {
    const [[row]] = await pool.query(
      'SELECT receipt_no, operator_id FROM payment_receipts WHERE id=? AND deleted_at IS NULL', [resourceId],
    )
    if (!row || row.receipt_no !== data.receiptNo || (base === 'payment.receipt.create' && Number(row.operator_id) !== userId)) invalid()
    return
  }
  await checkPaymentRecord(base, recordId, data, userId)
}

module.exports = { assertFinanceOperationReceipt }
