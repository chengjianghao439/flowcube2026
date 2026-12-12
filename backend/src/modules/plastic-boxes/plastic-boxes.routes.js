const { Router } = require('express')
const { z } = require('zod')
const { validateBody } = require('../../utils/route')
const ctrl = require('./plastic-boxes.controller')
const { authMiddleware, requirePermission, requireAnyPermission, requirePdaExecution } = require('../../middleware/auth')
const { pdaOnly } = require('../../middleware/pdaOnly')
const { pdaSessionRequired, pdaSessionOptional } = require('../../middleware/pdaSession')
const { PERMISSIONS } = require('../../constants/permissions')

const router = Router()
router.use(authMiddleware)

router.get('/',            requirePermission(PERMISSIONS.INVENTORY_VIEW), ctrl.list)
router.get('/replenish-alerts', pdaSessionOptional(), requireAnyPermission([PERMISSIONS.INVENTORY_VIEW, PERMISSIONS.INVENTORY_CONTAINER_SPLIT]), ctrl.replenishAlerts)
router.post('/',           requirePermission(PERMISSIONS.INVENTORY_CONTAINER_SPLIT), validateBody(z.object({
  productId: z.number().int().positive(),
  warehouseId: z.number().int().positive(),
  locationId: z.number().int().positive().nullable().optional(),
  remark: z.string().max(500).optional(),
})), ctrl.create)
router.get('/:id',         requirePermission(PERMISSIONS.INVENTORY_VIEW), ctrl.detail)
router.get('/:id/movements', requirePermission(PERMISSIONS.INVENTORY_VIEW), ctrl.movements)
// 来源贡献：本盒各来源容器及贡献量（只读，与库位/货架标签同口径用查看权限）
router.get('/:id/sources', requirePermission(PERMISSIONS.INVENTORY_VIEW), ctrl.sources)
// 放货：来源整件全部倒入本盒（仅允许有效绑定的 PDA 扫码执行，不许 ERP 直接变更实物容器）
router.post('/:id/fill', requirePdaExecution(PERMISSIONS.INVENTORY_CONTAINER_SPLIT), pdaOnly, pdaSessionRequired(), validateBody(z.object({
  sourceContainerId: z.number().int().positive('来源库存条码无效'),
  // 并发快照守卫：与提交时读到的来源实存不一致则要求重扫
  expectedSourceQty: z.number().positive().optional(),
})), ctrl.fill)
// 还原整件：仅允许有效绑定的 PDA 扫码执行，由现场确认后生成待确认整件新码
router.post('/:id/repack', requirePdaExecution(PERMISSIONS.INVENTORY_CONTAINER_SPLIT), pdaOnly, pdaSessionRequired(), validateBody(z.object({
  perBoxQty: z.number().positive('每箱数量须大于 0').optional(),
  boxCount:  z.number().int().positive('箱数须为正整数').max(100, '一次最多还原 100 箱').optional(),
  items:     z.array(z.number().positive('每箱数量须大于 0')).max(100, '一次最多还原 100 箱').optional(),
})), ctrl.repack)
// 重复打印散件盒条码：只读业务（入队打印、不改库存），与库位/货架标签同口径用查看权限
router.post('/:id/print-label', requirePermission(PERMISSIONS.INVENTORY_VIEW), ctrl.printLabel)
router.delete('/:id',      requirePermission(PERMISSIONS.INVENTORY_CONTAINER_SPLIT), ctrl.remove)

module.exports = router
