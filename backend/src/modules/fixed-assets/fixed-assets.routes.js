const { Router } = require('express')
const { z } = require('zod')
const ctrl = require('./fixed-assets.controller')
const { authMiddleware, requirePermission } = require('../../middleware/auth')
const { companyScope } = require('../../middleware/companyScope')
const { PERMISSIONS } = require('../../constants/permissions')
const { validateBody } = require('../../utils/route')

const router = Router()
const cashAmount = z.number().nonnegative().multipleOf(0.01, '金额最多支持两位小数')

const createSchema = z.object({
  assetName: z.string().min(1, '请填写资产名称').max(100),
  category: z.string().max(30).optional().nullable(),
  departmentId: z.number().int().positive().optional().nullable(),
  departmentName: z.string().max(80).optional().nullable(),
  acquireDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '请填写有效的购置日期'),
  originalCost: cashAmount.positive('原值必须大于 0'),
  residualRate: z.number().min(0).max(0.9999).optional(),
  usefulMonths: z.number().int().positive('使用年限必须为正整数').max(600),
  acquirePaymentMode: z.enum(['bank', 'payable', 'opening']).optional(),
  acquireAccountId: z.coerce.number().int().positive().optional().nullable(),
  remark: z.string().max(300).optional().nullable(),
}).refine(d => d.acquirePaymentMode !== 'bank' || Boolean(d.acquireAccountId), {
  message: '银行/现金购入固定资产必须选择付款资金账户',
  path: ['acquireAccountId'],
})
const updateSchema = z.object({
  assetName: z.string().min(1).max(100).optional(),
  category: z.string().max(30).optional().nullable(),
  departmentId: z.number().int().positive().optional().nullable(),
  departmentName: z.string().max(80).optional().nullable(),
  residualRate: z.number().min(0).max(0.9999).optional(),
  usefulMonths: z.number().int().positive().max(600).optional(),
  remark: z.string().max(300).optional().nullable(),
})
const deprSchema = z.object({ period: z.string().regex(/^\d{6}$/, '期间格式 YYYYMM').optional() })
const disposeSchema = z.object({
  disposeType: z.number().int().min(1).max(2),
  disposeDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '请填写处置日期'),
  income: cashAmount.optional(),
  expense: cashAmount.optional(),
  disposeAccountId: z.coerce.number().int().positive().optional().nullable(),
  remark: z.string().max(300).optional().nullable(),
}).refine(d => ((d.income || 0) <= 0 && (d.expense || 0) <= 0) || Boolean(d.disposeAccountId), {
  message: '处置存在收款或清理费用支出时必须选择资金账户',
  path: ['disposeAccountId'],
})

router.use(authMiddleware)
router.use(companyScope)
router.get('/',            requirePermission(PERMISSIONS.ACCOUNTING_LEDGER_VIEW), ctrl.list)
router.get('/summary',     requirePermission(PERMISSIONS.ACCOUNTING_LEDGER_VIEW), ctrl.summary)
router.get('/:id',         requirePermission(PERMISSIONS.ACCOUNTING_LEDGER_VIEW), ctrl.detail)
router.post('/',           requirePermission(PERMISSIONS.ACCOUNTING_VOUCHER_MANAGE), validateBody(createSchema), ctrl.create)
router.put('/:id',         requirePermission(PERMISSIONS.ACCOUNTING_VOUCHER_MANAGE), validateBody(updateSchema), ctrl.update)
router.delete('/:id',      requirePermission(PERMISSIONS.ACCOUNTING_VOUCHER_MANAGE), ctrl.remove)
router.post('/depreciation/run', requirePermission(PERMISSIONS.ACCOUNTING_VOUCHER_MANAGE), validateBody(deprSchema), ctrl.runDepreciation)
router.post('/depreciation/reverse', requirePermission(PERMISSIONS.ACCOUNTING_VOUCHER_MANAGE), validateBody(deprSchema), ctrl.reverseDepreciation)
router.post('/:id/dispose', requirePermission(PERMISSIONS.ACCOUNTING_VOUCHER_MANAGE), validateBody(disposeSchema), ctrl.dispose)

module.exports = router
