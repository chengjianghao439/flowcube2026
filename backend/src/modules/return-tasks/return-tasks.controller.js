const { pool } = require('../../config/db')
const svc = require('./return-tasks.service')
const { successResponse } = require('../../utils/response')
const { getOperatorFromRequest } = require('../../utils/operator')

/**
 * 事务包装器（2026-08-22 收敛）：receive/check/putaway 三个 PDA 写接口此前各自
 * getConnection/begin/commit/rollback/release 重复 4 次；统一包装后 controller
 * 只声明 business(conn) 逻辑，事务边界一处管理。
 */
const withTx = (business, afterCommit = null) => async (req, res, next) => {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const result = await business(conn, req)
    await conn.commit()
    if (typeof afterCommit === 'function') {
      try { afterCommit(result, req) } catch { /* 事务已提交，后置通知失败不回滚或覆盖响应 */ }
    }
    return successResponse(res, result)
  } catch (e) {
    await conn.rollback()
    next(e)
  } finally {
    conn.release()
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
