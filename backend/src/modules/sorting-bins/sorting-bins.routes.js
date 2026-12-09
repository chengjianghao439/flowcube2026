/**
 * sorting-bins.routes.js
 * 分拣格管理接口
 */
const { Router } = require('express')
const { z } = require('zod')
const ctrl = require('./sorting-bins.controller')
const { authMiddleware, requirePermission } = require('../../middleware/auth')
const { pdaSessionOptional } = require('../../middleware/pdaSession')
const { PERMISSIONS } = require('../../constants/permissions')
const { validateBody, validatePositiveIntParam } = require('../../utils/route')

const router = Router()
router.use(authMiddleware)

// GET /api/sorting-bins/scan?code=xxx&taskId=（可选，限定普通商品匹配）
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

// POST /api/sorting-bins/:id/release
router.post('/:id/release', requirePermission(PERMISSIONS.SORTING_BIN_MANAGE), ctrl.forceRelease)

// DELETE /api/sorting-bins/:id
router.delete('/:id', requirePermission(PERMISSIONS.SORTING_BIN_MANAGE), ctrl.remove)

module.exports = router
