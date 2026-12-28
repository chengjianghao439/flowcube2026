const { Router } = require('express')
const ctrl = require('./return-tasks.controller')
const { authMiddleware, requirePermission, requireAnyPermission, requirePdaExecution } = require('../../middleware/auth')
const { PERMISSIONS } = require('../../constants/permissions')
const { pdaSessionRequired, pdaSessionOptional } = require('../../middleware/pdaSession')
const { pdaOnly } = require('../../middleware/pdaOnly')
const { z } = require('zod')
const { validateBody, validateParams, validateQuery } = require('../../utils/route')

const router = Router()
router.use(authMiddleware)

const zReceive = z.object({
  productId: z.number().int().positive('productId 必填'),
  qty: z.number().positive('收货数量必须大于 0').optional(),
  packages: z.array(z.object({
    qty: z.number().positive('数量必须大于 0'),
  }).passthrough()).nonempty('至少一箱').max(100, '单次最多录入 100 箱').optional(),
  confirmDuplicate: z.boolean().optional(),
}).refine(v => v.qty != null || (Array.isArray(v.packages) && v.packages.length > 0), {
  message: '请填写收货数量',
})
const zCheck = z.object({
  productId: z.number().int().positive('productId 必填'),
  passedQty: z.number().nonnegative('合格数量不能为负').optional(),
  passedPackages: z.array(z.object({
    qty: z.number().positive('每箱数量必须大于 0'),
  }).passthrough()).max(100, '单次最多录入 100 箱').optional(),
  rejectedQty: z.number().nonnegative('不合格数量不能为负').optional(),
  confirmDuplicate: z.boolean().optional(),
})
const zPutaway = z.object({
  containerId: z.number().int().positive('containerId 必填'),
  locationId: z.number().int().positive('locationId 必填'),
  deviatedFromSuggestion: z.boolean().optional(),
  suggestedLocationCode: z.string().trim().max(64).optional(),
})

// PDA 列表
router.get('/pda',
  pdaSessionRequired(),
  requirePermission(PERMISSIONS.RETURN_ORDER_VIEW),
  ctrl.pdaList,
)

// 详情
router.get('/:id',
  pdaSessionOptional(),
  requirePermission(PERMISSIONS.RETURN_ORDER_VIEW),
  ctrl.detail,
)

// 提交到 PDA（ERP 端）
router.post('/:id/submit',
  requirePermission(PERMISSIONS.RETURN_ORDER_CONFIRM),
  ctrl.submit,
)

// PDA 收货
router.post('/:id/receive',
  pdaSessionRequired(),
  requirePdaExecution(PERMISSIONS.RETURN_ORDER_EXECUTE),
  pdaOnly,
  validateBody(zReceive),
  ctrl.receive,
)

// PDA 质检
router.post('/:id/check',
  pdaSessionRequired(),
  requirePdaExecution(PERMISSIONS.RETURN_ORDER_EXECUTE),
  pdaOnly,
  validateBody(zCheck),
  ctrl.check,
)

// PDA 扫码查询使用退货执行权限，避免依赖 ERP 库存/库位管理权限。
const zLookupParams = z.object({ id: z.coerce.number().int().positive() })
const zLookupQuery = z.object({ barcode: z.string().trim().min(1).max(100) })
router.get('/:id/scan-product',
  pdaSessionRequired(),
  requirePermission(PERMISSIONS.RETURN_ORDER_VIEW),
  requirePdaExecution(PERMISSIONS.RETURN_ORDER_EXECUTE),
  pdaOnly,
  validateParams(zLookupParams),
  validateQuery(zLookupQuery.extend({ phase: z.enum(['receive', 'check']) })),
  ctrl.scanProduct,
)
router.get('/:id/putaway-container',
  pdaSessionRequired(),
  requirePermission(PERMISSIONS.RETURN_ORDER_EXECUTE),
  pdaOnly,
  validateParams(zLookupParams),
  validateQuery(zLookupQuery),
  ctrl.putawayContainer,
)
router.get('/:id/putaway-location',
  pdaSessionRequired(),
  requirePermission(PERMISSIONS.RETURN_ORDER_EXECUTE),
  pdaOnly,
  validateParams(zLookupParams),
  validateQuery(zLookupQuery),
  ctrl.putawayLocation,
)
router.get('/:id/putaway-suggestion',
  pdaSessionOptional(),
  requireAnyPermission([PERMISSIONS.RETURN_ORDER_VIEW, PERMISSIONS.RETURN_ORDER_EXECUTE]),
  validateParams(zLookupParams),
  validateQuery(z.object({ containerId: z.coerce.number().int().positive() })),
  ctrl.putawaySuggestion,
)

// PDA 上架
router.post('/:id/putaway',
  pdaSessionRequired(),
  requirePdaExecution(PERMISSIONS.RETURN_ORDER_EXECUTE),
  pdaOnly,
  validateBody(zPutaway),
  ctrl.putaway,
)

// 取消
router.post('/:id/cancel',
  requirePermission(PERMISSIONS.RETURN_ORDER_CANCEL),
  ctrl.cancel,
)

module.exports = router
