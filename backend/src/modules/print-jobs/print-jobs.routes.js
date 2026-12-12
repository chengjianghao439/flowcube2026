const { Router } = require('express')
const ctrl = require('./print-jobs.controller')
const { authMiddleware, requirePermission, requireAnyPermission } = require('../../middleware/auth')
const { pdaSessionOptional } = require('../../middleware/pdaSession')
const { validateJobPrinterHeader } = require('./print-jobs.middleware')
const { PERMISSIONS } = require('../../constants/permissions')

const { printClientRequired } = require('../printers/print-client-auth')
const { validatePositiveIntParam } = require('../../utils/route')
const checkJobId = validatePositiveIntParam('id', '打印任务编号')
const router = Router()

router.use(authMiddleware)
router.get('/', pdaSessionOptional(), requirePermission(PERMISSIONS.PRINT_JOB_VIEW), ctrl.list)
router.get('/stats', pdaSessionOptional(), requirePermission(PERMISSIONS.PRINT_JOB_VIEW), ctrl.stats)
router.get('/printer-health', pdaSessionOptional(), requirePermission(PERMISSIONS.PRINT_JOB_VIEW), ctrl.printerHealth)
router.get('/barcodes', pdaSessionOptional(), requirePermission(PERMISSIONS.PRINT_JOB_VIEW), ctrl.barcodeRecords)
router.post('/barcodes/reprint', pdaSessionOptional(), requirePermission(PERMISSIONS.PRINT_JOB_REPRINT), ctrl.reprintBarcode)
router.post(
  '/release',
  pdaSessionOptional(),
  requireAnyPermission([
    PERMISSIONS.PRINT_JOB_CREATE,
    PERMISSIONS.PRINT_JOB_REPRINT,
    PERMISSIONS.INBOUND_RECEIVE_EXECUTE,
    PERMISSIONS.INVENTORY_CONTAINER_SPLIT,
    PERMISSIONS.WAREHOUSE_TASK_PICK,
    PERMISSIONS.WAREHOUSE_TASK_PACK,
    PERMISSIONS.RETURN_ORDER_EXECUTE,
    PERMISSIONS.SCAN_LOG_CREATE,
    PERMISSIONS.STOCKCHECK_SUBMIT,
    PERMISSIONS.INVENTORY_DISPOSAL_EXECUTE,
    PERMISSIONS.INVENTORY_ADJUST,
    PERMISSIONS.LOGISTICS_MANAGE,
  ]),
  ctrl.release,
)
router.post('/claim-client', requirePermission(PERMISSIONS.PRINT_CLIENT_CONSUME), printClientRequired, ctrl.claimClientJobs)
router.get('/:id', pdaSessionOptional(), requirePermission(PERMISSIONS.PRINT_JOB_VIEW), checkJobId, ctrl.detail)
router.post('/', pdaSessionOptional(), requirePermission(PERMISSIONS.PRINT_JOB_CREATE), ctrl.create)
// 本机和外部客户端统一使用认证工作站绑定的领取令牌核销。
router.post('/:id/complete-local', requirePermission(PERMISSIONS.PRINT_CLIENT_CONSUME), checkJobId, validateJobPrinterHeader, ctrl.completeLocal)
router.post('/:id/complete-client', requirePermission(PERMISSIONS.PRINT_CLIENT_CONSUME), checkJobId, validateJobPrinterHeader, ctrl.complete)
router.post(
  '/:id/complete',
  requirePermission(PERMISSIONS.PRINT_CLIENT_CONSUME),
  checkJobId,
  validateJobPrinterHeader,
  ctrl.complete,
)
router.post('/:id/fail-client', requirePermission(PERMISSIONS.PRINT_CLIENT_CONSUME), checkJobId, validateJobPrinterHeader, ctrl.fail)
router.post(
  '/:id/fail',
  requirePermission(PERMISSIONS.PRINT_CLIENT_CONSUME),
  checkJobId,
  validateJobPrinterHeader,
  ctrl.fail,
)
router.post('/:id/retry', pdaSessionOptional(), requirePermission(PERMISSIONS.PRINT_JOB_RETRY), checkJobId, ctrl.retry)

module.exports = router
