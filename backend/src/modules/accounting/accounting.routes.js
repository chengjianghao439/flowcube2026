/**
 * 轻量开票/收票跟踪路由（挂载点 /api/accounting，原会计总账/凭证/结账/税务/多账套已退役）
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
router.use(companyScope)

// ── 发票 /api/accounting/invoices ──────────────────────────────────────
const invoices = Router()
const invoiceAllocationItem = z.object({
  sourceType: z.enum(['purchase_order', 'sale_order', 'expense', 'freight']).optional(),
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
  sourceType:     z.enum(['purchase_order', 'sale_order', 'expense', 'freight']).optional().nullable(),
  sourceId:       z.number().int().positive().optional().nullable(),
  sourceNo:       z.string().max(40).optional().nullable(),
  allocations:    z.array(invoiceAllocationItem).max(100).optional(),
  remark:         z.string().max(300).optional().nullable(),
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
})), ctrl.invoiceStatus)
invoices.delete('/:id',     requirePermission(PERMISSIONS.INVOICE_MANAGE), ctrl.invoiceRemove)
router.use('/invoices', invoices)

module.exports = router
