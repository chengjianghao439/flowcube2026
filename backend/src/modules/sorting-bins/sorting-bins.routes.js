/**
 * sorting-bins.routes.js
 * 分拣格管理接口
 */
const { Router } = require('express')
const { z } = require('zod')
const ctrl = require('./sorting-bins.controller')
const { authMiddleware, requirePermission, requirePdaExecution } = require('../../middleware/auth')
const { pdaOnly } = require('../../middleware/pdaOnly')
const { pdaSessionRequired, pdaSessionOptional } = require('../../middleware/pdaSession')
const { PERMISSIONS } = require('../../constants/permissions')
const { validateBody, validatePositiveIntParam } = require('../../utils/route')

const router = Router()
router.use(authMiddleware)

// GET /api/sorting-bins/scan?code=xxx（纯查询）
router.get('/scan', pdaSessionOptional(), requirePermission(PERMISSIONS.SORTING_BIN_VIEW), ctrl.scan)

// GET /api/sorting-bins?warehouseId=&keyword=&status=
router.get('/', pdaSessionOptional(), requirePermission(PERMISSIONS.SORTING_BIN_VIEW), ctrl.listAllWarehouses)

// GET /api/sorting-bins/warehouse/:warehouseId
router.get('/warehouse/:warehouseId', pdaSessionOptional(), requirePermission(PERMISSIONS.SORTING_BIN_VIEW), ctrl.listByWarehouse)

// GET /api/sorting-bins/:id/detail
router.get('/:id/detail', pdaSessionOptional(), requirePermission(PERMISSIONS.SORTING_BIN_VIEW), validatePositiveIntParam('id', '分拣格编号'), ctrl.detail)

// POST /api/sorting-bins
router.post('/',
  requirePermission(PERMISSIONS.SORTING_BIN_MANAGE),
  validateBody(z.object({
    code:        z.string().min(1).max(20),
    warehouseId: z.number().int().positive(),
    remark:      z.string().max(200).optional(),
  })),
  ctrl.create,
)

// POST /api/sorting-bins/auto-assign — 按优先级自动将本仓空闲分拣格分配给排队中的无格任务
router.post('/auto-assign',
  pdaOnly, pdaSessionRequired(),
  requirePermission(PERMISSIONS.SORTING_BIN_VIEW),
  requirePdaExecution(PERMISSIONS.WAREHOUSE_TASK_SORT),
  validateBody(z.object({ warehouseId: z.number().int().positive().optional() })),
  ctrl.autoAssign,
)

// POST /api/sorting-bins/batch
router.post('/batch',
  requirePermission(PERMISSIONS.SORTING_BIN_MANAGE),
  validateBody(z.object({
    warehouseId: z.number().int().positive(),
    prefix:      z.string().min(1).max(5),
    from:        z.number().int().min(1),
    to:          z.number().int().min(1),
  })),
  ctrl.batchCreate,
)

// PATCH /api/sorting-bins/:id
router.patch('/:id',
  requirePermission(PERMISSIONS.SORTING_BIN_MANAGE),
  validateBody(z.object({
    remark:   z.string().max(200).optional(),
    capacity: z.number().int().positive().nullable().optional(),
  })),
  ctrl.update,
)

// POST /api/sorting-bins/print-labels — 批量打印分拣格条码
router.post('/print-labels',
  pdaSessionOptional(),
  requirePermission(PERMISSIONS.SORTING_BIN_MANAGE),
  validateBody(z.object({
    ids: z.array(z.number().int().positive()).min(1, '请至少选择一个分拣格').max(100, '单次最多打印 100 个分拣格'),
  }).strict()),
  ctrl.printLabels,
)

// POST /api/sorting-bins/:id/print-label — 打印单个分拣格条码
router.post('/:id/print-label',
  pdaSessionOptional(),
  requirePermission(PERMISSIONS.SORTING_BIN_MANAGE),
  validatePositiveIntParam('id', '分拣格编号'),
  ctrl.printLabel,
)

// POST /api/sorting-bins/:id/release
router.post('/:id/release',
  pdaSessionOptional(),
  requirePermission(PERMISSIONS.SORTING_BIN_MANAGE),
  validatePositiveIntParam('id', '分拣格编号'),
  // 缺少任务的旧客户端由服务给出专门的刷新提示。
  validateBody(z.object({ expectedTaskId: z.number().int().positive().optional() }).optional()),
  ctrl.forceRelease,
)

// DELETE /api/sorting-bins/:id
router.delete('/:id', requirePermission(PERMISSIONS.SORTING_BIN_MANAGE), ctrl.remove)

module.exports = router
