const { Router } = require('express')
const { z } = require('zod')
const multer = require('multer')
const AppError = require('../../utils/AppError')
const { authMiddleware, requirePermission, requireAnyPermission, requirePdaExecution } = require('../../middleware/auth')
const { pdaOnly } = require('../../middleware/pdaOnly')
const { erpOnly } = require('../../middleware/erpOnly')
const { pdaSessionRequired, pdaSessionOptional } = require('../../middleware/pdaSession')
const { PERMISSIONS } = require('../../constants/permissions')
const { validateBody, validatePositiveIntParam } = require('../../utils/route')
const controller = require('./import.controller')
const { importAdmission } = require('./importBudget')

const router = Router()
const upload = multer({
  storage: multer.memoryStorage(),
  // 仅接收单文件；业务参数不从 multipart 文本字段读取，拒绝额外字段以限制解析开销。
  limits: { files: 1, fields: 0, fieldArrayIndexLimit: 0, fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowed = [
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.ms-excel',
      'text/csv',
    ]
    if (allowed.includes(file.mimetype)) {
      cb(null, true)
    } else {
      cb(new AppError('仅支持 Excel (.xlsx/.xls) 或 CSV 文件', 400, 'IMPORT_FILE_TYPE_INVALID'))
    }
  },
})

router.use(authMiddleware)

router.get('/products/template', requirePermission(PERMISSIONS.IMPORT_PRODUCT_EXECUTE), controller.downloadProductTemplate)
router.post('/products', requirePermission(PERMISSIONS.IMPORT_PRODUCT_EXECUTE), importAdmission, upload.single('file'), controller.importProducts)
router.get('/stock/template', pdaSessionOptional(), requirePermission(PERMISSIONS.IMPORT_STOCK_EXECUTE), controller.downloadStockTemplate)
router.get('/stock/status', pdaSessionOptional(), requirePermission(PERMISSIONS.IMPORT_STOCK_EXECUTE), controller.stockImportStatus)
router.post('/stock', pdaSessionOptional(), requirePermission(PERMISSIONS.IMPORT_STOCK_EXECUTE), importAdmission, upload.single('file'), controller.importStock)
router.get('/stock-batches', pdaSessionOptional(), requireAnyPermission([PERMISSIONS.IMPORT_STOCK_EXECUTE, PERMISSIONS.STOCK_INIT_APPROVE, PERMISSIONS.INVENTORY_VIEW, PERMISSIONS.STOCKCHECK_VIEW]), controller.listErpInitBatches)
router.get('/stock-batches/pending', pdaSessionOptional(), requireAnyPermission([PERMISSIONS.STOCK_INIT_EXECUTE, PERMISSIONS.IMPORT_STOCK_EXECUTE, PERMISSIONS.STOCK_INIT_APPROVE, PERMISSIONS.INVENTORY_VIEW, PERMISSIONS.STOCKCHECK_VIEW]), controller.listPendingInitBatches)
router.get('/stock-batches/:id', pdaSessionOptional(), requireAnyPermission([PERMISSIONS.STOCK_INIT_EXECUTE, PERMISSIONS.IMPORT_STOCK_EXECUTE, PERMISSIONS.STOCK_INIT_APPROVE, PERMISSIONS.INVENTORY_VIEW, PERMISSIONS.STOCKCHECK_VIEW]), validatePositiveIntParam('id', '批次编号'), controller.getInitBatch)
router.post('/stock-batches/:id/cancel', requireAnyPermission([PERMISSIONS.IMPORT_STOCK_EXECUTE, PERMISSIONS.STOCK_INIT_APPROVE]), erpOnly, validatePositiveIntParam('id', '批次编号'), controller.cancelInitBatch)
router.post('/stock-batches/:id/approve', requirePermission(PERMISSIONS.STOCK_INIT_APPROVE), erpOnly, validatePositiveIntParam('id', '批次编号'), controller.approveInitBatch)
router.post('/stock-batches/:id/reject', requirePermission(PERMISSIONS.STOCK_INIT_APPROVE), erpOnly, validatePositiveIntParam('id', '批次编号'), validateBody(z.object({ expectedReviewVersion: z.string().max(128).optional(), reason: z.string().trim().min(1, '请填写驳回重核原因').max(500) })), controller.rejectInitBatch)
router.post('/stock-batches/:id/revoke-approval', requirePermission(PERMISSIONS.STOCK_INIT_APPROVE), erpOnly, validatePositiveIntParam('id', '批次编号'), validateBody(z.object({ expectedReviewVersion: z.string().max(128).optional(), reason: z.string().trim().max(500).optional().nullable() }).optional().default({})), controller.revokeInitBatchApproval)
router.post('/stock-batches/:id/items/:itemId/verify', requirePdaExecution(PERMISSIONS.STOCK_INIT_EXECUTE), pdaOnly, pdaSessionRequired(), validatePositiveIntParam('id', '批次编号'), validatePositiveIntParam('itemId', '明细编号'), validateBody(z.object({
  // 旧请求仍可查同键回执；新写入在批次锁内强制校验版本。
  expectedFormalVersion: z.string().trim().max(128).nullish(),
  receiptVersion: z.literal(1).optional(),
  existingScans: z.array(z.object({ containerId: z.number().int().positive(), qty: z.number().nonnegative(), reverified: z.boolean().optional() })).max(500).optional().default([]),
  missingScans: z.array(z.object({ containerId: z.number().int().positive(), reason: z.string().trim().min(1, '请填写缺失原因').max(300), reverified: z.boolean().optional() })).max(500).optional().default([]),
  newContainers: z.array(z.object({ locationId: z.number().int().positive(), qty: z.number().positive() })).max(200).optional().default([]),
  keepScanIds: z.array(z.number().int().positive()).max(200).optional(),
  confirmZero: z.boolean().optional().default(false),
  zeroReason: z.string().trim().max(300).optional().nullable(),
})), controller.verifyInitItem)
router.post('/stock-batches/:id/scans/:scanId/confirm-barcode', requirePdaExecution(PERMISSIONS.STOCK_INIT_EXECUTE), pdaOnly, pdaSessionRequired(), validatePositiveIntParam('id', '批次编号'), validatePositiveIntParam('scanId', '记录编号'), validateBody(z.object({ barcode: z.string().trim().min(1).max(100) })), controller.confirmInitScanBarcode)
router.post('/stock-batches/:id/request-approval', requirePdaExecution(PERMISSIONS.STOCK_INIT_EXECUTE), pdaOnly, pdaSessionRequired(), validatePositiveIntParam('id', '批次编号'), controller.requestInitBatchApproval)
router.post('/stock-batches/:id/complete', requirePdaExecution(PERMISSIONS.STOCK_INIT_EXECUTE), pdaOnly, pdaSessionRequired(), validatePositiveIntParam('id', '批次编号'), controller.completeInitBatch)
// 客户导入：复用客户创建权限；价格表明细导入：复用价格表更新权限（均为写操作，语义一致）
router.get('/customers/template', requirePermission(PERMISSIONS.CUSTOMER_CREATE), controller.downloadCustomerTemplate)
router.post('/customers', requirePermission(PERMISSIONS.CUSTOMER_CREATE), importAdmission, upload.single('file'), controller.importCustomers)
router.get('/price-list-items/template', requirePermission(PERMISSIONS.PRICE_LIST_UPDATE), controller.downloadPriceListTemplate)
router.post('/price-list-items', requirePermission(PERMISSIONS.PRICE_LIST_UPDATE), importAdmission, upload.single('file'), controller.importPriceListItems)
// 供应商导入：复用供应商创建权限
router.get('/suppliers/template', requirePermission(PERMISSIONS.SUPPLIER_CREATE), controller.downloadSupplierTemplate)
router.post('/suppliers', requirePermission(PERMISSIONS.SUPPLIER_CREATE), importAdmission, upload.single('file'), controller.importSuppliers)

module.exports = router
