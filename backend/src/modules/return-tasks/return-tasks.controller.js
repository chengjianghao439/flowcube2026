const { pool } = require('../../config/db')
const svc = require('./return-tasks.service')
const { successResponse } = require('../../utils/response')
const { getOperatorFromRequest } = require('../../utils/operator')

const { withTransaction } = require('../../utils/tx')

// 归还事务连接之后再通知和响应。连接失败和事务内异常均交给同一异常处理器。
const withTx = (business, afterCommit = null) => async (req, res, next) => {
  try {
    const result = await withTransaction(conn => business(conn, req), { pool })
    if (typeof afterCommit === 'function') {
      try { afterCommit(result, req) } catch { /* 事务已提交，后置通知失败不回滚或覆盖响应 */ }
    }
    return successResponse(res, result)
  } catch (e) {
    next(e)
  }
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

const pdaList = async(req,res,next)=>{ try{const tasks=await svc.findPdaTasks(req.pda?.warehouseId??null, req.user?.warehouseIds??null);return successResponse(res,tasks)}catch(e){next(e)} }
const detail = async(req,res,next)=>{ try{const task=await svc.findById(+req.params.id, effectiveScopeOf(req));return successResponse(res,task)}catch(e){next(e)} }
const submit = async(req,res,next)=>{ try{const op=getOperatorFromRequest(req);const task=await svc.submit(+req.params.id,op, req.user?.warehouseIds??null);return successResponse(res,task,'已提交到 PDA')}catch(e){next(e)} }
const receive = withTx(async(conn, req)=>{ const{productId,qty,packages,confirmDuplicate}=req.body;return svc.receive(conn,+req.params.id,{productId,qty,packages,confirmDuplicate,requestKey:req.headers['x-request-key'],userId:req.user?.userId??null,pdaWarehouseId:req.pda?.warehouseId??null,scopeWarehouseIds:req.user?.warehouseIds??null}) })
const check = withTx(async(conn, req)=>{ const{productId,passedQty,passedPackages,rejectedQty,confirmDuplicate}=req.body;return svc.check(conn,+req.params.id,{productId,passedQty,passedPackages,rejectedQty,confirmDuplicate,requestKey:req.headers['x-request-key'],userId:req.user?.userId??null,pdaWarehouseId:req.pda?.warehouseId??null,scopeWarehouseIds:req.user?.warehouseIds??null}) })
const putaway = withTx(
  async (conn, req) => {
    const { containerId, locationId, deviatedFromSuggestion, suggestedLocationCode } = req.body
    return svc.putaway(conn, +req.params.id, {
      containerId,
      locationId,
      deviatedFromSuggestion: Boolean(deviatedFromSuggestion),
      suggestedLocationCode: suggestedLocationCode || null,
      requestKey: req.headers['x-request-key'],
      userId: req.user?.userId ?? null,
      pdaWarehouseId: req.pda?.warehouseId ?? null,
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
    })
  },
  (resData) => {
    if (resData?.productId && resData?.warehouseId) {
      require('../fulfillment/fulfillment.refresh').notifyFulfillment('stock', `${resData.productId}:${resData.warehouseId}`)
    }
  },
)
const cancel = async(req,res,next)=>{ try{const op=getOperatorFromRequest(req);await svc.cancel(+req.params.id,op,{ scopeWarehouseIds: req.user?.warehouseIds??null });return successResponse(res,null,'已取消')}catch(e){next(e)} }

const scanProduct = async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store')
    const data = await svc.findProductForTask(+req.params.id, req.query.barcode, req.query.phase, {
      pdaWarehouseId: req.pda?.warehouseId ?? null,
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
    })
    return successResponse(res, data)
  } catch (e) { next(e) }
}
const putawayContainer = async (req, res, next) => {
  try {
    const data = await svc.findPutawayContainer(+req.params.id, req.query.barcode, {
      pdaWarehouseId: req.pda?.warehouseId ?? null,
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
    })
    return successResponse(res, data)
  } catch (e) { next(e) }
}
const putawayLocation = async (req, res, next) => {
  try {
    const data = await svc.findPutawayLocation(+req.params.id, req.query.barcode, {
      pdaWarehouseId: req.pda?.warehouseId ?? null,
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
    })
    return successResponse(res, data)
  } catch (e) { next(e) }
}
const putawaySuggestion = async (req, res, next) => {
  try {
    const data = await svc.getPutawaySuggestion(+req.params.id, +req.query.containerId, {
      pdaWarehouseId: req.pda?.warehouseId ?? null,
      scopeWarehouseIds: effectiveScopeOf(req),
    })
    return successResponse(res, data)
  } catch (e) { next(e) }
}

module.exports = { pdaList, detail, submit, receive, check, putaway, scanProduct, putawayContainer, putawayLocation, putawaySuggestion, cancel }
