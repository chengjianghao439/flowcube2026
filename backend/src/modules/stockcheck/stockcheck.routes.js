const { Router } = require('express')
const { z } = require('zod')
const ctrl = require('./stockcheck.controller')
const { authMiddleware, requirePermission, requirePdaExecution } = require('../../middleware/auth')
const { PERMISSIONS } = require('../../constants/permissions')
const { pdaOnly } = require('../../middleware/pdaOnly')
const { erpOnly } = require('../../middleware/erpOnly')
const { pdaSessionRequired, pdaSessionOptional } = require('../../middleware/pdaSession')
const { validateBody, validatePositiveIntParam } = require('../../utils/route')
const { extractRequestKey } = require('../../utils/requestKey')
const AppError = require('../../utils/AppError')
const router = Router()
const checkId = validatePositiveIntParam('id', '盘点单编号')
const checkItemId = validatePositiveIntParam('itemId', '盘点明细编号')
const checkSurplusId = validatePositiveIntParam('surplusId', '盘盈记录编号')
const checkLocationId = validatePositiveIntParam('locationId', '库位编号')

const createSchema = z.object({
  warehouseId:z.number().int().positive('请选择仓库'), warehouseName:z.string(), remark:z.string().optional(),
  checkType:z.number().int().min(1).max(2).optional(),                                   // 1全盘 2循环抽盘
  scopeType:z.enum(['abc','zone','manual','location']).nullable().optional(),
  scopeValue:z.string().nullable().optional(),
  productIds:z.array(z.number().int().positive()).optional(),              // 抽盘命中的商品 id
  locationIds:z.array(z.number().int().positive()).max(200, '单次按库位盘点最多选择 200 个库位').optional(),
}).superRefine((value, ctx) => {
  const hasProducts = !!value.productIds?.length
  const hasLocations = !!value.locationIds?.length
  if (value.checkType !== 2 && (hasProducts || hasLocations || value.scopeType || value.scopeValue)) {
    ctx.addIssue({ code: 'custom', path: ['checkType'], message: '指定抽盘范围时请选择抽盘，不能按全仓建单' })
  }
  if (value.checkType === 2 && (value.scopeType === 'location' ? hasProducts : hasLocations)) {
    ctx.addIssue({ code: 'custom', path: ['scopeType'], message: '按商品与按库位抽盘不能混用' })
  }
})
const updateSchema = z.object({ items:z.array(z.object({ id:z.number().int().positive(), actualQty:z.number().nonnegative('实盘数量不能为负') })).min(1) })
// PDA 扫码盘点：某行现场扫到的条码集（整行替换语义，天然幂等；允许空数组 = 一个都没扫到 → 全行盘亏）
const scanSchema = z.object({
  scans:z.array(z.object({
    barcode:z.string().trim().min(1),
    countedQty:z.number().nonnegative().optional(),
    scannedLocationId:z.number().int().positive().nullable().optional(),
    confirmOverCount:z.boolean().optional(),
  })).max(20000),
  // 旧回执允许无版本重放，首次写入由事务内检查强制提供。
  expectedFormalVersion: z.string().trim().max(64).optional().nullable(),
})
const surplusSchema = z.strictObject({
  locationId: z.number().int().positive('请选择或扫描库位'),
  qty: z.number().positive('盘盈数量必须大于 0'),
  remark: z.string().max(300).optional().nullable(),
})
// 旧服务要求顶层 locationId、qty，升级期间不能把新版请求当成没有回执的普通登记。
const surplusEnvelope = z.strictObject({ surplusRequestVersion: z.literal(1), payload: z.unknown() })
function unwrapSurplusRequest(req, _res, next) {
  const body = req.body ?? {}
  if (!Object.hasOwn(body, 'surplusRequestVersion') && !Object.hasOwn(body, 'payload')) return next()
  const parsed = surplusEnvelope.safeParse(body)
  if (!parsed.success) return next(new AppError('盘盈登记格式或版本无效', 400, 'VALIDATION_ERROR'))
  if (!extractRequestKey(req)) return next(new AppError('盘盈登记缺少请求标识', 400, 'REQUEST_KEY_INVALID'))
  req.body = parsed.data.payload
  next()
}
const confirmSurplusSchema = z.object({
  barcode: z.string().trim().min(1, '请扫描新建盘盈条码').max(100),
})
const reviewSchema = z.object({ expectedReviewVersion: z.string().trim().min(1).max(64).optional() })
const rejectDiffSchema = reviewSchema.extend({
  reason: z.string().max(500).optional().nullable(),
})
// PDA 按库位扫码盘点：某库位现场扫到的全部条码（按库位替换语义，自动识别串位货）
const locationScanSchema = z.object({
  scans:z.array(z.object({
    barcode:z.string().trim().min(1),
    expectedScanVersion:z.string().trim().max(64).optional(),
    countedQty:z.number().nonnegative().optional(),
  })).max(5000),
  // 旧回执允许无版本重放，首次写入由事务内检查强制提供。
  expectedFormalVersion: z.string().trim().max(64).optional().nullable(),
})
const cycleRulesSchema = z.object({
  warehouseId:z.number().int().nonnegative().optional(),                    // 0/省略=全局默认；>0=本仓 override
  expectedVersion:z.string().min(1).max(256).optional(),
  rules:z.array(z.object({
    abcClass:z.enum(['A','B','C']),
    intervalDays:z.number().int().positive('盘点周期必须大于 0 天'),
    batchLimit:z.number().int().positive('单次上限必须大于 0'),
    enabled:z.boolean().optional(),
  })).min(1).max(3),
})
router.use(authMiddleware)
router.get('/',              pdaSessionOptional(), requirePermission(PERMISSIONS.STOCKCHECK_VIEW), ctrl.list)
// ABC/循环盘与 PDA 扫码盘点接口须在 /:id 之前注册，否则 /abc、/scan 会被 /:id 误匹配
router.get('/scan/pending',     pdaSessionOptional(), requirePermission(PERMISSIONS.STOCKCHECK_VIEW), ctrl.pendingScanChecks)
router.get('/abc',              requirePermission(PERMISSIONS.STOCKCHECK_ABC_VIEW), ctrl.listAbc)
router.get('/abc/basis',        requirePermission(PERMISSIONS.STOCKCHECK_ABC_VIEW), ctrl.abcBasis)
router.post('/abc/recompute',   requirePermission(PERMISSIONS.STOCKCHECK_ABC_MANAGE), ctrl.recomputeAbc)
router.get('/cycle/candidates', requirePermission(PERMISSIONS.STOCKCHECK_ABC_VIEW), ctrl.cycleCandidates)
router.get('/cycle/rules',      requirePermission(PERMISSIONS.STOCKCHECK_ABC_VIEW), ctrl.cycleRules)
router.put('/cycle/rules',      requirePermission(PERMISSIONS.STOCKCHECK_ABC_MANAGE), validateBody(cycleRulesSchema), ctrl.saveCycleRules)
router.get('/cycle/coverage',   requirePermission(PERMISSIONS.STOCKCHECK_ABC_VIEW), ctrl.coverage)
router.get('/:id',           pdaSessionOptional(), requirePermission(PERMISSIONS.STOCKCHECK_VIEW), checkId, ctrl.detail)
router.post('/',             requirePermission(PERMISSIONS.STOCKCHECK_CREATE), validateBody(createSchema), ctrl.create)
router.post('/:id/confirm',  requirePermission(PERMISSIONS.STOCKCHECK_CREATE), checkId, ctrl.confirm)
router.delete('/:id/items/:itemId', requirePermission(PERMISSIONS.STOCKCHECK_UPDATE), checkId, checkItemId, ctrl.removeDraftItem)
router.put('/:id/items',     requirePermission(PERMISSIONS.STOCKCHECK_UPDATE), validateBody(updateSchema),  ctrl.update)
router.post('/:id/request-approval', requirePdaExecution(PERMISSIONS.STOCKCHECK_UPDATE), pdaOnly, pdaSessionRequired(), checkId, ctrl.requestApproval)
router.post('/:id/approve-diff',     requirePermission(PERMISSIONS.STOCKCHECK_APPROVE), pdaOnly, pdaSessionRequired(), checkId, validateBody(reviewSchema), ctrl.approveDiff)
router.post('/:id/reject-diff',      requirePermission(PERMISSIONS.STOCKCHECK_APPROVE), pdaOnly, pdaSessionRequired(), checkId, validateBody(rejectDiffSchema), ctrl.rejectDiff)
router.post('/:id/submit',   requirePdaExecution(PERMISSIONS.STOCKCHECK_SUBMIT), pdaOnly, pdaSessionRequired(), checkId, ctrl.submit)
router.get('/:id/scan-items', pdaSessionOptional(), requirePermission(PERMISSIONS.STOCKCHECK_VIEW), checkId, ctrl.scanItems)
router.post('/:id/items/:itemId/scan', requirePdaExecution(PERMISSIONS.STOCKCHECK_UPDATE), pdaOnly, pdaSessionRequired(), checkId, checkItemId, validateBody(scanSchema), ctrl.saveItemScans)
router.post('/:id/items/:itemId/surplus', requirePdaExecution(PERMISSIONS.STOCKCHECK_UPDATE), pdaOnly, pdaSessionRequired(), checkId, checkItemId, unwrapSurplusRequest, validateBody(surplusSchema), ctrl.registerSurplus)
router.post('/:id/surplus/:surplusId/confirm-barcode', requirePdaExecution(PERMISSIONS.STOCKCHECK_UPDATE), pdaOnly, pdaSessionRequired(), checkId, checkSurplusId, validateBody(confirmSurplusSchema), ctrl.confirmSurplusBarcode)
router.post('/:id/locations/:locationId/scan', requirePdaExecution(PERMISSIONS.STOCKCHECK_UPDATE), pdaOnly, pdaSessionRequired(), checkId, checkLocationId, validateBody(locationScanSchema), ctrl.saveLocationScans)
router.post('/:id/items/:itemId/refresh', requirePdaExecution(PERMISSIONS.STOCKCHECK_UPDATE), pdaOnly, pdaSessionRequired(),
  checkId, checkItemId, validateBody(z.strictObject({ expectedFormalVersion: z.string().trim().min(1).max(64) })), ctrl.refreshItem)
router.post('/:id/cancel-draft', requirePermission(PERMISSIONS.STOCKCHECK_CANCEL), erpOnly, checkId, ctrl.cancelDraft)
router.post('/:id/cancel', requirePdaExecution(PERMISSIONS.STOCKCHECK_CANCEL), pdaOnly, pdaSessionRequired(), checkId, ctrl.cancel)
module.exports = router
