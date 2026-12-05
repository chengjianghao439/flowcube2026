const { Router } = require('express')
const { z } = require('zod')
const ctrl = require('./hr.controller')
const { authMiddleware, requirePermission } = require('../../middleware/auth')
const { companyScope } = require('../../middleware/companyScope')
const { PERMISSIONS } = require('../../constants/permissions')
const { validateBody, validateParams } = require('../../utils/route')

const router = Router()

const employeeSchema = z.object({
  empNo: z.string().max(30).optional(),
  name: z.string().min(1, '请填写员工姓名').max(50),
  idCardNo: z.string().max(20).optional().nullable(),
  departmentId: z.number().int().positive().optional().nullable(),
  departmentName: z.string().max(80).optional().nullable(),
  hireDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
})
const payrollSchema = z.object({ period: z.string().regex(/^[1-9]\d{3}(0[1-9]|1[0-2])$/, '期间格式 YYYYMM，月份 01 至 12') })
const idSchema = z.object({ id: z.coerce.number().int().positive().safe() })
const lineIdSchema = idSchema.extend({ lineId: z.coerce.number().int().positive().safe() })
const lineSchema = z.object({ gross: z.number().finite().min(0).max(999999999.99).refine(v => Math.abs(v * 100 - Math.round(v * 100)) < 0.00001, '工资最多两位小数') }).strict()
const batchLinesSchema = z.object({
  lines: z.array(z.object({
    lineId: z.number().int().positive(),
    gross: z.number().finite().min(0).max(999999999.99),
  })).min(1),
})
const paySchema = z.object({
  paidDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  accountId: z.coerce.number().int().positive('请选择发放工资的资金账户'),
})
const socialRatesSchema = z.object({
  year: z.string().regex(/^\d{4}$/, '年度格式应为 YYYY'),
  socialCompanyRate: z.number().min(0).max(1),
  socialPersonalRate: z.number().min(0).max(1),
  fundCompanyRate: z.number().min(0).max(1),
  fundPersonalRate: z.number().min(0).max(1),
  baseMin: z.number().min(0),
  baseMax: z.number().min(0),
})

router.use(authMiddleware)
router.use(companyScope)
// 员工
router.get('/employees',       requirePermission(PERMISSIONS.ACCOUNTING_LEDGER_VIEW), ctrl.employeeList)
router.post('/employees',      requirePermission(PERMISSIONS.ACCOUNTING_VOUCHER_MANAGE), validateBody(employeeSchema), ctrl.employeeCreate)
router.put('/employees/:id',   requirePermission(PERMISSIONS.ACCOUNTING_VOUCHER_MANAGE), validateParams(idSchema), validateBody(employeeSchema.partial().extend({ status: z.number().int().min(1).max(2).optional(), isActive: z.boolean().optional() })), ctrl.employeeUpdate)
// 社保公积金费率配置
router.get('/social-rates',    requirePermission(PERMISSIONS.ACCOUNTING_LEDGER_VIEW), ctrl.socialRatesGet)
router.put('/social-rates',    requirePermission(PERMISSIONS.ACCOUNTING_VOUCHER_MANAGE), validateBody(socialRatesSchema), ctrl.socialRatesSave)
// 工资单
router.get('/payrolls',        requirePermission(PERMISSIONS.ACCOUNTING_LEDGER_VIEW), ctrl.payrollList)
router.post('/payrolls',       requirePermission(PERMISSIONS.ACCOUNTING_VOUCHER_MANAGE), validateBody(payrollSchema), ctrl.payrollCreate)
router.get('/payrolls/:id', requirePermission(PERMISSIONS.ACCOUNTING_LEDGER_VIEW), validateParams(idSchema), ctrl.payrollGet)
router.patch('/payrolls/:id/lines/:lineId', requirePermission(PERMISSIONS.ACCOUNTING_VOUCHER_MANAGE), validateParams(lineIdSchema), validateBody(lineSchema), ctrl.payrollLineUpdate)
router.put('/payrolls/:id/lines', requirePermission(PERMISSIONS.ACCOUNTING_VOUCHER_MANAGE), validateParams(idSchema), validateBody(batchLinesSchema), ctrl.payrollLinesBatchUpdate)
router.post('/payrolls/:id/calculate', requirePermission(PERMISSIONS.ACCOUNTING_VOUCHER_MANAGE), validateParams(idSchema), ctrl.payrollCalculate)
router.post('/payrolls/:id/accrue', requirePermission(PERMISSIONS.ACCOUNTING_VOUCHER_MANAGE), validateParams(idSchema), ctrl.payrollAccrue)
router.post('/payrolls/:id/pay', requirePermission(PERMISSIONS.ACCOUNTING_VOUCHER_MANAGE), validateParams(idSchema), validateBody(paySchema), ctrl.payrollPay)

module.exports = router
