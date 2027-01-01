const { Router } = require('express')
const { z } = require('zod')
const ctrl = require('./inventory.controller')
const { authMiddleware, requirePermission, requireAnyPermission, requirePdaExecution } = require('../../middleware/auth')
const { pdaOnly } = require('../../middleware/pdaOnly')
const { pdaSessionRequired, pdaSessionOptional } = require('../../middleware/pdaSession')
const { PERMISSIONS } = require('../../constants/permissions')
const { hasTooManyDecimals } = require('../../utils/qtyPrecision')
const { validateBody, validatePositiveIntParam } = require('../../utils/route')

const router = Router()
const containerId = validatePositiveIntParam('id', '库存条码编号')

const changeSchema = z.object({
  productId:   z.number().int().positive('请选择商品'),
  warehouseId: z.number().int().positive('请选择仓库'),
  quantity:    z.number().positive('数量必须大于0'),
  supplierId:  z.number().int().positive().optional().nullable(),
  unitPrice:   z.number().nonnegative().optional().nullable(),
  remark:      z.string().max(500).optional(),
})

const adjustSchema = z.object({
  productId:   z.number().int().positive('请选择商品'),
  warehouseId: z.number().int().positive('请选择仓库'),
  quantity:    z.number().nonnegative('调整数量不能为负'),
  remark:      z.string().max(500).optional(),
})

const policiesSchema = z.object({
  items: z.array(z.object({
    productId:    z.number().int().positive('productId 无效'),
    warehouseId:  z.number().int().min(0, 'warehouseId 无效'),   // 0=通用默认
    safetyStock:  z.number().nonnegative().optional(),
    reorderPoint: z.number().nonnegative().optional(),
    targetStock:  z.number().nonnegative().nullable().optional(),
  })).min(1, '至少提交一条补货策略'),
})

router.use(authMiddleware)
router.get('/check-consistency',      requirePermission(PERMISSIONS.INVENTORY_TRACE_VIEW), pdaSessionOptional(), ctrl.checkConsistency)
// 修复缓存漂移是**写操作**（重算 inventory_stock.quantity 与预占账），必须挂写语义权限；
// 此前错挂 INVENTORY_TRACE_VIEW（只读追踪），等于让只读账号能重算库存缓存（2026-09-18 审计 P1）。
router.post('/resync-stock',          requirePermission(PERMISSIONS.INVENTORY_ADJUST), pdaSessionOptional(), ctrl.resyncStock)
router.get('/trace/:productId',       requirePermission(PERMISSIONS.INVENTORY_TRACE_VIEW), pdaSessionOptional(), validatePositiveIntParam('productId', '商品编号'), ctrl.trace)
router.get('/overview',                requirePermission(PERMISSIONS.INVENTORY_VIEW), pdaSessionOptional(), ctrl.overview)
router.get('/reservations',            requirePermission(PERMISSIONS.INVENTORY_VIEW), pdaSessionOptional(), ctrl.reservations)
router.get('/replenishment',           requireAnyPermission([PERMISSIONS.REPORT_VIEW, PERMISSIONS.PROCUREMENT_PLAN_VIEW]), pdaSessionOptional(), ctrl.replenishment)
router.get('/stock-policies',          requirePermission(PERMISSIONS.INVENTORY_VIEW), pdaSessionOptional(), ctrl.stockPolicies)
router.put('/stock-policies',          requirePermission(PERMISSIONS.INVENTORY_ADJUST), pdaSessionOptional(), validateBody(policiesSchema), ctrl.saveStockPolicies)
router.get('/aging',                   requirePermission(PERMISSIONS.REPORT_VIEW), pdaSessionOptional(), ctrl.inventoryAging)
router.get('/procurement-plan',        requirePermission(PERMISSIONS.REPORT_VIEW), pdaSessionOptional(), ctrl.procurementPlan)
router.get('/containers',              requirePermission(PERMISSIONS.INVENTORY_VIEW), pdaSessionOptional(), ctrl.containers)
router.get('/containers/barcode/:bc',  pdaSessionOptional(), requireAnyPermission([
  PERMISSIONS.INVENTORY_VIEW,
  PERMISSIONS.INVENTORY_CONTAINER_MOVE,
  PERMISSIONS.INVENTORY_CONTAINER_SPLIT,
  PERMISSIONS.STOCKCHECK_VIEW,
  PERMISSIONS.INBOUND_PUTAWAY_EXECUTE,
  PERMISSIONS.WAREHOUSE_TASK_PICK,
  PERMISSIONS.TRANSFER_ORDER_EXECUTE,
]), ctrl.containerByBarcode)
router.get('/product-by-barcode/:bc',  pdaSessionOptional(), requireAnyPermission([PERMISSIONS.INVENTORY_VIEW, PERMISSIONS.INVENTORY_CONTAINER_MOVE]), ctrl.productByBarcode)
// PDA 只读库存查询（按条码 / 按商品×仓库），复用 INVENTORY_VIEW，经 scopeFilter 做仓库数据权限过滤
router.get('/query-by-barcode',        pdaSessionOptional(), requirePermission(PERMISSIONS.INVENTORY_VIEW), ctrl.queryByBarcode)
router.get('/query-by-location',       pdaSessionOptional(), requirePermission(PERMISSIONS.INVENTORY_VIEW), ctrl.queryByLocation)
router.get('/query-by-rack',           pdaSessionOptional(), requirePermission(PERMISSIONS.INVENTORY_VIEW), ctrl.queryByRack)
router.get('/query-by-product',        pdaSessionOptional(), requirePermission(PERMISSIONS.INVENTORY_VIEW), ctrl.queryByProduct)
router.get('/containers/:id/logs',     requirePermission(PERMISSIONS.INVENTORY_VIEW), pdaSessionOptional(), containerId, ctrl.containerLogs)
router.get('/stock',                   requirePermission(PERMISSIONS.INVENTORY_VIEW), pdaSessionOptional(), ctrl.stock)
router.get('/logs',                    requirePermission(PERMISSIONS.INVENTORY_VIEW), pdaSessionOptional(), ctrl.logs)
router.post('/inbound',     requirePermission(PERMISSIONS.INVENTORY_ADJUST), validateBody(changeSchema), ctrl.inbound)
router.post('/outbound',    requirePermission(PERMISSIONS.INVENTORY_ADJUST), validateBody(changeSchema), ctrl.outbound)
router.post('/adjust',      requirePermission(PERMISSIONS.INVENTORY_ADJUST), validateBody(adjustSchema), ctrl.adjust)
router.put('/containers/:containerId/location',
  requirePdaExecution(PERMISSIONS.INVENTORY_CONTAINER_MOVE),
  pdaOnly,
  pdaSessionRequired(),
  validatePositiveIntParam('containerId', '库存条码编号'),
  validateBody(z.object({ locationId: z.number().int().positive('locationId 必须为正整数') })),
  ctrl.assignContainerLocation
)
router.post('/containers/batch-move',
  requirePdaExecution(PERMISSIONS.INVENTORY_CONTAINER_MOVE),
  pdaOnly,
  pdaSessionRequired(),
  validateBody(z.object({
    containerIds: z.array(z.number().int().positive('库存条码 ID 须为正整数')).min(1, '请至少扫描 1 个库存条码').max(100, '单次最多移动 100 箱'),
    locationId: z.number().int().positive('目标库位 ID 须为正整数'),
    productId: z.number().int().positive('商品 ID 须为正整数').optional(),
  })),
  ctrl.batchMoveContainers,
)
router.post('/containers/:id/split',
  requirePdaExecution(PERMISSIONS.INVENTORY_CONTAINER_SPLIT),
  pdaOnly,
  pdaSessionRequired(),
  containerId,
  validateBody(z.object({
    qty: z.number().positive('拆分数量须大于 0'),
    remark: z.string().max(500).optional(),
    printLabel: z.boolean().optional(),
    targetContainerId: z.number().int().positive().optional(),
  })),
  ctrl.splitContainer,
)
router.post('/containers/:id/split-cases',
  requirePdaExecution(PERMISSIONS.INVENTORY_CONTAINER_SPLIT),
  pdaOnly,
  pdaSessionRequired(),
  containerId,
  validateBody(z.object({
    perBoxQty: z.number().positive('每箱数量须大于 0').optional(),
    boxCount: z.number().int().min(1, '箱数须为正整数').max(100, '单次最多拆 100 箱').optional(),
    items: z.array(z.number().positive('每箱数量须大于 0')).min(1, '请填写至少 1 箱').max(100, '单次最多拆 100 箱').optional(),
    remark: z.string().max(500).optional(),
    printLabel: z.boolean().optional(),
  }).refine(
    (d) => (Array.isArray(d.items) && d.items.length > 0) || (d.perBoxQty != null && d.boxCount != null),
    { message: '请填写每箱数量与箱数，或填写逐箱数量清单' },
  )),
  ctrl.splitContainerToCases,
)
router.post('/containers/merge-cases',
  requirePdaExecution(PERMISSIONS.INVENTORY_CONTAINER_SPLIT),
  pdaOnly,
  pdaSessionRequired(),
  validateBody(z.object({
    sourceContainerIds: z.array(z.number().int().positive('库存条码 ID 须为正整数')).min(2, '请至少扫描 2 个待合并的整件条码').max(50, '单次最多合并 50 箱'),
    locationId: z.number().int().positive('库位 ID 须为正整数').nullable().optional(),
    remark: z.string().max(500).optional(),
    printLabel: z.boolean().optional(),
  })),
  ctrl.mergeContainersToCases,
)
router.get('/containers/pending-confirm',
  pdaSessionOptional(),
  requireAnyPermission([PERMISSIONS.INVENTORY_CONTAINER_SPLIT, PERMISSIONS.INVENTORY_VIEW]),
  ctrl.pendingConfirmContainers,
)
router.post('/containers/confirm-barcode',
  requirePdaExecution(PERMISSIONS.INVENTORY_CONTAINER_SPLIT),
  pdaOnly,
  pdaSessionRequired(),
  validateBody(z.object({
    barcode: z.string().trim().min(1, '请扫描新条码').max(100),
    locationId: z.number().int().positive('库位 ID 须为正整数').nullable().optional(),
    expectedContainer: z.object({
      containerId: z.number().int().positive(),
      productId: z.number().int().positive().optional(),
      qty: z.number().positive().refine(q => !hasTooManyDecimals(q), '数量最多保留 2 位小数').optional(),
    }).strict().optional(),
    expectedLocation: z.object({
      code: z.string().trim().min(1).max(100),
      scan: z.string().trim().min(1).max(100),
    }).strict().optional(),
  }).refine(d => !d.expectedLocation || d.locationId != null, { message: '请同时指定核对过的目标库位' })),
  ctrl.confirmSplitBarcode,
)

module.exports = router
