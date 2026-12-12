const { Router } = require('express')
const { z } = require('zod')
const ctrl = require('./finance.controller')
const { authMiddleware, requirePermission } = require('../../middleware/auth')
const { PERMISSIONS } = require('../../constants/permissions')
const { validateBody } = require('../../utils/route')
const { extractRequestKey } = require('../../utils/requestKey')
const AppError = require('../../utils/AppError')

const router = Router()
router.use(authMiddleware)

const vParams = s => (req,res,next) => {
  const r = s.safeParse(req.params)
  if (!r.success) return res.status(400).json({ success:false, message:r.error.issues.map(e=>e.message).join('；'), data:null })
  req.params = r.data; next()
}
const idParam = z.object({ id: z.coerce.number().int().positive('id 必须为正整数') })
const fundDate = z.iso.date('请填写有效的发生日期（YYYY-MM-DD）').refine(v => v >= '1000-01-01', '发生日期超出范围').optional()

// 新版表单只放在 payload 内，避免列表和提交落到不同版本时旧服务按无回执操作写入。
const fundEnvelope = z.strictObject({ fundRequestVersion: z.literal(1), payload: z.unknown() })
function unwrapFundRequest(req, _res, next) {
  const body = req.body ?? {}
  if (!Object.hasOwn(body, 'fundRequestVersion') && !Object.hasOwn(body, 'payload')) return next()
  const parsed = fundEnvelope.safeParse(body)
  if (!parsed.success) return next(new AppError('资金请求格式或版本无效', 400, 'VALIDATION_ERROR'))
  if (!extractRequestKey(req)) return next(new AppError('资金请求缺少请求标识', 400, 'VALIDATION_ERROR'))
  req.body = parsed.data.payload
  next()
}

const accountBody = z.object({
  name: z.string().trim().min(1, '账户名称不能为空').max(80),
  type: z.number().int().min(1).max(5),
  companyId: z.number().int().positive().optional(),
  accountNo: z.string().max(60).optional().or(z.literal('')),
  bankName: z.string().max(80).optional().or(z.literal('')),
  holder: z.string().max(80).optional().or(z.literal('')),
  openingBalance: z.number().optional(),
  requireInvoice: z.boolean().optional(),
  sortOrder: z.number().int().min(-2147483648).max(2147483647).optional(),
  remark: z.string().max(300).optional().or(z.literal('')),
})

// 顺序要求：静态路径注册在 '/:id' 之前，否则会被当成 id 吃掉
router.get('/dashboard',             requirePermission(PERMISSIONS.FINANCE_ACCOUNT_VIEW), ctrl.dashboard)
router.get('/accounts/active',       requirePermission(PERMISSIONS.FINANCE_ACCOUNT_VIEW), ctrl.active)
router.get('/accounts/transactions', requirePermission(PERMISSIONS.FINANCE_ACCOUNT_VIEW), ctrl.transactions)
router.get('/accounts/consistency',  requirePermission(PERMISSIONS.FINANCE_ACCOUNT_VIEW), ctrl.consistency)
router.get('/accounts',              requirePermission(PERMISSIONS.FINANCE_ACCOUNT_VIEW), ctrl.list)
router.get('/accounts/:id',          requirePermission(PERMISSIONS.FINANCE_ACCOUNT_VIEW), vParams(idParam), ctrl.detail)
router.get('/accounts/:id/transactions', requirePermission(PERMISSIONS.FINANCE_ACCOUNT_VIEW), vParams(idParam), ctrl.transactions)

router.post('/accounts',      requirePermission(PERMISSIONS.FINANCE_ACCOUNT_CREATE), unwrapFundRequest, validateBody(accountBody), ctrl.create)
router.put('/accounts/:id',   requirePermission(PERMISSIONS.FINANCE_ACCOUNT_UPDATE), vParams(idParam),
  validateBody(accountBody.extend({ isActive: z.boolean(), openingBalance: z.number().optional() })), ctrl.update)
router.delete('/accounts/:id', requirePermission(PERMISSIONS.FINANCE_ACCOUNT_DELETE), vParams(idParam), ctrl.remove)

// 余额调整单独授权：它能直接改变账面资金，属于高敏动作
router.post('/accounts/:id/adjust', requirePermission(PERMISSIONS.FINANCE_ACCOUNT_ADJUST), vParams(idParam), validateBody(z.object({
  targetBalance: z.number('请填写调整后的账户余额'),
  expectedBalance: z.number('请更新客户端界面并重新确认当前账户余额'),
  happenedAt: z.string().optional(),
  remark: z.string().max(300).optional().or(z.literal('')),
})), ctrl.adjust)

// 内部资金互转 & 其他资金收支（银行手续费/利息/缴税/社保等）
router.post('/transfers', requirePermission(PERMISSIONS.FINANCE_ACCOUNT_ADJUST), unwrapFundRequest, validateBody(z.object({
  fromAccountId: z.number().int().positive('请选择转出账户'),
  toAccountId: z.number().int().positive('请选择转入账户'),
  amount: z.number().positive('互转金额必须大于 0'),
  happenedAt: fundDate,
  remark: z.string().max(300).optional().or(z.literal('')),
})), ctrl.transferCreate)

router.post('/other-transactions', requirePermission(PERMISSIONS.FINANCE_ACCOUNT_ADJUST), unwrapFundRequest, validateBody(z.object({
  accountId: z.number().int().positive('请选择资金账户'),
  direction: z.number().int().min(1).max(2),
  amount: z.number().positive('金额必须大于 0'),
  counterpartAccountCode: z.string().max(60).optional().or(z.literal('')),
  partyName: z.string().nullish(),
  happenedAt: fundDate,
  remark: z.string().max(300).optional().or(z.literal('')),
})), ctrl.otherTxnCreate)


// ── 费用报销 ──────────────────────────────────────────────────────────────────
const itemRule = z.array(z.object({
  categoryId: z.number().int().positive('请选择费用类别'),
  amount: z.number().positive('明细金额必须大于 0'),
  happenedAt: z.string().min(1, '请填写费用发生日期'),
  description: z.string().max(200).optional().or(z.literal('')),
})).min(1, '请至少填写一条费用明细')

// 静态路径先注册，避免被 '/:id' 吃掉
router.get('/expense-categories', requirePermission(PERMISSIONS.FINANCE_EXPENSE_VIEW), ctrl.categoryList)
router.post('/expense-categories', requirePermission(PERMISSIONS.FINANCE_EXPENSE_CATEGORY_MANAGE), validateBody(z.object({
  name: z.string().min(1, '类别名称不能为空').max(50),
  sortOrder: z.number().int().optional(),
  remark: z.string().max(200).optional().or(z.literal('')),
})), ctrl.categoryCreate)
router.put('/expense-categories/:id', requirePermission(PERMISSIONS.FINANCE_EXPENSE_CATEGORY_MANAGE), vParams(idParam), validateBody(z.object({
  name: z.string().min(1, '类别名称不能为空').max(50),
  isActive: z.boolean(),
  sortOrder: z.number().int().optional(),
  remark: z.string().max(200).optional().or(z.literal('')),
})), ctrl.categoryUpdate)
router.delete('/expense-categories/:id', requirePermission(PERMISSIONS.FINANCE_EXPENSE_CATEGORY_MANAGE), vParams(idParam), ctrl.categoryDelete)

router.get('/expense-claims',      requirePermission(PERMISSIONS.FINANCE_EXPENSE_VIEW), ctrl.expenseList)
router.get('/expense-claims/:id',  requirePermission(PERMISSIONS.FINANCE_EXPENSE_VIEW), vParams(idParam), ctrl.expenseDetail)
router.post('/expense-claims',     requirePermission(PERMISSIONS.FINANCE_EXPENSE_CREATE), validateBody(z.object({
  title: z.string().max(100).optional().or(z.literal('')),
  items: itemRule,
  remark: z.string().max(300).optional().or(z.literal('')),
})), ctrl.expenseCreate)
router.put('/expense-claims/:id',  requirePermission(PERMISSIONS.FINANCE_EXPENSE_UPDATE), vParams(idParam), validateBody(z.object({
  title: z.string().max(100).optional().or(z.literal('')),
  items: itemRule.optional(),
  remark: z.string().max(300).optional().or(z.literal('')),
})), ctrl.expenseUpdate)

router.post('/expense-claims/:id/submit',   requirePermission(PERMISSIONS.FINANCE_EXPENSE_CREATE), vParams(idParam), ctrl.expenseSubmit)
router.post('/expense-claims/:id/withdraw', requirePermission(PERMISSIONS.FINANCE_EXPENSE_CREATE), vParams(idParam), ctrl.expenseWithdraw)
router.post('/expense-claims/:id/cancel',   requirePermission(PERMISSIONS.FINANCE_EXPENSE_CREATE), vParams(idParam), ctrl.expenseCancel)
// 审批与付款是内控的两道口子，各自独立授权
router.post('/expense-claims/:id/approve',  requirePermission(PERMISSIONS.FINANCE_EXPENSE_APPROVE), vParams(idParam), ctrl.expenseApprove)
router.post('/expense-claims/:id/reject',   requirePermission(PERMISSIONS.FINANCE_EXPENSE_APPROVE), vParams(idParam), validateBody(z.object({
  reason: z.string().min(1, '请填写驳回原因').max(300),
})), ctrl.expenseReject)
router.post('/expense-claims/:id/pay',      requirePermission(PERMISSIONS.FINANCE_EXPENSE_PAY), vParams(idParam), validateBody(z.object({
  accountId: z.number().int().positive('请选择付款账户'),
  happenedAt: z.string().optional(),
  remark: z.string().max(300).optional().or(z.literal('')),
})), ctrl.expensePay)

module.exports = router
