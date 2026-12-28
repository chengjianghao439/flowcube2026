const { Router } = require('express')
const { z } = require('zod')
const ctrl = require('./purchase.controller')
const { authMiddleware, requirePermission } = require('../../middleware/auth')
const { PERMISSIONS } = require('../../constants/permissions')
const { validateBody, validatePositiveIntParam } = require('../../utils/route')
const router = Router()
const checkId = validatePositiveIntParam('id', '采购单编号')
const itemSchema = z.object({
  productId:z.number().int().positive(),
  productCode:z.string().max(50,'商品编码过长'),
  productName:z.string().max(150,'商品名称过长'),
  unit:z.string().max(20,'单位过长'),
  // 录入单位（文档03 Phase2）：缺省=基本单位 unit；quantity/unitPrice 视作该录入单位下的量/价，后端折算落基本单位
  entryUnit:z.string().max(20,'单位过长').optional().nullable(),
  articleNumber:z.string().max(50,'货号过长').optional().nullable(),
  spec:z.string().max(100,'型号过长').optional().nullable(),
  color:z.string().max(30,'颜色过长').optional().nullable(),
  quantity:z.number().finite('采购数量无效').positive('数量必须大于0'),
  unitPrice:z.number().nonnegative(),
  remark:z.string().max(200,'备注过长').optional(),
})
const demandLinkSchema = z.object({
  saleOrderId: z.number().int().positive(),
  saleOrderItemId: z.number().int().positive().optional().nullable(),
  productId: z.number().int().positive(),
  warehouseId: z.number().int().positive(),
  demandQty: z.number().finite().positive(),
})
const createSchema = z.object({
  supplierId: z.number().int().positive('请选择供应商'),
  supplierName: z.string(),
  warehouseId: z.number().int().positive('请选择仓库'),
  warehouseName: z.string(),
  expectedDate: z.string().optional(),
  taxIncluded: z.boolean().optional(),
  taxRate: z.number().min(0, '进项税率不能为负').max(1, '进项税率须在 0 到 1 之间').optional(),
  remark: z.string().optional(),
  demandLinks: z.array(demandLinkSchema).max(200).optional(),
  items: z.array(itemSchema).min(1, '至少添加一条明细'),
})
const updateSchema = createSchema.extend({
  expectedEditFingerprint: z.string().regex(/^[a-f0-9]{64}$/, '采购单版本无效，请重新读取').optional(),
})
router.use(authMiddleware)
router.get('/',             requirePermission(PERMISSIONS.PURCHASE_ORDER_VIEW), ctrl.list)
router.get('/supplier-price-history', requirePermission(PERMISSIONS.PURCHASE_ORDER_VIEW), ctrl.supplierPriceHistory)
router.get('/:id',          requirePermission(PERMISSIONS.PURCHASE_ORDER_VIEW), checkId, ctrl.detail)
router.post('/',            requirePermission(PERMISSIONS.PURCHASE_ORDER_CREATE), validateBody(createSchema), ctrl.create)
router.put('/:id',          requirePermission(PERMISSIONS.PURCHASE_ORDER_CREATE), checkId, validateBody(updateSchema), ctrl.update)
router.post('/:id/confirm', requirePermission(PERMISSIONS.PURCHASE_ORDER_CONFIRM), checkId, ctrl.confirm)
router.post('/:id/withdraw-confirm', requirePermission(PERMISSIONS.PURCHASE_ORDER_CONFIRM), checkId, ctrl.withdrawConfirm)
// 采购审批（审计 4.7）：审批是内控点，需 purchase.order.approve 权限（默认只有超管有）
router.post('/:id/approve', requirePermission(PERMISSIONS.PURCHASE_ORDER_APPROVE), checkId, ctrl.approve)
router.post('/:id/reject', requirePermission(PERMISSIONS.PURCHASE_ORDER_APPROVE), checkId, ctrl.reject)
router.post('/:id/cancel',  requirePermission(PERMISSIONS.PURCHASE_ORDER_CANCEL), checkId, ctrl.cancel)
const expectedDateSchema = z.object({
  expectedDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '预计到货日格式须为 YYYY-MM-DD').nullable(),
  reason: z.string().max(200, '改期原因过长').optional(),
})
router.patch('/:id/expected-date', requirePermission(PERMISSIONS.PURCHASE_ORDER_CONFIRM), checkId, validateBody(expectedDateSchema), ctrl.updateExpectedDate)
router.post('/:id/close',   requirePermission(PERMISSIONS.PURCHASE_ORDER_CONFIRM), checkId, ctrl.close)
module.exports = router
