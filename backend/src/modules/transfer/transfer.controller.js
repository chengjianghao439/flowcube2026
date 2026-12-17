const svc = require('./transfer.service')
const { successResponse } = require('../../utils/response')
const { getOperatorFromRequest } = require('../../utils/operator')
const { extractRequestKey } = require('../../utils/requestKey')

const effectiveScopeOf = (req) => {
  const userScope = req.user?.warehouseIds ?? null
  const pdaWh = req.pda?.warehouseId ?? null
  if (pdaWh == null) return userScope
  const id = Number(pdaWh)
  if (!Number.isFinite(id) || id <= 0) return []
  if (Array.isArray(userScope)) return userScope.map(Number).includes(id) ? [id] : []
  return [id]
}

/** status 支持单值、逗号分隔（?status=2,3）或数组（?status=2&status=3），过滤掉非法值 */
function normalizeStatusParam(raw) {
  if (raw === undefined || raw === null || raw === '') return null
  const parts = (Array.isArray(raw) ? raw : String(raw).split(','))
    .map(v => +String(v).trim())
    .filter(n => Number.isInteger(n) && n > 0)
  const unique = [...new Set(parts)]
  if (!unique.length) return null
  return unique.length === 1 ? unique[0] : unique
}

const list = async(req,res,next)=>{ try{return successResponse(res,await svc.findAll({...require('../../utils/pagination').listPagination(req.query),keyword:req.query.keyword||'',status:normalizeStatusParam(req.query.status),productId:req.query.productId?+req.query.productId:null,warehouseId:req.query.warehouseId?+req.query.warehouseId:null,operatorId:req.query.operatorId?+req.query.operatorId:null,startDate:req.query.startDate||null,endDate:req.query.endDate||null,remark:req.query.remark||null,scopeWarehouseIds:effectiveScopeOf(req)}),'查询成功')}catch(e){next(e)} }
const detail = async(req,res,next)=>{ try{return successResponse(res,await svc.findById(req.params.id,effectiveScopeOf(req)),'查询成功')}catch(e){next(e)} }
const create = async(req,res,next)=>{ try{const op=getOperatorFromRequest(req);return successResponse(res,await svc.create({...req.body,operator:op,scopeWarehouseIds:req.user?.warehouseIds??null,requestKey:extractRequestKey(req)}),'创建成功',201)}catch(e){next(e)} }
const update = async(req,res,next)=>{ try{const op=getOperatorFromRequest(req);return successResponse(res,await svc.update(req.params.id,{...req.body,operator:op,scopeWarehouseIds:req.user?.warehouseIds??null}),'保存成功')}catch(e){next(e)} }
const confirm = async(req,res,next)=>{ try{await svc.confirm(req.params.id,getOperatorFromRequest(req),req.user?.warehouseIds??null);return successResponse(res,null,'已确认并派发到 PDA')}catch(e){next(e)} }
const scanOut = async(req,res,next)=>{ try{const op=getOperatorFromRequest(req);return successResponse(res,await svc.scanOut(req.params.id,req.body,op,extractRequestKey(req),req.user?.warehouseIds??null,req.pda?.warehouseId??null),'出库成功')}catch(e){next(e)} }
const scanIn  = async(req,res,next)=>{ try{const op=getOperatorFromRequest(req);return successResponse(res,await svc.scanIn(req.params.id,req.body,op,extractRequestKey(req),req.user?.warehouseIds??null,req.pda?.warehouseId??null),'入库成功')}catch(e){next(e)} }
const cancel = async(req,res,next)=>{ try{await svc.cancel(req.params.id,getOperatorFromRequest(req),req.user?.warehouseIds??null);return successResponse(res,null,'已取消')}catch(e){next(e)} }
const forceCloseInTransit = async(req,res,next)=>{ try{await svc.forceCloseInTransit(req.params.id,getOperatorFromRequest(req),{reason:req.body?.reason},req.user?.warehouseIds??null);return successResponse(res,null,'已短发结案')}catch(e){next(e)} }
const reportDiscrepancy = async(req,res,next)=>{ try{return successResponse(res,await svc.reportDiscrepancy(req.params.id,{reason:req.body?.reason,responsibleWarehouseId:req.body?.responsibleWarehouseId??null},getOperatorFromRequest(req),{scopeWarehouseIds:req.user?.warehouseIds??null,pdaWarehouseId:req.pda?.warehouseId??null,deviceId:req.pda?.deviceId??null,requestKey:extractRequestKey(req)}),'已提交到货差异，等待 ERP 审批')}catch(e){next(e)} }
const approveDiscrepancy = async(req,res,next)=>{ try{return successResponse(res,await svc.approveDiscrepancy(req.params.id,getOperatorFromRequest(req),req.user?.warehouseIds??null),'已批准到货差异，请由调入仓 PDA 执行损耗核销')}catch(e){next(e)} }
const rejectDiscrepancy = async(req,res,next)=>{ try{return successResponse(res,await svc.rejectDiscrepancy(req.params.id,{reason:req.body?.reason},getOperatorFromRequest(req),req.user?.warehouseIds??null),'已驳回到货差异')}catch(e){next(e)} }
const executeDiscrepancy = async(req,res,next)=>{ try{return successResponse(res,await svc.executeDiscrepancy(req.params.id,getOperatorFromRequest(req),{scopeWarehouseIds:req.user?.warehouseIds??null,pdaWarehouseId:req.pda?.warehouseId??null,deviceId:req.pda?.deviceId??null,requestKey:extractRequestKey(req)}),'已完成到货差异损耗核销')}catch(e){next(e)} }

module.exports = { list, detail, create, update, confirm, scanOut, scanIn, cancel, forceCloseInTransit, reportDiscrepancy, approveDiscrepancy, rejectDiscrepancy, executeDiscrepancy }
