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
    lineId: z.number().int().positive().safe(),
    gross: lineSchema.shape.gross,
  })).min(1),
})
const paySchema = z.object({
  paidDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  accountId: z.coerce.number().int().positive('请选择发放工资的资金账户'),
})
const socialRateValues = z.object({
  year: z.string().regex(/^\d{4}$/, '年度格式应为 YYYY'),
  socialCompanyRate: z.number().min(0).max(1),
  socialPersonalRate: z.number().min(0).max(1),
  fundCompanyRate: z.number().min(0).max(1),
  fundPersonalRate: z.number().min(0).max(1),
  baseMin: z.number().min(0),
  baseMax: z.number().min(0),
})
// 数字序列化无法完整覆盖 DECIMAL(16,2)，只在带版本的新请求中接收固定两位的十进制原文。
const exactBase = z.union([
  z.number().min(0).refine(n => /^\d{1,14}(?:\.\d{1,2})?$/.test(String(n))),
  z.string().regex(/^(?:0|[1-9]\d{0,13})\.\d{2}$/),
])
const rateUpdateValues = socialRateValues.extend({ baseMin: exactBase, baseMax: exactBase }).strict()
// 旧服务会剥掉平铺请求中的额外字段。新页使用独立外层，不能被当作旧版首次录入。
const socialRatesSchema = z.union([
  z.strictObject({ values: rateUpdateValues, expectedRevision: z.string().regex(/^[0-9a-f]{64}$/) }),
  socialRateValues.extend({ values: z.never().optional(), expectedRevision: z.never().optional() }),
])

router.use(authMiddleware)
router.use(companyScope)
// 员工
router.get('/employees',       requirePermission(PERMISSIONS.HR_PAYROLL_VIEW), ctrl.employeeList)
router.post('/employees',      requirePermission(PERMISSIONS.HR_PAYROLL_MANAGE), validateBody(employeeSchema), ctrl.employeeCreate)
router.put('/employees/:id',   requirePermission(PERMISSIONS.HR_PAYROLL_MANAGE), validateParams(idSchema), validateBody(employeeSchema.partial().extend({ status: z.number().int().min(1).max(2).optional(), isActive: z.boolean().optional() })), ctrl.employeeUpdate)
// 社保公积金费率配置
router.get('/social-rates',    requirePermission(PERMISSIONS.HR_PAYROLL_VIEW), ctrl.socialRatesGet)
router.put('/social-rates',    requirePermission(PERMISSIONS.HR_PAYROLL_MANAGE), validateBody(socialRatesSchema), ctrl.socialRatesSave)
// 工资单
router.get('/payrolls',        requirePermission(PERMISSIONS.HR_PAYROLL_VIEW), ctrl.payrollList)
router.post('/payrolls',       requirePermission(PERMISSIONS.HR_PAYROLL_MANAGE), validateBody(payrollSchema), ctrl.payrollCreate)
router.get('/payrolls/:id', requirePermission(PERMISSIONS.HR_PAYROLL_VIEW), validateParams(idSchema), ctrl.payrollGet)
router.patch('/payrolls/:id/lines/:lineId', requirePermission(PERMISSIONS.HR_PAYROLL_MANAGE), validateParams(lineIdSchema), validateBody(lineSchema), ctrl.payrollLineUpdate)
router.put('/payrolls/:id/lines', requirePermission(PERMISSIONS.HR_PAYROLL_MANAGE), validateParams(idSchema), validateBody(batchLinesSchema), ctrl.payrollLinesBatchUpdate)
router.post('/payrolls/:id/calculate', requirePermission(PERMISSIONS.HR_PAYROLL_MANAGE), validateParams(idSchema), ctrl.payrollCalculate)
router.post('/payrolls/:id/accrue', requirePermission(PERMISSIONS.HR_PAYROLL_MANAGE), validateParams(idSchema), ctrl.payrollAccrue)
router.post('/payrolls/:id/pay', requirePermission(PERMISSIONS.HR_PAYROLL_MANAGE), validateParams(idSchema), validateBody(paySchema), ctrl.payrollPay)

module.exports = router
