const { Router } = require('express')
const { z } = require('zod')
const ctrl = require('./stock-outbound.controller')
const { authMiddleware, requirePermission, requireAnyPermission, requirePdaExecution } = require('../../middleware/auth')
const { pdaOnly } = require('../../middleware/pdaOnly')
const { pdaSessionRequired, pdaSessionOptional } = require('../../middleware/pdaSession')
const { PERMISSIONS } = require('../../constants/permissions')
const { validateBody, validatePositiveIntParam } = require('../../utils/route')
const { MAX_OUTBOUND_SCANS } = require('../warehouse-tasks/outbound-scan-intent')

const router = Router()
router.use(authMiddleware)

const createSchema = z.object({
  warehouseId: z.number().int().positive('请选择出库仓库'),
  reasonType: z.enum(['sample', 'internal_use', 'damage', 'other']).optional().default('other'),
  remark: z.string().max(500).optional().nullable(),
  submit: z.boolean().optional().default(true),
  items: z.array(z.object({
    productId: z.number().int().positive('请选择商品'),
    quantity: z.number().positive('出库数量必须大于 0'),
    supplierId: z.number().int().positive().optional().nullable(),
    unitPrice: z.number().nonnegative().optional().nullable(),
    remark: z.string().max(300).optional().nullable(),
  })).min(1, '至少添加一条出库商品'),
})

const executeSchema = z.object({
  scans: z.array(z.object({
    itemId: z.number().int().positive('明细 ID 无效'),
    containerId: z.number().int().positive('来源箱码无效'),
    qty: z.number().positive('扣减数量必须大于 0'),
  })).min(1, '请至少扫描 1 个来源库存条码').max(MAX_OUTBOUND_SCANS, `单次最多提交 ${MAX_OUTBOUND_SCANS} 条扫码记录`),
})

router.get('/', requirePermission(PERMISSIONS.INVENTORY_VIEW), pdaSessionOptional(), ctrl.list)
router.get('/pending', pdaSessionOptional(), requireAnyPermission([PERMISSIONS.INVENTORY_VIEW, PERMISSIONS.STOCK_OUTBOUND_EXECUTE]), ctrl.pending)
router.get('/:id', pdaSessionOptional(), requireAnyPermission([PERMISSIONS.INVENTORY_VIEW, PERMISSIONS.STOCK_OUTBOUND_EXECUTE]), validatePositiveIntParam('id', '申请单编号'), ctrl.detail)
router.post('/', requirePermission(PERMISSIONS.INVENTORY_ADJUST), pdaSessionOptional(), validateBody(createSchema), ctrl.create)
router.post('/:id/submit', requirePermission(PERMISSIONS.INVENTORY_ADJUST), pdaSessionOptional(), validatePositiveIntParam('id', '申请单编号'), ctrl.submit)
router.post('/:id/cancel', requirePermission(PERMISSIONS.INVENTORY_ADJUST), pdaSessionOptional(), validatePositiveIntParam('id', '申请单编号'), ctrl.cancel)
router.post('/:id/execute', requirePdaExecution(PERMISSIONS.STOCK_OUTBOUND_EXECUTE), pdaOnly, pdaSessionRequired(), validatePositiveIntParam('id', '申请单编号'), validateBody(executeSchema), ctrl.execute)

module.exports = router
