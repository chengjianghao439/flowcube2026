const { extractRequestKey } = require('../../utils/requestKey')
const { getOperatorFromRequest } = require('../../utils/operator')
const svc = require('./sorting-bins.service')
const { successResponse } = require('../../utils/response')

const scopeOf = (req) => req.user?.warehouseIds ?? null
const effectiveScopeOf = (req) => {
  const userScope = scopeOf(req)
  const pdaWh = req.pda?.warehouseId ?? null
  if (pdaWh == null) return userScope
  const id = Number(pdaWh)
  if (!Number.isFinite(id) || id <= 0) return []
  if (Array.isArray(userScope)) return userScope.map(Number).includes(id) ? [id] : []
  return [id]
}

async function scan(req, res, next) {
  try {
    const { code } = req.query
    if (!code) return res.status(400).json({ success: false, message: '条码不能为空', data: null })
    const data = await svc.scanProduct(String(code), effectiveScopeOf(req))
    return successResponse(res, data, '查询成功')
  } catch (error) {
    return next(error)
  }
}
const listAllWarehouses = async(req,res,next)=>{ try{const{keyword='',status,warehouseId}=req.query;const data=await svc.findAllWarehouses({keyword,status:status?+status:null,warehouseId:warehouseId?+warehouseId:null,scopeWarehouseIds:effectiveScopeOf(req)});return successResponse(res,data,'查询成功')}catch(e){next(e)} }
const listByWarehouse = async(req,res,next)=>{ try{const data=await svc.findAll(+req.params.warehouseId,effectiveScopeOf(req));return successResponse(res,data,'查询成功')}catch(e){next(e)} }
const detail = async(req,res,next)=>{ try{const data=await svc.getBinDetail(+req.params.id,effectiveScopeOf(req));return successResponse(res,data,'查询成功')}catch(e){next(e)} }
const create = async(req,res,next)=>{ try{const data=await svc.create(req.body,scopeOf(req));return successResponse(res,data,'分拣格已创建')}catch(e){next(e)} }
const batchCreate = async(req,res,next)=>{ try{const data=await svc.batchCreate(req.body,scopeOf(req));return successResponse(res,data,`已创建 ${data.length} 个分拣格`)}catch(e){next(e)} }
const update = async(req,res,next)=>{ try{await svc.update(+req.params.id,req.body,scopeOf(req));return successResponse(res,null,'已更新')}catch(e){next(e)} }
const forceRelease = async(req,res,next)=>{ try{await svc.forceRelease(+req.params.id,scopeOf(req));return successResponse(res,null,'分拣格已释放')}catch(e){next(e)} }
const remove = async(req,res,next)=>{ try{await svc.remove(+req.params.id,scopeOf(req));return successResponse(res,null,'已删除')}catch(e){next(e)} }
async function autoAssign(req, res, next) {
  try {
    const { autoAssignWaitingTasks } = require('../warehouse-tasks/warehouse-tasks.sorting-bin')
    const data = await autoAssignWaitingTasks({
      warehouseId: req.body.warehouseId ?? req.pda.warehouseId,
      scopeWarehouseIds: effectiveScopeOf(req),
      requestKey: extractRequestKey(req),
      userId: req.user.userId,
      operatorName: getOperatorFromRequest(req).realName,
    })
    return successResponse(res, data, '操作成功')
  } catch (error) {
    return next(error)
  }
}

module.exports = { scan, detail, listAllWarehouses, listByWarehouse, create, batchCreate, update, forceRelease, remove, autoAssign }
