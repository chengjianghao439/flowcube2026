const { Router } = require('express')
const { z } = require('zod')
const ctrl = require('./scan-logs.controller')
const { authMiddleware, requirePermission, requirePdaExecution } = require('../../middleware/auth')
const { PERMISSIONS } = require('../../constants/permissions')
const { pdaSessionRequired, pdaSessionOptional } = require('../../middleware/pdaSession')
const { pdaOnly } = require('../../middleware/pdaOnly')
const { validateBody } = require('../../utils/route')

const router = Router()

const createSchema = z.object({
  taskId:       z.number().int().positive(),
  itemId:       z.number().int().positive(),
  containerId:  z.number().int().positive(),
  barcode:      z.string().min(1),
  productId:    z.number().int().positive(),
  qty:          z.number().positive(),
  scanMode:     z.enum(['整件', '散件']),
  locationCode: z.string().max(20).optional(),
})

// MySQL utf8mb4 VARCHAR(64) counts Unicode characters, not UTF-16 code units.
const auditBarcodeSchema = z.string().min(1).refine(value => Array.from(value).length <= 64, {
  message: '条码不能超过64个字符',
})

const errorSchema = z.object({
  taskId:  z.number().int().positive().optional(),
  barcode: auditBarcodeSchema,
  reason:  z.string().min(1).max(255),
})

const undoSchema = z.object({
  taskId:  z.number().int().positive(),
  itemId:  z.number().int().positive(),
  barcode: auditBarcodeSchema,
  prevQty: z.number(),
  newQty:  z.number(),
})

router.use(authMiddleware)

const checkScanSchema = z.object({
  taskId:  z.number().int().positive(),
  barcode: z.string().min(1),
})

const cancelReturnScanSchema = z.object({
  taskId:      z.number().int().positive(),
  containerId: z.number().int().positive(),
  barcode:     z.string().min(1),
  locationId:  z.number().int().positive(),
})

const cancelReturnBoxScanSchema = z.object({
  taskId:    z.number().int().positive(),
  packageId: z.number().int().positive(),
  barcode:   z.string().min(1),
})

// 扫码记录（仅 PDA + 库房现场作业资格）
router.post('/',             requirePdaExecution(PERMISSIONS.WAREHOUSE_TASK_PICK), requirePdaExecution(PERMISSIONS.SCAN_LOG_CREATE), pdaOnly, pdaSessionRequired(), validateBody(createSchema), ctrl.create)
router.post('/check',        requirePdaExecution(PERMISSIONS.WAREHOUSE_TASK_CHECK), requirePdaExecution(PERMISSIONS.SCAN_LOG_CREATE), pdaOnly, pdaSessionRequired(), validateBody(checkScanSchema), ctrl.createCheckScan)
router.post('/cancel-return', requirePdaExecution(PERMISSIONS.WAREHOUSE_TASK_CANCEL_RETURN), pdaOnly, pdaSessionRequired(), validateBody(cancelReturnScanSchema), ctrl.createCancelReturnScan)
router.post('/cancel-return/box', requirePdaExecution(PERMISSIONS.WAREHOUSE_TASK_CANCEL_RETURN), pdaOnly, pdaSessionRequired(), validateBody(cancelReturnBoxScanSchema), ctrl.createCancelReturnBoxScan)
router.get('/task/:taskId',  pdaSessionOptional(), requirePermission(PERMISSIONS.SCAN_LOG_VIEW), ctrl.listByTask)

// 错误日志（仅 PDA，带设备与仓库范围校验）
router.post('/error',        requirePdaExecution(PERMISSIONS.SCAN_LOG_CREATE), pdaOnly, pdaSessionRequired(), validateBody(errorSchema),  ctrl.logError)

// 撤销日志（仅 PDA，带设备与仓库范围校验）
router.post('/undo',         requirePdaExecution(PERMISSIONS.SCAN_LOG_CREATE), pdaOnly, pdaSessionRequired(), validateBody(undoSchema),   ctrl.logUndo)

// 统计（仓库管理员 / 主管）
router.get('/stats',         requirePermission(PERMISSIONS.SCAN_LOG_VIEW), ctrl.getStats)

// 异常分析报表
router.get('/anomaly',       requirePermission(PERMISSIONS.SCAN_LOG_VIEW), ctrl.getAnomalyReport)

module.exports = router
