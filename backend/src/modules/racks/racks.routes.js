const { Router } = require('express')
const { z } = require('zod')
const ctrl = require('./racks.controller')
const { authMiddleware, requirePermission, requireAnyPermission, requireAnyPdaExecution } = require('../../middleware/auth')
const { pdaOnly } = require('../../middleware/pdaOnly')
const { pdaSessionRequired, pdaSessionOptional } = require('../../middleware/pdaSession')
const { PERMISSIONS } = require('../../constants/permissions')
const { validateBody, validatePositiveIntParam } = require('../../utils/route')

const router = Router()
router.use(authMiddleware)

const BINDING_VIEW_PERMS = [PERMISSIONS.RACK_VIEW, PERMISSIONS.LOCATION_VIEW, PERMISSIONS.INVENTORY_VIEW]
const BINDING_WRITE_PERMS = [PERMISSIONS.RACK_UPDATE, PERMISSIONS.LOCATION_UPDATE, PERMISSIONS.INVENTORY_CONTAINER_MOVE]

router.get('/areas', pdaSessionOptional(), requireAnyPermission([PERMISSIONS.RACK_VIEW, PERMISSIONS.PRINT_PRINTER_VIEW]), ctrl.areas)
router.post('/areas', pdaSessionOptional(), requirePermission(PERMISSIONS.RACK_UPDATE), validateBody(z.object({
  warehouseId: z.number().int().positive(), name: z.string().trim().min(1).max(20),
  status: z.union([z.literal(0), z.literal(1)]), id: z.number().int().positive().optional(),
}).strict()), ctrl.saveArea)

router.get('/active', pdaSessionOptional(), requirePermission(PERMISSIONS.RACK_VIEW), ctrl.listActive)
router.get('/bindings/resolve-target',
  pdaSessionOptional(),
  requireAnyPermission(BINDING_VIEW_PERMS),
  ctrl.resolveBindingTarget,
)
router.get('/bindings',
  pdaSessionOptional(),
  requireAnyPermission(BINDING_VIEW_PERMS),
  ctrl.listBindings,
)
router.post('/bindings',
  requireAnyPdaExecution(BINDING_WRITE_PERMS),
  pdaOnly,
  pdaSessionRequired(),
  validateBody(z.object({
    rackId: z.number().int().positive('请选择有效货架'),
    locationId: z.number().int().positive('库位 ID 无效').nullable().optional(),
    productId: z.number().int().positive('商品 ID 无效').optional(),
    scanCode: z.string().trim().min(1, '请扫描商品条码或库存箱码').max(120).optional(),
    setAsPrimary: z.boolean().optional(),
  }).refine(
    (d) => d.productId != null || (typeof d.scanCode === 'string' && d.scanCode.length > 0),
    { message: '请提供商品 ID 或扫描商品条码/库存箱码' },
  )),
  ctrl.createBinding,
)
router.patch('/bindings/:bindingId/primary',
  requireAnyPdaExecution(BINDING_WRITE_PERMS),
  pdaOnly,
  pdaSessionRequired(),
  validatePositiveIntParam('bindingId', '绑定记录编号'),
  ctrl.setPrimaryBinding,
)
router.delete('/bindings/:bindingId',
  requireAnyPdaExecution(BINDING_WRITE_PERMS),
  pdaOnly,
  pdaSessionRequired(),
  validatePositiveIntParam('bindingId', '绑定记录编号'),
  ctrl.deleteBinding,
)
router.get('/',       pdaSessionOptional(), requirePermission(PERMISSIONS.RACK_VIEW), ctrl.list)
router.post('/scan-hint',
  pdaSessionOptional(),
  requirePermission(PERMISSIONS.RACK_VIEW),
  validateBody(z.object({
    warehouseId:   z.number().int().positive('请选择仓库'),
    rackCode:      z.string().min(1, '请填写货架编码'),
    scanRaw:       z.string().min(1, '请扫描或输入条码'),
    excludeRackId: z.number().int().positive().optional(),
  })),
  ctrl.scanHint,
)
router.get('/:id',    pdaSessionOptional(), requirePermission(PERMISSIONS.RACK_VIEW), validatePositiveIntParam('id', '货架编号'), ctrl.detail)
router.post('/',      pdaSessionOptional(), requirePermission(PERMISSIONS.RACK_CREATE), ctrl.create)
router.put('/:id',    pdaSessionOptional(), requirePermission(PERMISSIONS.RACK_UPDATE), validatePositiveIntParam('id', '货架编号'), ctrl.update)
router.delete('/:id', pdaSessionOptional(), requirePermission(PERMISSIONS.RACK_DELETE), validatePositiveIntParam('id', '货架编号'), ctrl.remove)
router.post('/:id/print-label', pdaSessionOptional(), requirePermission(PERMISSIONS.RACK_PRINT_LABEL), validatePositiveIntParam('id', '货架编号'), ctrl.printLabel)

module.exports = router
