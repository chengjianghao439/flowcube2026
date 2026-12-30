const svc = require('./stockcheck.service')
const cycle = require('./stockcheck.cycle')
const AppError = require('../../utils/AppError')
const { successResponse } = require('../../utils/response')
const { getOperatorFromRequest } = require('../../utils/operator')
const { extractRequestKey } = require('../../utils/requestKey')
const list    = async(req,res,next)=>{ try{const rawStatus=req.query.status;const status=rawStatus!==undefined&&rawStatus!==''?Number(rawStatus):null;return successResponse(res,await svc.findAll({...require('../../utils/pagination').listPagination(req.query),keyword:req.query.keyword||'',status,warehouseId:req.query.warehouseId??null,scopeWarehouseIds:effectiveScopeOf(req)}),'查询成功')}catch(e){next(e)} }
const detail  = async(req,res,next)=>{ try{return successResponse(res,await svc.findById(+req.params.id,effectiveScopeOf(req)),'查询成功')}catch(e){next(e)} }
const create  = async(req,res,next)=>{ try{const op=getOperatorFromRequest(req);return successResponse(res,await svc.create({...req.body,operator:op,scopeWarehouseIds:req.user?.warehouseIds??null,requestKey:extractRequestKey(req)}),'创建成功',201)}catch(e){next(e)} }
const update  = async(_req,_res,next)=>{ return next(new AppError('ERP 手填盘点实盘已关闭：所有实盘数必须由 PDA 扫码登记', 410, 'STOCKCHECK_MANUAL_QTY_DISABLED')) }
const requestApproval = async(req,res,next)=>{ try{const data=await svc.requestApproval(+req.params.id,getOperatorFromRequest(req),req.user?.warehouseIds??null,req.pda?.warehouseId??null);return successResponse(res,data,'已提交审批')}catch(e){next(e)} }
const reviewOptions = req => ({ expectedReviewVersion: req.body?.expectedReviewVersion, requestKey: extractRequestKey(req) })
const approveDiff = async (req, res, next) => {
  try {
    const data = await svc.approveDiff(+req.params.id, getOperatorFromRequest(req), req.user.warehouseIds ?? null,
      req.pda?.warehouseId, reviewOptions(req))
    return successResponse(res, data, '已确认盘点结果，待 PDA 执行落账')
  } catch (e) { next(e) }
}
const rejectDiff = async (req, res, next) => {
  try {
    const data = await svc.rejectDiff(+req.params.id, { reason: req.body?.reason, operator: getOperatorFromRequest(req) },
      req.user.warehouseIds ?? null, req.pda?.warehouseId, reviewOptions(req))
    return successResponse(res, data, '已驳回，退回 PDA 重新盘点')
  } catch (e) { next(e) }
}
const registerSurplus = async(req,res,next)=>{ try{const data=await svc.registerSurplusEntry(+req.params.id,+req.params.itemId,req.body,getOperatorFromRequest(req),req.user?.warehouseIds??null,req.pda?.warehouseId??null,extractRequestKey(req));return successResponse(res,data,'已登记盘盈并生成待确认条码，请打印贴标并复扫',201)}catch(e){next(e)} }
const confirmSurplusBarcode = async(req,res,next)=>{ try{const data=await svc.confirmSurplusBarcode(+req.params.id,+req.params.surplusId,{barcode:req.body.barcode},req.user?.warehouseIds??null,req.pda?.warehouseId??null);return successResponse(res,data,'新建盘盈条码已复扫确认')}catch(e){next(e)} }
const submit  = async(req,res,next)=>{ try{await svc.submit(+req.params.id,getOperatorFromRequest(req),req.user?.warehouseIds??null,extractRequestKey(req),req.pda?.warehouseId??null);return successResponse(res,null,'盘点已执行，库存已同步调整')}catch(e){next(e)} }
const confirm = async(req,res,next)=>{ try{await svc.confirmDraft(+req.params.id,req.user?.warehouseIds??null);return successResponse(res,null,'盘点任务已下发')}catch(e){next(e)} }
const removeDraftItem = async(req,res,next)=>{ try{await svc.removeDraftItem(+req.params.id,+req.params.itemId,req.user?.warehouseIds??null);return successResponse(res,null,'已移除该盘点商品')}catch(e){next(e)} }
const cancelDraft = async (req, res, next) => {
  try {
    await svc.cancel(+req.params.id, req.user.warehouseIds ?? null, {
      draftOnly: true, operator: getOperatorFromRequest(req), requestKey: extractRequestKey(req),
    })
    return successResponse(res, null, '已取消草稿')
  } catch (e) { next(e) }
}
const cancel = async (req, res, next) => {
  try {
    await svc.cancel(+req.params.id, req.user.warehouseIds ?? null, {
      pdaWarehouseId: req.pda?.warehouseId, operator: getOperatorFromRequest(req), requestKey: extractRequestKey(req),
    })
    return successResponse(res, null, '已取消')
  } catch (e) { next(e) }
}
const refreshItem = async (req, res, next) => {
  try {
    const data = await svc.refreshItem(+req.params.id, +req.params.itemId, req.user.warehouseIds ?? null, {
      operator: getOperatorFromRequest(req), pdaWarehouseId: req.pda?.warehouseId,
      requestKey: extractRequestKey(req), expectedFormalVersion: req.body.expectedFormalVersion,
    })
    return successResponse(res, data, '账面数已刷新，请重新盘点该商品')
  } catch (e) { next(e) }
}
async function abcBasis(req, res, next) {
  try {
    const data = await cycle.getAbcBasis({
      warehouseId: req.query.warehouseId, scopeWarehouseIds: req.user?.warehouseIds ?? null,
    })
    return successResponse(res, data, '查询成功')
  } catch (error) { next(error) }
}
async function recomputeAbc(req, res, next) {
  try {
    const { warehouseId, metricType, windowDays, expectedVersion } = req.body ?? {}
    const result = await cycle.recomputeAbc({
      warehouseId, metricType, windowDays, expectedVersion, scopeWarehouseIds: req.user?.warehouseIds ?? null,
    })
    return successResponse(res, result, 'ABC 已重算')
  } catch (error) { next(error) }
}
async function listAbc(req, res, next) {
  try {
    const { warehouseId, abcClass, keyword, page, pageSize, snapshotId } = req.query
    const data = await cycle.listAbc({
      warehouseId, abcClass, keyword, page, pageSize, snapshotId, scopeWarehouseIds: req.user?.warehouseIds ?? null,
    })
    return successResponse(res, data, '查询成功')
  } catch (error) { next(error) }
}
async function cycleCandidates(req, res, next) {
  try {
    const { warehouseId, scopeType, scopeValue } = req.query
    const data = await cycle.getCycleCandidates({ warehouseId, scopeType, scopeValue, scopeWarehouseIds: req.user?.warehouseIds ?? null })
    return successResponse(res, data, '查询成功')
  } catch (error) { next(error) }
}
async function cycleRules(req, res, next) {
  try {
    const data = await cycle.getCycleRules({ warehouseId: req.query.warehouseId, scopeWarehouseIds: req.user?.warehouseIds ?? null })
    return successResponse(res, data, '查询成功')
  } catch (error) { next(error) }
}
async function saveCycleRules(req, res, next) {
  try {
    const { warehouseId, rules, expectedVersion } = req.body
    const data = await cycle.saveCycleRules({ warehouseId, rules, expectedVersion, scopeWarehouseIds: req.user?.warehouseIds })
    return successResponse(res, data, '规则已保存')
  } catch (error) { next(error) }
}
async function coverage(req, res, next) {
  try {
    const data = await cycle.getCoverage({ warehouseId: req.query.warehouseId, scopeWarehouseIds: req.user?.warehouseIds ?? null })
    return successResponse(res, data, '查询成功')
  } catch (error) { next(error) }
}
const effectiveScopeOf = (req) => {
  const userScope = req.user?.warehouseIds ?? null
  const pdaWh = req.pda?.warehouseId ?? null
  if (pdaWh == null) return userScope
  const id = Number(pdaWh)
  if (!Number.isFinite(id) || id <= 0) return []
  if (Array.isArray(userScope)) return userScope.map(Number).includes(id) ? [id] : []
  return [id]
}
const pendingScanChecks = async(req,res,next)=>{ try{return successResponse(res,await svc.listPendingScanChecks(effectiveScopeOf(req)),'查询成功')}catch(e){next(e)} }
const scanItems = async(req,res,next)=>{ try{return successResponse(res,await svc.getScanItems(+req.params.id,effectiveScopeOf(req)),'查询成功')}catch(e){next(e)} }
const saveItemScans = async(req,res,next)=>{ try{const data=await svc.saveItemContainerScans(+req.params.id,+req.params.itemId,req.body.scans,getOperatorFromRequest(req),req.user?.warehouseIds??null,require('../../utils/requestKey').extractRequestKey(req),req.pda?.warehouseId??null,req.body.expectedFormalVersion??null);return successResponse(res,data,`已记录 ${data.scannedContainers} 个条码`)}catch(e){next(e)} }
const saveLocationScans = async(req,res,next)=>{ try{const data=await svc.saveLocationContainerScans(+req.params.id,+req.params.locationId,req.body.scans,getOperatorFromRequest(req),req.user?.warehouseIds??null,extractRequestKey(req),req.pda?.warehouseId??null,req.body.expectedFormalVersion??null);const msg=data.mismatchCount>0?`库位 ${data.locationCode} 已记录 ${data.savedCount} 个条码（发现 ${data.mismatchCount} 个串位货）`:`库位 ${data.locationCode} 已记录 ${data.savedCount} 个条码`;return successResponse(res,data,msg)}catch(e){next(e)} }
module.exports = { list, detail, create, confirm, removeDraftItem, update, requestApproval, approveDiff, rejectDiff, registerSurplus, confirmSurplusBarcode, submit, refreshItem, cancelDraft, cancel, recomputeAbc, abcBasis, listAbc, cycleCandidates, cycleRules, saveCycleRules, coverage, pendingScanChecks, scanItems, saveItemScans, saveLocationScans }
