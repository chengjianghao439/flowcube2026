const svc = require('./warehouse-tasks.service')
const { successResponse } = require('../../utils/response')
const { extractRequestKey } = require('../../utils/requestKey')
const { getOperatorFromRequest } = require('../../utils/operator')
const { WT_STATUS_NAME } = require('../../constants/warehouseTaskStatus')
const { hasPermission } = require('../../middleware/auth')
const { PERMISSIONS } = require('../../constants/permissions')

// 单据级数据权限（2026-08-21 审计高危修复）：限仓用户只能访问自己仓库的任务。
// 所有涉及 taskId 的接口都取 req.user.warehouseIds 传给 service 层做 assertInScope。
const scopeOf = (req) => req.user?.warehouseIds ?? null
// PDA 作业接口另取设备绑定仓库，service 层校验与任务仓库一致（防跨仓出库/拣货）
const pdaWarehouseOf = (req) => req.pda?.warehouseId ?? null
// PDA 读接口同时受设备绑定仓库约束（与用户范围求交集）
const effectiveScopeOf = (req) => {
  const userScope = scopeOf(req)
  const pdaWh = pdaWarehouseOf(req)
  if (pdaWh == null) return userScope
  const id = Number(pdaWh)
  if (!Number.isFinite(id) || id <= 0) return []
  if (Array.isArray(userScope)) return userScope.map(Number).includes(id) ? [id] : []
  return [id]
}

const list = async(req,res,next)=>{ try{const{page=1,pageSize=20,keyword='',status,warehouseId}=req.query;const data=await svc.findAll({...require('../../utils/pagination').listPagination({ page, pageSize }),keyword,status:status?+status:null,warehouseId:warehouseId?+warehouseId:null,scopeWarehouseIds:effectiveScopeOf(req)});return successResponse(res,data,'查询成功')}catch(e){next(e)} }
const myTasks = async(req,res,next)=>{ try{const hasPaging=req.query.page!==undefined||req.query.pageSize!==undefined;const options=hasPaging?{page:req.query.page?+req.query.page:1,pageSize:req.query.pageSize?+req.query.pageSize:undefined}:null;return successResponse(res,await svc.findMyTasks(effectiveScopeOf(req),options),'查询成功')}catch(e){next(e)} }
const myTaskSkuSummary = async(req,res,next)=>{ try{return successResponse(res,await svc.findMyTaskSkuSummary(effectiveScopeOf(req)),'查询成功')}catch(e){next(e)} }
const mySkuPickDetail = async(req,res,next)=>{ try{return successResponse(res,await svc.getMySkuPickDetail(+req.params.productId, effectiveScopeOf(req)),'查询成功')}catch(e){next(e)} }
const stats = async(req,res,next)=>{ try{return successResponse(res,await svc.getTaskStats(effectiveScopeOf(req), req.query?.warehouseId ?? null),'查询成功')}catch(e){next(e)} }
const listAwaitingSortingBin = async(req,res,next)=>{ try{const{page=1,pageSize=20,warehouseId,taskId}=req.query;return successResponse(res,await svc.listAwaitingSortingBin({page:+page,pageSize:+pageSize,warehouseId:warehouseId?+warehouseId:null,taskId:taskId?+taskId:null,scopeWarehouseIds:effectiveScopeOf(req)}),'查询成功')}catch(e){next(e)} }
const pickSuggestions = async(req,res,next)=>{ try{return successResponse(res,await svc.getPickSuggestions(+req.params.id, effectiveScopeOf(req)))}catch(e){next(e)} }
const pickRoute = async(req,res,next)=>{ try{return successResponse(res,await svc.getPickRoute(+req.params.id, effectiveScopeOf(req)))}catch(e){next(e)} }
// 列表按用户范围 + PDA 设备绑定仓库取交集：设备仓过滤与 ship 的校验同源，
// 否则不限仓账号在单仓 PDA 上会看到别的仓的返货单，点了再被拒。
const returnOutPending = async(req,res,next)=>{ try{const{page,pageSize}=req.query;return successResponse(res,await svc.listReturnOutPending({scopeWarehouseIds:effectiveScopeOf(req),warehouseId:pdaWarehouseOf(req),page:page?+page:undefined,pageSize:pageSize?+pageSize:undefined}),'查询成功')}catch(e){next(e)} }
const purchaseReturnQueue = async(req,res,next)=>{ try{const{stage='active',keyword='',page,pageSize}=req.query;return successResponse(res,await svc.listPurchaseReturnQueue({scopeWarehouseIds:effectiveScopeOf(req),warehouseId:pdaWarehouseOf(req),stage:String(stage||'active'),keyword:String(keyword||''),page:page?+page:undefined,pageSize:pageSize?+pageSize:undefined}),'查询成功')}catch(e){next(e)} }
const verifyReturnBarcode = async(req,res,next)=>{ try{const data=await svc.verifyReturnBarcode(+req.params.id,{barcode:req.body.barcode},getOperatorFromRequest(req),{scopeWarehouseIds:scopeOf(req),pdaWarehouseId:pdaWarehouseOf(req),deviceId:req.pda?.deviceId??null});return successResponse(res,data,data.allVerified?'全部实物条码已核对完成':'实物条码已核对')}catch(e){next(e)} }
const pendingCancelReturns = async(req,res,next)=>{ try{const{warehouseId}=req.query;return successResponse(res,await svc.listPendingCancelReturns(warehouseId?+warehouseId:null, effectiveScopeOf(req)),'查询成功')}catch(e){next(e)} }
const cancelReturnDetail = async(req,res,next)=>{ try{return successResponse(res,await svc.getCancelReturnDetail(+req.params.id, effectiveScopeOf(req)),'查询成功')}catch(e){next(e)} }
const detail = async(req,res,next)=>{ try{return successResponse(res,await svc.findById(+req.params.id, effectiveScopeOf(req)),'查询成功')}catch(e){next(e)} }
const assign = async(req,res,next)=>{ try{await svc.assign(+req.params.id,req.body,scopeOf(req));return successResponse(res,null,'已分配')}catch(e){next(e)} }
const assignSortingBin = async(req,res,next)=>{ try{const data=await svc.assignSortingBin(+req.params.id,{requestKey:extractRequestKey(req),userId:req.user?.userId??null,operatorName:getOperatorFromRequest(req).realName,scopeWarehouseIds:scopeOf(req)});return successResponse(res,data,'分拣格已补分配')}catch(e){next(e)} }
const startPicking = async(req,res,next)=>{ try{await svc.startPicking(+req.params.id,{scopeWarehouseIds:scopeOf(req),pdaWarehouseId:pdaWarehouseOf(req)});return successResponse(res,null,'备货已开始')}catch(e){next(e)} }
const pickedQtyDeprecated = (req,res)=>res.status(410).json({success:false,code:'WAREHOUSE_TASK_PICKED_QTY_GONE',message:'该接口已废弃，请使用 PDA 拣货扫码路径 POST /api/scan-logs',data:null})
const readyToShip = async (req, res, next) => {
  try {
    const data = await svc.readyToShip(+req.params.id, {
      requestKey: extractRequestKey(req), userId: req.user?.userId ?? null,
      scopeWarehouseIds: scopeOf(req), pdaWarehouseId: pdaWarehouseOf(req),
    })
    const statusName = WT_STATUS_NAME[data?.status]
    return successResponse(res, data, statusName ? `已标记为${statusName}` : '已完成拣货')
  } catch (e) { next(e) }
}
const findEvents = async(req,res,next)=>{ try{return successResponse(res,await svc.findEvents(+req.params.id, scopeOf(req), { canViewSaleAmounts: hasPermission(req,PERMISSIONS.SALE_ORDER_VIEW), canViewPurchaseAmounts: hasPermission(req,PERMISSIONS.PURCHASE_ORDER_VIEW) }),'ok')}catch(e){next(e)} }
const debugSnapshot = async(req,res,next)=>{ try{return successResponse(res,await svc.getDebugSnapshot(+req.params.id, scopeOf(req)),'任务数据快照')}catch(e){next(e)} }
const sortDone = async(req,res,next)=>{ try{const sortedItems=req.body?.items??null;const result=await svc.sortTask(+req.params.id,sortedItems,{requestKey:extractRequestKey(req),userId:req.user?.userId??null,operatorName:getOperatorFromRequest(req).realName,scopeWarehouseIds:scopeOf(req),pdaWarehouseId:pdaWarehouseOf(req)});const msg=result.allSorted?'分拣完成，已进入待复核':`分拣进度 ${result.progress}，继续操作`;return successResponse(res,result,msg)}catch(e){next(e)} }
const checkDone = async(req,res,next)=>{ try{await svc.checkDone(+req.params.id,{requestKey:extractRequestKey(req),userId:req.user?.userId??null,scopeWarehouseIds:scopeOf(req),pdaWarehouseId:pdaWarehouseOf(req)});return successResponse(res,null,'已标记为待打包')}catch(e){next(e)} }
const packDone = async(req,res,next)=>{ try{const data=await svc.packDone(+req.params.id,{requestKey:extractRequestKey(req),userId:req.user?.userId??null,scopeWarehouseIds:scopeOf(req),pdaWarehouseId:pdaWarehouseOf(req)});return successResponse(res,data,'已标记为待出库')}catch(e){next(e)} }
const ship = async(req,res,next)=>{ try{const taskId=+req.params.id;const pdaWh=pdaWarehouseOf(req);const hideCreditAmounts=pdaWh!=null||(!hasPermission(req,PERMISSIONS.SALE_ORDER_VIEW)&&!hasPermission(req,PERMISSIONS.SALE_CREDIT_VIEW));const data=await svc.ship(taskId,getOperatorFromRequest(req),null,{requestKey:extractRequestKey(req),scopeWarehouseIds:scopeOf(req),pdaWarehouseId:pdaWh,hideCreditAmounts});return successResponse(res,data,'出库成功')}catch(e){next(e)} }
const manualCheckDeprecated = (req,res)=>res.status(410).json({success:false,code:'WAREHOUSE_TASK_MANUAL_CHECK_GONE',message:'该接口已废弃，请使用 PDA 复核扫码路径 POST /api/scan-logs/check',data:null})
const cancel = async(req,res,next)=>{ try{await svc.cancel(+req.params.id,{operator:getOperatorFromRequest(req),scopeWarehouseIds:scopeOf(req)});return successResponse(res,null,'任务已取消')}catch(e){next(e)} }
const updatePriority = async(req,res,next)=>{ try{await svc.updatePriority(+req.params.id,req.body.priority,scopeOf(req));return successResponse(res,null,'优先级已更新')}catch(e){next(e)} }
const pendingAdjustments = async(req,res,next)=>{ try{const{warehouseId}=req.query;return successResponse(res,await svc.listPendingAdjustments(warehouseId?+warehouseId:null, effectiveScopeOf(req)),'查询成功')}catch(e){next(e)} }
const adjustmentDetail = async(req,res,next)=>{ try{return successResponse(res,await svc.getAdjustmentDetail(+req.params.id, effectiveScopeOf(req)),'查询成功')}catch(e){next(e)} }
const confirmAdjustmentPackageVoid = async(req,res,next)=>{ try{const result=await svc.confirmPackageVoid(+req.params.voidId,{requestKey:extractRequestKey(req),operator:getOperatorFromRequest(req),scopeWarehouseIds:scopeOf(req),pdaWarehouseId:pdaWarehouseOf(req)});return successResponse(res,result,result.finalized?'改单已全部确认完成':'已确认拆箱')}catch(e){next(e)} }
const confirmAdjustmentContainerReturn = async(req,res,next)=>{ try{const targetLocationId=req.body?.targetLocationId?+req.body.targetLocationId:null;const result=await svc.confirmContainerReturn(+req.params.returnId,{requestKey:extractRequestKey(req),targetLocationId,operator:getOperatorFromRequest(req),scopeWarehouseIds:scopeOf(req),pdaWarehouseId:pdaWarehouseOf(req)});return successResponse(res,result,result.finalized?'改单已全部确认完成':'已确认归还')}catch(e){next(e)} }
const pendingAdjustmentRequests = async(req,res,next)=>{ try{const{warehouseId}=req.query;const data=await require('../sale/sale.adjustment-requests').listPendingAdjustmentRequests(warehouseId?+warehouseId:null, effectiveScopeOf(req));return successResponse(res,data,'查询成功')}catch(e){next(e)} }
const reportAdjustmentIntercept = async(req,res,next)=>{ try{const result=await require('../sale/sale.service').reportAdjustmentIntercept(+req.params.requestId,{interceptable:req.body?.interceptable,remark:req.body?.remark??null,operator:getOperatorFromRequest(req),requestKey:extractRequestKey(req),scopeWarehouseIds:scopeOf(req),pdaWarehouseId:pdaWarehouseOf(req),deviceId:req.pda?.deviceId??null});return successResponse(res,result,result.interceptable?'已回报现场可截停，等待 ERP 确认生效':'已回报无法截停，等待 ERP 终止改单')}catch(e){next(e)} }
const approveAdjustmentRequest = async(_req,res)=>res.status(410).json({success:false,code:'ADJUSTMENT_PDA_DECISION_MOVED',message:'PDA 不能直接批准销售改单：请先在 PDA 回报现场可否截停，再由 ERP 确认改单生效',data:null})
const rejectAdjustmentRequest = async(_req,res)=>res.status(410).json({success:false,code:'ADJUSTMENT_PDA_DECISION_MOVED',message:'PDA 不能直接拒绝销售改单：请在 PDA 回报现场无法截停及原因，由 ERP 决定终止改单',data:null})
const listShortages = async(req,res,next)=>{ try{const rawStatus=req.query?.status;const status=rawStatus!==undefined&&rawStatus!==''?Number(rawStatus):null;return successResponse(res,await svc.listShortagesPaged({...require('../../utils/pagination').listPagination(req.query),status,reasonType:req.query.reasonType||null,warehouseId:req.query.warehouseId??null,keyword:req.query.keyword||'',scopeWarehouseIds:effectiveScopeOf(req)}),'查询成功')}catch(e){next(e)} }
const shortageDetail = async(req,res,next)=>{ try{return successResponse(res,await svc.getShortageDetail(+req.params.shortageId,effectiveScopeOf(req)),'查询成功')}catch(e){next(e)} }
const pendingShortages = async(req,res,next)=>{ try{const saleOrderId=req.query?.saleOrderId?+req.query.saleOrderId:null;const data=await svc.listShortages({saleOrderId,status:1,scopeWarehouseIds:effectiveScopeOf(req)});return successResponse(res,data,'查询成功')}catch(e){next(e)} }
const taskShortages = async(req,res,next)=>{ try{const data=await svc.listShortages({taskId:+req.params.id,scopeWarehouseIds:effectiveScopeOf(req)});return successResponse(res,data,'查询成功')}catch(e){next(e)} }
const reportShortage = async(req,res,next)=>{ try{const data=await svc.reportShortage(+req.params.id,{...req.body,requestKey:extractRequestKey(req),operator:getOperatorFromRequest(req),scopeWarehouseIds:scopeOf(req),pdaWarehouseId:pdaWarehouseOf(req)});return successResponse(res,data,'已登记现场异常，等待负责人审查',201)}catch(e){next(e)} }
const convertShortagesToStockcheckDraft = async(req,res,next)=>{ try{const data=await svc.convertShortagesToStockcheckDraft({...req.body,requestKey:extractRequestKey(req),operator:getOperatorFromRequest(req),scopeWarehouseIds:scopeOf(req)});return successResponse(res,data,`已生成盘点任务草稿 ${data.checkNo}`,201)}catch(e){next(e)} }
const dismissShortage = async(req,res,next)=>{ try{const data=await svc.dismissShortage(+req.params.shortageId,{...req.body,requestKey:extractRequestKey(req),operator:getOperatorFromRequest(req),scopeWarehouseIds:scopeOf(req)});return successResponse(res,data,'已关闭该异常记录')}catch(e){next(e)} }

module.exports = { list, myTasks, myTaskSkuSummary, mySkuPickDetail, stats, listAwaitingSortingBin, pickSuggestions, pickRoute, returnOutPending, purchaseReturnQueue, verifyReturnBarcode, pendingCancelReturns, cancelReturnDetail, detail, assign, assignSortingBin, startPicking, pickedQtyDeprecated, readyToShip, findEvents, debugSnapshot, sortDone, checkDone, packDone, ship, manualCheckDeprecated, cancel, updatePriority, pendingAdjustments, adjustmentDetail, confirmAdjustmentPackageVoid, confirmAdjustmentContainerReturn, pendingAdjustmentRequests, reportAdjustmentIntercept, approveAdjustmentRequest, rejectAdjustmentRequest, listShortages, shortageDetail, pendingShortages, taskShortages, reportShortage, convertShortagesToStockcheckDraft, dismissShortage }
