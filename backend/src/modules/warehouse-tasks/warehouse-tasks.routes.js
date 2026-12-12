const { Router } = require('express')
const { z } = require('zod')
const ctrl = require('./warehouse-tasks.controller')
const shipPhotos = require('./warehouse-tasks.ship-photos')
const { authMiddleware, requirePermission, requireAnyPermission, requirePdaExecution } = require('../../middleware/auth')
const { PERMISSIONS } = require('../../constants/permissions')
const { validateBody, validateQuery, validatePositiveIntParam } = require('../../utils/route')
const { pdaSessionRequired, pdaSessionOptional } = require('../../middleware/pdaSession')
const { pdaOnly } = require('../../middleware/pdaOnly')
const AppError = require('../../utils/AppError')

const router = Router()
router.use(authMiddleware)

// GET /api/warehouse-tasks — 列表
router.get('/', pdaSessionOptional(), requirePermission(PERMISSIONS.WAREHOUSE_TASK_VIEW), ctrl.list)

// GET /api/warehouse-tasks/my — PDA 任务池
router.get('/my', pdaSessionOptional(), requirePermission(PERMISSIONS.WAREHOUSE_TASK_VIEW), ctrl.myTasks)

router.get('/my-sku-summary', pdaSessionOptional(), requirePermission(PERMISSIONS.WAREHOUSE_TASK_VIEW), ctrl.myTaskSkuSummary)

router.get('/my-sku/:productId', pdaSessionOptional(), requireAnyPermission([PERMISSIONS.WAREHOUSE_TASK_VIEW, PERMISSIONS.WAREHOUSE_TASK_PICK]), validatePositiveIntParam('productId', '商品编号'), ctrl.mySkuPickDetail)

router.get('/stats', pdaSessionOptional(), requirePermission(PERMISSIONS.WAREHOUSE_TASK_VIEW), ctrl.stats)

// GET /api/warehouse-tasks/sorting-bin-pending — 同仓人员查看等待分格的任务
const handoffId = z.string().regex(/^[1-9]\d*$/, '任务与仓库编号必须为正整数').transform(Number).pipe(z.number().int().positive().safe())
const sortingBinPendingQuery = z.object({ taskId: handoffId.optional(), warehouseId: handoffId.optional() }).passthrough()
router.get('/sorting-bin-pending', pdaSessionOptional(), requireAnyPermission([PERMISSIONS.WAREHOUSE_TASK_ASSIGN, PERMISSIONS.SORTING_BIN_VIEW, PERMISSIONS.WAREHOUSE_TASK_VIEW]), validateQuery(sortingBinPendingQuery), ctrl.listAwaitingSortingBin)

// GET /api/warehouse-tasks/cancel-returns/pending — PDA「拣货退回」任务池（必须在 /:id 之前注册）
router.get('/cancel-returns/pending', pdaSessionOptional(), requirePermission(PERMISSIONS.WAREHOUSE_TASK_CANCEL_RETURN_VIEW), ctrl.pendingCancelReturns)

// GET /api/warehouse-tasks/return-out-pending — PDA 出库页「待出库的退货任务」列表
// （采购退货 / 销售退货返货没有包裹与物流箱码，扫箱码找不到它们，必须另给列表入口。
//   必须在 /:id 之前注册，否则被 /:id 吃掉。）
router.get('/return-out-pending', pdaSessionOptional(), requireAnyPermission([PERMISSIONS.WAREHOUSE_TASK_VIEW, PERMISSIONS.WAREHOUSE_TASK_SHIP]), ctrl.returnOutPending)

// GET /api/warehouse-tasks/purchase-return-queue — PDA 独立「采购退货」任务队列（待拣/待交接/已出库）
router.get('/purchase-return-queue', pdaSessionOptional(), requirePermission(PERMISSIONS.WAREHOUSE_TASK_VIEW), ctrl.purchaseReturnQueue)

// GET /api/warehouse-tasks/adjustments/pending — PDA「改单确认」任务池（必须在 /:id 之前注册）
router.get('/adjustments/pending', pdaSessionOptional(), requirePermission(PERMISSIONS.WAREHOUSE_TASK_ADJUST_VIEW), ctrl.pendingAdjustments)

// GET /api/warehouse-tasks/adjustments/:id — 改单确认详情
router.get('/adjustments/:id', pdaSessionOptional(), requirePermission(PERMISSIONS.WAREHOUSE_TASK_ADJUST_VIEW), ctrl.adjustmentDetail)

// POST /api/warehouse-tasks/adjustments/package-voids/:voidId/confirm — PDA 扫码确认拆箱
router.post('/adjustments/package-voids/:voidId/confirm', requirePdaExecution(PERMISSIONS.WAREHOUSE_TASK_ADJUST), pdaOnly, pdaSessionRequired(), ctrl.confirmAdjustmentPackageVoid)

// POST /api/warehouse-tasks/adjustments/container-returns/:returnId/confirm — PDA 扫码确认归还库位
router.post('/adjustments/container-returns/:returnId/confirm', requirePdaExecution(PERMISSIONS.WAREHOUSE_TASK_ADJUST), pdaOnly, pdaSessionRequired(), validateBody(z.object({ targetLocationId: z.number().int().positive().optional().nullable() })), ctrl.confirmAdjustmentContainerReturn)

// GET /api/warehouse-tasks/adjustment-requests/pending — PDA 待现场核查截停的销售改单申请列表（必须在 /:id 之前注册）
router.get('/adjustment-requests/pending', pdaSessionOptional(), requirePermission(PERMISSIONS.WAREHOUSE_TASK_ADJUST_VIEW), ctrl.pendingAdjustmentRequests)

// POST /api/warehouse-tasks/adjustment-requests/:requestId/report-intercept — PDA 仅回报现场可否截停（不动销售订单）
router.post('/adjustment-requests/:requestId/report-intercept', requirePdaExecution(PERMISSIONS.WAREHOUSE_TASK_ADJUST), pdaOnly, pdaSessionRequired(), validateBody(z.object({
  interceptable: z.boolean(),
  remark: z.string().trim().max(255).optional().nullable(),
})), ctrl.reportAdjustmentIntercept)

// 废止：PDA 禁止直接批准或拒绝销售改单（统一 410，由 ERP 拍板确认生效或终止）
router.post('/adjustment-requests/:requestId/approve', requirePdaExecution(PERMISSIONS.WAREHOUSE_TASK_ADJUST), pdaOnly, pdaSessionRequired(), ctrl.approveAdjustmentRequest)
router.post('/adjustment-requests/:requestId/reject', requirePdaExecution(PERMISSIONS.WAREHOUSE_TASK_ADJUST), pdaOnly, pdaSessionRequired(), ctrl.rejectAdjustmentRequest)

// GET /api/warehouse-tasks/shortages — 拣货异常审查专用页列表（必须在 /:id 之前注册）
router.get('/shortages', requireAnyPermission([PERMISSIONS.STOCKCHECK_VIEW, PERMISSIONS.WAREHOUSE_TASK_VIEW]), ctrl.listShortages)

// GET /api/warehouse-tasks/shortages/pending — 待审查的拣货现场异常（必须在 /:id 之前注册）
router.get('/shortages/pending', pdaSessionOptional(), requireAnyPermission([PERMISSIONS.STOCKCHECK_VIEW, PERMISSIONS.WAREHOUSE_TASK_VIEW]), ctrl.pendingShortages)

// POST /api/warehouse-tasks/shortages/to-stockcheck-draft — 负责人审查后一键转为盘点任务草稿
router.post('/shortages/to-stockcheck-draft', requirePermission(PERMISSIONS.STOCKCHECK_CREATE), validateBody(z.object({
  shortageIds: z.array(z.number().int().positive()).min(1, '请至少选择一条待审查的异常记录').max(200),
  remark: z.string().max(200).optional().nullable(),
})), ctrl.convertShortagesToStockcheckDraft)

// GET /api/warehouse-tasks/shortages/:shortageId — 异常详情 + 本仓在库容器快照
router.get('/shortages/:shortageId', requireAnyPermission([PERMISSIONS.STOCKCHECK_VIEW, PERMISSIONS.WAREHOUSE_TASK_VIEW]), validatePositiveIntParam('shortageId', '异常编号'), ctrl.shortageDetail)

// POST /api/warehouse-tasks/shortages/:shortageId/dismiss — 负责人核实后关闭异常（无需盘点）
router.post('/shortages/:shortageId/dismiss', requireAnyPermission([PERMISSIONS.STOCKCHECK_CREATE, PERMISSIONS.STOCKCHECK_UPDATE]), validatePositiveIntParam('shortageId', '异常编号'), validateBody(z.object({
  remark: z.string().max(200).optional().nullable(),
})), ctrl.dismissShortage)

// GET /api/warehouse-tasks/:id/pick-suggestions
router.get('/:id/pick-suggestions', pdaSessionOptional(), requireAnyPermission([PERMISSIONS.WAREHOUSE_TASK_VIEW, PERMISSIONS.WAREHOUSE_TASK_PICK]), ctrl.pickSuggestions)

// GET /api/warehouse-tasks/:id/pick-route
router.get('/:id/pick-route', pdaSessionOptional(), requireAnyPermission([PERMISSIONS.WAREHOUSE_TASK_VIEW, PERMISSIONS.WAREHOUSE_TASK_PICK]), ctrl.pickRoute)

// GET /api/warehouse-tasks/:id/cancel-return-detail — 取消逆向归还详情
router.get('/:id/cancel-return-detail', pdaSessionOptional(), requirePermission(PERMISSIONS.WAREHOUSE_TASK_CANCEL_RETURN_VIEW), ctrl.cancelReturnDetail)

// GET /api/warehouse-tasks/:id/shortages — 查询单任务报缺记录
router.get('/:id/shortages', pdaSessionOptional(), requirePermission(PERMISSIONS.WAREHOUSE_TASK_VIEW), ctrl.taskShortages)

// POST /api/warehouse-tasks/:id/shortage-report — PDA 拣货现场登记实物短缺/破损异常（纯记录，不挂起订单）
router.post('/:id/shortage-report', requirePdaExecution(PERMISSIONS.WAREHOUSE_TASK_PICK), pdaOnly, pdaSessionRequired(), validateBody(z.object({
  itemId: z.number().int().positive('请选择受影响商品明细'),
  shortageQty: z.number().positive('异常数量必须大于 0').optional(),
  reasonType: z.enum(['missing', 'damaged', 'not_found']).default('missing'),
  remark: z.string().max(200).optional().nullable(),
})), ctrl.reportShortage)

// GET /api/warehouse-tasks/:id — 详情
router.get('/:id', pdaSessionOptional(), requirePermission(PERMISSIONS.WAREHOUSE_TASK_VIEW), ctrl.detail)

// PUT /api/warehouse-tasks/:id/assign — 分配操作员
router.put('/:id/assign', requirePermission(PERMISSIONS.WAREHOUSE_TASK_ASSIGN), validateBody(z.object({ userId: z.number().int().positive(), userName: z.string().min(1) })), ctrl.assign)

// POST /api/warehouse-tasks/:id/assign-sorting-bin — 主管受控补分配，不代替 PDA 扫码作业
router.post('/:id/assign-sorting-bin', requirePermission(PERMISSIONS.WAREHOUSE_TASK_ASSIGN), ctrl.assignSortingBin)

// PUT /api/warehouse-tasks/:id/start-picking — 开始备货（1→2）
router.put('/:id/start-picking', requirePdaExecution(PERMISSIONS.WAREHOUSE_TASK_PICK), pdaOnly, pdaSessionRequired(), ctrl.startPicking)

// PUT /api/warehouse-tasks/:id/items/:itemId/picked-qty — 已禁用（handler 直接返回 410）
// 仍补 requirePermission：保持「写接口一律带权限门」的全仓约定，避免日后有人复用该 handler
// 名或改回真实写逻辑时留下一个无鉴权的破窗。
router.put('/:id/items/:itemId/picked-qty', requirePermission(PERMISSIONS.WAREHOUSE_TASK_PICK), ctrl.pickedQtyDeprecated)

// PUT /api/warehouse-tasks/:id/ready — 拣货完成，待分拣（2→3）：仅允许拣货岗位和系统管理员提交
router.put('/:id/ready', requirePdaExecution(PERMISSIONS.WAREHOUSE_TASK_PICK), pdaOnly, pdaSessionRequired(), ctrl.readyToShip)

// GET /api/warehouse-tasks/:id/events — 任务事件历史
router.get('/:id/events', requirePermission(PERMISSIONS.WAREHOUSE_TASK_VIEW), ctrl.findEvents)

// GET /api/warehouse-tasks/:id/debug — 任务完整数据快照
router.get('/:id/debug', requirePermission(PERMISSIONS.WAREHOUSE_TASK_DEBUG), ctrl.debugSnapshot)

// PUT /api/warehouse-tasks/:id/sort-done — 分拣完成上报
router.put('/:id/sort-done', requirePdaExecution(PERMISSIONS.WAREHOUSE_TASK_SORT), pdaOnly, pdaSessionRequired(), ctrl.sortDone)

// PUT /api/warehouse-tasks/:id/check-done — 复核完成，待打包（4→5）
router.put('/:id/check-done', requirePdaExecution(PERMISSIONS.WAREHOUSE_TASK_CHECK_DONE), pdaOnly, pdaSessionRequired(), ctrl.checkDone)

// PUT /api/warehouse-tasks/:id/pack-done — 打包完成，待出库（5→6）
router.put('/:id/pack-done', requirePdaExecution(PERMISSIONS.WAREHOUSE_TASK_PACK_DONE), pdaOnly, pdaSessionRequired(), ctrl.packDone)

// POST /api/warehouse-tasks/:id/verify-return-barcode — 退货出库逐箱实物条码核对（持久化落库）
router.post('/:id/verify-return-barcode', requirePdaExecution(PERMISSIONS.WAREHOUSE_TASK_SHIP), pdaOnly, pdaSessionRequired(), validatePositiveIntParam('id', '任务编号'), validateBody(z.object({ barcode: z.string().trim().min(1, '请扫描实物条码').max(100) })), ctrl.verifyReturnBarcode)

// PUT /api/warehouse-tasks/:id/ship — 执行出库（6→7）
router.put('/:id/ship', requirePdaExecution(PERMISSIONS.WAREHOUSE_TASK_SHIP), pdaOnly, pdaSessionRequired(), ctrl.ship)

// 出库前拍照留证（所有出库订单出库前必传至少 1 张，出库后永久锁定不可删；上传与删除仅限 PDA 现场出库）
router.get('/:id/ship-photos', pdaSessionOptional(), requireAnyPermission([PERMISSIONS.WAREHOUSE_TASK_VIEW, PERMISSIONS.WAREHOUSE_TASK_SHIP, PERMISSIONS.SALE_ORDER_VIEW, PERMISSIONS.RETURN_ORDER_VIEW]), validatePositiveIntParam('id', '任务编号'), shipPhotos.listShipPhotosHandler)
router.post('/:id/ship-photos', requirePdaExecution(PERMISSIONS.WAREHOUSE_TASK_SHIP), pdaOnly, pdaSessionRequired(), validatePositiveIntParam('id', '任务编号'), shipPhotos.handleShipPhotoUpload, shipPhotos.uploadShipPhotoHandler)
router.get('/:id/ship-photos/:photoId/image', pdaSessionOptional(), requireAnyPermission([PERMISSIONS.WAREHOUSE_TASK_VIEW, PERMISSIONS.WAREHOUSE_TASK_SHIP, PERMISSIONS.SALE_ORDER_VIEW, PERMISSIONS.RETURN_ORDER_VIEW]), validatePositiveIntParam('id', '任务编号'), validatePositiveIntParam('photoId', '照片编号'), shipPhotos.getShipPhotoImageHandler)
router.delete('/:id/ship-photos/:photoId', requirePdaExecution(PERMISSIONS.WAREHOUSE_TASK_SHIP), pdaOnly, pdaSessionRequired(), validatePositiveIntParam('id', '任务编号'), validatePositiveIntParam('photoId', '照片编号'), shipPhotos.deleteShipPhotoHandler)

// PUT /api/warehouse-tasks/:id/check — 已关闭手动复核（handler 直接返回 410）
// 同 picked-qty：补 requirePermission 保持约定统一，防破窗。
router.put('/:id/check', requirePermission(PERMISSIONS.WAREHOUSE_TASK_CHECK), ctrl.manualCheckDeprecated)

// PUT /api/warehouse-tasks/:id/cancel — 取消任务（仅 ERP 后台，PDA 不允许调用）
router.put('/:id/cancel', requirePermission(PERMISSIONS.WAREHOUSE_TASK_CANCEL), (req, res, next) => {
  const client = (req.headers['x-client'] || '').toLowerCase()
  if (client === 'pda') {
    return next(new AppError('请在电脑端 ERP 中取消任务', 403, 'PDA_CANCEL_FORBIDDEN'))
  }
  next()
}, ctrl.cancel)

// PUT /api/warehouse-tasks/:id/priority — 修改优先级
router.put('/:id/priority', requirePermission(PERMISSIONS.WAREHOUSE_TASK_PRIORITY), validateBody(z.object({ priority: z.number().int().min(1).max(3) })), ctrl.updatePriority)

module.exports = router
