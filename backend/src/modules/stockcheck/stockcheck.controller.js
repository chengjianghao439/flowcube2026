const svc = require('./stockcheck.service')
const cycle = require('./stockcheck.cycle')
const { successResponse } = require('../../utils/response')
const { getOperatorFromRequest } = require('../../utils/operator')
const { extractRequestKey } = require('../../utils/requestKey')
const list    = async(req,res,next)=>{ try{const rawStatus=req.query.status;const status=rawStatus!==undefined&&rawStatus!==''?Number(rawStatus):null;return successResponse(res,await svc.findAll({page:+req.query.page||1,pageSize:+req.query.pageSize||20,keyword:req.query.keyword||'',status,warehouseId:req.query.warehouseId??null,scopeWarehouseIds:effectiveScopeOf(req)}),'查询成功')}catch(e){next(e)} }
const detail  = async(req,res,next)=>{ try{return successResponse(res,await svc.findById(+req.params.id,req.user?.warehouseIds??null),'查询成功')}catch(e){next(e)} }
const create  = async(req,res,next)=>{ try{const op=getOperatorFromRequest(req);return successResponse(res,await svc.create({...req.body,operator:op,scopeWarehouseIds:req.user?.warehouseIds??null,requestKey:extractRequestKey(req)}),'创建成功',201)}catch(e){next(e)} }
const update  = async(req,res,next)=>{ try{await svc.updateItems(+req.params.id,req.body.items,req.user?.warehouseIds??null);return successResponse(res,null,'保存成功')}catch(e){next(e)} }
const submit  = async(req,res,next)=>{ try{await svc.submit(+req.params.id,getOperatorFromRequest(req),req.user?.warehouseIds??null,extractRequestKey(req));return successResponse(res,null,'盘点已提交，库存已同步调整')}catch(e){next(e)} }
const confirm = async(req,res,next)=>{ try{await svc.confirmDraft(+req.params.id,req.user?.warehouseIds??null);return successResponse(res,null,'盘点任务已下发')}catch(e){next(e)} }
const removeDraftItem = async(req,res,next)=>{ try{await svc.removeDraftItem(+req.params.id,+req.params.itemId,req.user?.warehouseIds??null);return successResponse(res,null,'已移除该盘点商品')}catch(e){next(e)} }
const cancel  = async(req,res,next)=>{ try{await svc.cancel(+req.params.id,req.user?.warehouseIds??null);return successResponse(res,null,'已取消')}catch(e){next(e)} }
const refreshItem = async(req,res,next)=>{ try{const data=await svc.refreshItem(+req.params.id,+req.params.itemId,req.user?.warehouseIds??null);return successResponse(res,data,'账面数已刷新，请重新盘点该商品')}catch(e){next(e)} }
const recomputeAbc = async(req,res,next)=>{ try{return successResponse(res,await cycle.recomputeAbc({ warehouseId:+req.body.warehouseId, metricType:req.body.metricType||'sold_value', windowDays:+req.body.windowDays||90, scopeWarehouseIds:req.user?.warehouseIds??null }),'ABC 已重算')}catch(e){next(e)} }
const listAbc = async(req,res,next)=>{ try{return successResponse(res,await cycle.listAbc({ warehouseId:req.query.warehouseId?+req.query.warehouseId:null, abcClass:req.query.abcClass||null, scopeWarehouseIds:req.user?.warehouseIds??null }),'查询成功')}catch(e){next(e)} }
const cycleCandidates = async(req,res,next)=>{ try{return successResponse(res,await cycle.getCycleCandidates({ warehouseId:+req.query.warehouseId, scopeType:req.query.scopeType||'abc', scopeValue:req.query.scopeValue||'A', scopeWarehouseIds:req.user?.warehouseIds??null }),'查询成功')}catch(e){next(e)} }
const cycleRules = async(req,res,next)=>{ try{return successResponse(res,await cycle.getCycleRules({ warehouseId:req.query.warehouseId?+req.query.warehouseId:0, scopeWarehouseIds:req.user?.warehouseIds??null }),'查询成功')}catch(e){next(e)} }
const saveCycleRules = async(req,res,next)=>{ try{return successResponse(res,await cycle.saveCycleRules({ warehouseId:req.body.warehouseId?+req.body.warehouseId:0, rules:req.body.rules, scopeWarehouseIds:req.user?.warehouseIds }),'规则已保存')}catch(e){next(e)} }
const coverage = async(req,res,next)=>{ try{return successResponse(res,await cycle.getCoverage({ warehouseId:req.query.warehouseId?+req.query.warehouseId:null, scopeWarehouseIds:req.user?.warehouseIds??null }),'查询成功')}catch(e){next(e)} }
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
const saveItemScans = async(req,res,next)=>{ try{const data=await svc.saveItemContainerScans(+req.params.id,+req.params.itemId,req.body.scans,getOperatorFromRequest(req),req.user?.warehouseIds??null,require('../../utils/requestKey').extractRequestKey(req),req.pda?.warehouseId??null);return successResponse(res,data,`已记录 ${data.scannedContainers} 个条码`)}catch(e){next(e)} }
const saveLocationScans = async(req,res,next)=>{ try{const data=await svc.saveLocationContainerScans(+req.params.id,+req.params.locationId,req.body.scans,getOperatorFromRequest(req),req.user?.warehouseIds??null,extractRequestKey(req),req.pda?.warehouseId??null);const msg=data.mismatchCount>0?`库位 ${data.locationCode} 已记录 ${data.savedCount} 个条码（发现 ${data.mismatchCount} 个串位货）`:`库位 ${data.locationCode} 已记录 ${data.savedCount} 个条码`;return successResponse(res,data,msg)}catch(e){next(e)} }
module.exports = { list, detail, create, confirm, removeDraftItem, update, submit, refreshItem, cancel, recomputeAbc, listAbc, cycleCandidates, cycleRules, saveCycleRules, coverage, pendingScanChecks, scanItems, saveItemScans, saveLocationScans }
