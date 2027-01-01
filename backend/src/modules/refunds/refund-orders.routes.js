const { Router } = require('express')
const { z } = require('zod')
const ctrl = require('./refund-orders.controller')
const { authMiddleware, requirePermission } = require('../../middleware/auth')
const { PERMISSIONS } = require('../../constants/permissions')
const { validateBody, validatePositiveIntParam } = require('../../utils/route')

const router = Router()

const checkId = validatePositiveIntParam('id', '退款单编号')
const refundDate = z.iso.date('请填写有效的退款日期（YYYY-MM-DD）').refine(day => day >= '1000-01-01', '退款日期超出范围')
const safeId = z.number().int().positive().safe()
const safeCents = z.number().int().nonnegative().safe()
const expectedPreview = z.object({
  refundNo: z.string().min(1).max(30), saleOrderNo: z.string().min(1).max(30),
  saleOrderId: safeId, paymentRecordId: safeId, accountId: safeId,
  effectiveDate: refundDate, amountCents: safeCents.positive(),
  totalCents: safeCents, paidCents: safeCents, balanceCents: safeCents,
  statement: z.object({ id: safeId, no: z.string().min(1).max(30),
    totalCents: safeCents, paidCents: safeCents, balanceCents: safeCents, status: z.number().int().min(1).max(3) }).strict().nullable(),
}).strict()

const createSchema = z.object({
  saleOrderId: z.number().int().positive().optional().nullable(),
  saleOrderNo: z.string().min(1).max(30).optional().nullable(),
  amount: z.number().positive('退款金额必须大于 0'),
  accountId: z.number().int().positive('请选择退款资金账户'),
  refundDate: refundDate.optional().nullable(),
  remark: z.string().max(500).optional().nullable(),
}).refine(d => (d.saleOrderId || d.saleOrderNo), { message: '请选择关联销售单', path: ['saleOrderNo'] })

router.use(authMiddleware)
router.get('/',         requirePermission(PERMISSIONS.REFUND_ORDER_VIEW), ctrl.list)
router.get('/:id',      requirePermission(PERMISSIONS.REFUND_ORDER_VIEW), checkId, ctrl.detail)
router.post('/',        requirePermission(PERMISSIONS.REFUND_ORDER_CREATE), validateBody(createSchema), ctrl.create)
router.post('/:id/submit',  requirePermission(PERMISSIONS.REFUND_ORDER_CREATE), checkId, ctrl.submit)
router.post('/:id/execute', requirePermission(PERMISSIONS.REFUND_ORDER_EXECUTE), checkId,
  validateBody(z.object({
    expectedPreview: expectedPreview.optional(),
    expectedVersion: z.string().regex(/^[a-f0-9]{64}$/, '退款确认版本无效，请刷新原单').optional(),
  })), ctrl.execute)
router.post('/:id/cancel',  requirePermission(PERMISSIONS.REFUND_ORDER_CREATE), checkId, ctrl.cancel)

module.exports = router
