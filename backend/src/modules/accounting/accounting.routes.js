/**
 * 会计核算路由（文档 10 · Phase 0）
 * 挂载点 /api/accounting；本期只有科目子路由 /accounts/*。
 * 后续 Phase 在此追加 /vouchers、/ledger 等子路由，不改挂载点。
 * 会计数据敏感：每个接口都要 requirePermission，不走「登录即可」例外。
 */
const { Router } = require('express')
const { z }      = require('zod')
const ctrl       = require('./accounting.controller')
const { authMiddleware, requirePermission } = require('../../middleware/auth')
const { companyScope } = require('../../middleware/companyScope')
const { PERMISSIONS } = require('../../constants/permissions')
const { validateBody } = require('../../utils/route')
const { partyNameSchema } = require('../../utils/partyProfile')

const router = Router()
router.use(authMiddleware)
// 多账套隔离（2026-08-21 审计高危修复）：迁移 197/205 已把会计表唯一键改为
// (company_id, ...) 维度，service 查询必须按账套过滤，否则账套 2 数据混入主账套。
// companyId 是内部维度非安全边界，权限仍由 requirePermission 控制。
router.use(companyScope)

// ── 科目表 /api/accounting/accounts ─────────────────────────────────────
const accounts = Router()

const createAccountSchema = z.object({
  code:       z.string().min(1, '科目编码不能为空').max(20),
  name:       z.string().min(1, '科目名称不能为空').max(60),
  category:   z.number().int().min(1).max(6),
  balanceDir: z.number().int().min(1).max(2).optional(),
  parentId:   z.number().int().positive().optional().nullable(),
  auxType:    z.number().int().min(0).max(1).optional(),
  sortOrder:  z.number().int().optional(),
  remark:     z.string().max(300).optional().nullable(),
})

const updateAccountSchema = z.object({
  name:       z.string().min(1, '科目名称不能为空').max(60).optional(),
  category:   z.number().int().min(1).max(6).optional(),
  balanceDir: z.number().int().min(1).max(2).optional(),
  auxType:    z.number().int().min(0).max(1).optional(),
  sortOrder:  z.number().int().optional(),
  remark:     z.string().max(300).optional().nullable(),
})

accounts.get('/tree',  requirePermission(PERMISSIONS.ACCOUNTING_ACCOUNT_VIEW), ctrl.accountTree)
accounts.get('/flat',  requirePermission(PERMISSIONS.ACCOUNTING_ACCOUNT_VIEW), ctrl.accountFlat)
accounts.get('/:id',   requirePermission(PERMISSIONS.ACCOUNTING_ACCOUNT_VIEW), ctrl.accountDetail)
accounts.post('/',            requirePermission(PERMISSIONS.ACCOUNTING_ACCOUNT_MANAGE), validateBody(createAccountSchema), ctrl.accountCreate)
accounts.put('/:id',          requirePermission(PERMISSIONS.ACCOUNTING_ACCOUNT_MANAGE), validateBody(updateAccountSchema), ctrl.accountUpdate)
accounts.delete('/:id',       requirePermission(PERMISSIONS.ACCOUNTING_ACCOUNT_MANAGE), ctrl.accountRemove)
accounts.patch('/:id/status', requirePermission(PERMISSIONS.ACCOUNTING_ACCOUNT_MANAGE), validateBody(z.object({ isActive: z.boolean() })), ctrl.accountToggle)

router.use('/accounts', accounts)

// ── 记账凭证 /api/accounting/vouchers ───────────────────────────────────
const vouchers = Router()

const manualVoucherSchema = z.object({
  voucherDate: z.string().min(8, '记账日期必填'),
  summary:     z.string().max(200).optional().nullable(),
  entries: z.array(z.object({
    accountId: z.number().int().positive(),
    direction: z.number().int().min(1).max(2),
    amount:    z.number().positive(),
    summary:   z.string().max(200).optional().nullable(),
    auxType:   z.number().int().min(0).max(1).optional(),
    auxId:     z.number().int().positive().optional().nullable(),
    auxName:   z.string().max(100).optional().nullable(),
  })).min(2, '至少两条分录'),
})

vouchers.get('/',               requirePermission(PERMISSIONS.ACCOUNTING_VOUCHER_VIEW), ctrl.voucherList)
vouchers.get('/reconciliation', requirePermission(PERMISSIONS.ACCOUNTING_VOUCHER_VIEW), ctrl.voucherReconciliation)
vouchers.get('/export',         requirePermission(PERMISSIONS.ACCOUNTING_VOUCHER_EXPORT), ctrl.voucherExport)
vouchers.get('/:id',            requirePermission(PERMISSIONS.ACCOUNTING_VOUCHER_VIEW), ctrl.voucherDetail)
vouchers.post('/generate',      requirePermission(PERMISSIONS.ACCOUNTING_VOUCHER_MANAGE), validateBody(z.object({ period: z.string().max(6).optional().nullable() })), ctrl.voucherGenerate)
vouchers.post('/renumber',      requirePermission(PERMISSIONS.ACCOUNTING_VOUCHER_MANAGE), validateBody(z.object({ period: z.string().regex(/^\d{6}$/, '期间格式应为 YYYYMM') })), ctrl.voucherRenumber)
vouchers.post('/',              requirePermission(PERMISSIONS.ACCOUNTING_VOUCHER_MANAGE), validateBody(manualVoucherSchema), ctrl.voucherCreateManual)
vouchers.post('/:id/approve',   requirePermission(PERMISSIONS.ACCOUNTING_VOUCHER_MANAGE), ctrl.voucherApprove)
vouchers.post('/:id/unapprove', requirePermission(PERMISSIONS.ACCOUNTING_VOUCHER_MANAGE), ctrl.voucherUnapprove)
vouchers.post('/:id/reverse',   requirePermission(PERMISSIONS.ACCOUNTING_VOUCHER_MANAGE), ctrl.voucherReverse)
vouchers.delete('/:id',         requirePermission(PERMISSIONS.ACCOUNTING_VOUCHER_MANAGE), ctrl.voucherRemove)

router.use('/vouchers', vouchers)

// ── 期初建账余额 /api/accounting/opening-balances ────────────────────────
router.get('/opening-balances', requirePermission(PERMISSIONS.ACCOUNTING_LEDGER_VIEW), ctrl.openingBalanceGet)
router.put('/opening-balances', requirePermission(PERMISSIONS.ACCOUNTING_PERIOD_MANAGE), validateBody(z.object({
  items: z.array(z.object({
    accountId: z.number().int().positive(),
    openingDebit: z.number().min(0).default(0),
    openingCredit: z.number().min(0).default(0),
    remark: z.string().max(200).optional().nullable(),
  })),
})), ctrl.openingBalanceSave)

// ── 总账 / 报表 /api/accounting/ledger · /reports（Phase 2，均需 ledger.view）───────
const ledger = Router()
ledger.get('/trial-balance',      requirePermission(PERMISSIONS.ACCOUNTING_LEDGER_VIEW), ctrl.ledgerTrialBalance)
ledger.get('/aux',                requirePermission(PERMISSIONS.ACCOUNTING_LEDGER_VIEW), ctrl.ledgerAux)
ledger.get('/account/:accountId', requirePermission(PERMISSIONS.ACCOUNTING_LEDGER_VIEW), ctrl.ledgerAccount)
router.use('/ledger', ledger)

const reports = Router()
reports.get('/income',        requirePermission(PERMISSIONS.ACCOUNTING_LEDGER_VIEW), ctrl.reportIncome)
reports.get('/balance-sheet', requirePermission(PERMISSIONS.ACCOUNTING_LEDGER_VIEW), ctrl.reportBalanceSheet)
reports.get('/cash-flow',     requirePermission(PERMISSIONS.ACCOUNTING_LEDGER_VIEW), ctrl.reportCashFlow)
reports.get('/export',        requirePermission(PERMISSIONS.ACCOUNTING_LEDGER_VIEW), ctrl.reportExport)
router.use('/reports', reports)

// ── 发票 /api/accounting/invoices（Phase 3）────────────────────────────
const invoices = Router()
const invoiceAllocationItem = z.object({
  sourceType: z.enum(['purchase_order', 'sale_order', 'expense', 'freight', 'fixed_asset']).optional(),
  sourceId: z.number().int().positive().optional().nullable(),
  sourceNo: z.string().max(40).optional().nullable(),
  allocatedAmount: z.number().refine(n => n !== 0, '分摊金额不能为 0'),
})
const invoiceSchema = z.object({
  invoiceType:    z.number().int().min(1).max(2),
  invoiceCode:    z.string().max(20).optional().nullable(),
  invoiceNo:      z.string().max(20).optional().nullable(),
  partyName:      partyNameSchema('对方单位必填'),
  partyTaxNo:     z.string().max(30).optional().nullable(),
  amountNoTax:    z.number(),
  taxRate:        z.number().min(0).max(1),
  taxAmount:      z.number(),
  amountWithTax:  z.number().refine(n => n !== 0, '价税合计不能为 0'),
  invoiceDate:    z.string().min(8, '开票日期必填'),
  sourceType:     z.enum(['purchase_order', 'sale_order', 'expense', 'freight', 'fixed_asset']).optional().nullable(),
  sourceId:       z.number().int().positive().optional().nullable(),
  sourceNo:       z.string().max(40).optional().nullable(),
  allocations:    z.array(invoiceAllocationItem).max(100).optional(),
  remark:         z.string().max(300).optional().nullable(),
  // 编辑乐观锁（迁移 263）：编辑时必须回传详情读到的 revision；创建不需要（可选）
  revision:       z.number().int().positive().optional().nullable(),
})
invoices.get('/order-tracking', requirePermission(PERMISSIONS.INVOICE_VIEW), ctrl.invoiceOrderTracking)
invoices.post('/order-exempt',  requirePermission(PERMISSIONS.INVOICE_MANAGE), validateBody(z.object({
  direction: z.enum(['sale', 'purchase']),
  orderId: z.number().int().positive(),
  exempt: z.boolean(),
})), ctrl.invoiceOrderExempt)
invoices.get('/',           requirePermission(PERMISSIONS.INVOICE_VIEW), ctrl.invoiceList)
invoices.get('/:id',        requirePermission(PERMISSIONS.INVOICE_VIEW), ctrl.invoiceDetail)
invoices.post('/',          requirePermission(PERMISSIONS.INVOICE_MANAGE), validateBody(invoiceSchema), ctrl.invoiceCreate)
invoices.put('/:id',        requirePermission(PERMISSIONS.INVOICE_MANAGE), validateBody(invoiceSchema.partial()), ctrl.invoiceUpdate)
invoices.post('/:id/status', requirePermission(PERMISSIONS.INVOICE_MANAGE), validateBody(z.object({
  action: z.enum(['certify', 'deduct', 'redFlush']),
  certifiedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '认证日期格式须为 YYYY-MM-DD').optional().nullable(),
})), ctrl.invoiceStatus)
invoices.delete('/:id',     requirePermission(PERMISSIONS.INVOICE_MANAGE), ctrl.invoiceRemove)
router.use('/invoices', invoices)

// ── 账套管理 /api/accounting/companies ────────────────────────────────
const companies = Router()
companies.get('/',          requirePermission(PERMISSIONS.ACCOUNTING_LEDGER_VIEW), ctrl.companyList)
companies.post('/',         requirePermission(PERMISSIONS.ACCOUNTING_PERIOD_MANAGE), validateBody(z.object({
  code: z.string().min(1).max(20), name: z.string().min(1).max(100),
  taxNo: z.string().max(30).optional().nullable(), parentId: z.number().int().positive().optional().nullable(),
  isGroup: z.boolean().optional(), startPeriod: z.string().regex(/^\d{6}$/).optional().nullable(),
  remark: z.string().max(300).optional().nullable(),
})), ctrl.companyCreate)
companies.put('/:id',       requirePermission(PERMISSIONS.ACCOUNTING_PERIOD_MANAGE), ctrl.companyUpdate)
router.use('/companies', companies)

// ── 合并报表 /api/accounting/consolidation ────────────────────────────
const consolidation = Router()
consolidation.get('/balance-sheet',       requirePermission(PERMISSIONS.ACCOUNTING_LEDGER_VIEW), ctrl.consolidationBalanceSheet)
consolidation.get('/income',              requirePermission(PERMISSIONS.ACCOUNTING_LEDGER_VIEW), ctrl.consolidationIncome)
consolidation.get('/eliminations',        requirePermission(PERMISSIONS.ACCOUNTING_LEDGER_VIEW), ctrl.consolidationEliminationList)
consolidation.post('/eliminations',       requirePermission(PERMISSIONS.ACCOUNTING_PERIOD_MANAGE), validateBody(z.object({
  groupCompanyId: z.number().int().positive(),
  period: z.string().regex(/^\d{6}$/, '期间格式应为 YYYYMM'),
  debitAccountCode: z.string().min(1).max(20),
  creditAccountCode: z.string().min(1).max(20),
  amount: z.number().positive(),
  summary: z.string().max(200).optional().nullable(),
})), ctrl.consolidationEliminationCreate)
consolidation.delete('/eliminations/:id', requirePermission(PERMISSIONS.ACCOUNTING_PERIOD_MANAGE), ctrl.consolidationEliminationRemove)
router.use('/consolidation', consolidation)

// ── 替代报税数据 /api/accounting/tax ──────────────────────────────────
const tax = Router()
tax.get('/vat',                requirePermission(PERMISSIONS.ACCOUNTING_LEDGER_VIEW), ctrl.taxVat)
tax.get('/income',             requirePermission(PERMISSIONS.ACCOUNTING_LEDGER_VIEW), ctrl.taxIncome)
tax.get('/adjustments',        requirePermission(PERMISSIONS.ACCOUNTING_LEDGER_VIEW), ctrl.taxAdjustmentList)
tax.post('/adjustments',       requirePermission(PERMISSIONS.ACCOUNTING_PERIOD_MANAGE), ctrl.taxAdjustmentUpsert)
tax.delete('/adjustments/:id', requirePermission(PERMISSIONS.ACCOUNTING_PERIOD_MANAGE), ctrl.taxAdjustmentRemove)
router.use('/tax', tax)

// ── 跨期补录审批 /api/accounting/backfills ────────────────────────────
// 先审批、后动账：付款/核销/退款撞上已结账期间时只落一张待审批申请单，他人批准后才写业务，
// 并按补录当期生成调整凭证。权限与判据见 finance-backfills.routes 与 service 头部注释。
router.use('/backfills', require('./finance-backfills.routes'))

// ── 期末结转 / 期间锁定 /api/accounting/periods ────────────────────────
const periods = Router()
periods.get('/',                             requirePermission(PERMISSIONS.ACCOUNTING_LEDGER_VIEW),   ctrl.periodList)
periods.get('/:period/checklist',            requirePermission(PERMISSIONS.ACCOUNTING_LEDGER_VIEW),   ctrl.periodChecklist)
periods.post('/:period/close-pending-property', requirePermission(PERMISSIONS.ACCOUNTING_PERIOD_MANAGE), ctrl.periodClosePendingProperty)
periods.post('/:period/transfer-vat',        requirePermission(PERMISSIONS.ACCOUNTING_PERIOD_MANAGE), ctrl.periodTransferVat)
periods.post('/generate-closing',            requirePermission(PERMISSIONS.ACCOUNTING_PERIOD_MANAGE), ctrl.periodGenerateClosing)
periods.post('/close',                       requirePermission(PERMISSIONS.ACCOUNTING_PERIOD_MANAGE), ctrl.periodClose)
periods.post('/reopen',                      requirePermission(PERMISSIONS.ACCOUNTING_PERIOD_MANAGE), ctrl.periodReopen)
router.use('/periods', periods)

module.exports = router
