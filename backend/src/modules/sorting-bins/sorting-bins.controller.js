const { extractRequestKey } = require('../../utils/requestKey')
const { getOperatorFromRequest } = require('../../utils/operator')
const svc = require('./sorting-bins.service')
const labelSvc = require('./sorting-bins.label')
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
async function forceRelease(req, res, next) {
  try {
    const data = await svc.forceRelease(Number(req.params.id), {
      scopeWarehouseIds: effectiveScopeOf(req),
      expectedTaskId: req.body?.expectedTaskId,
      requestKey: extractRequestKey(req),
      userId: req.user.userId,
    })
    return successResponse(res, data, data.replayed ? '已查到原释放结果，本次没有解除新的占用' : '分拣格已释放')
  } catch (error) { next(error) }
}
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

async function printLabel(req, res, next) {
  try {
    const slim = await labelSvc.enqueuePrintLabel(Number(req.params.id), {
      userId: req.user?.userId ?? req.user?.id ?? null,
      requestKey: extractRequestKey(req),
      scopeWarehouseIds: effectiveScopeOf(req),
    })
    if (!slim || slim.queued === false) {
      return successResponse(
        res,
        { queued: false, jobId: null, printerCode: null, printerName: null, ...(slim?.replayed ? { replayed: true } : {}) },
        slim?.replayed ? '原请求未入队，本次未送印' : '未绑定打印机',
      )
    }
    const hint = slim.dispatchHint
    const msg =
      hint?.code === 'dispatched'
        ? '已下发至打印工作站'
        : hint?.code === 'no_print_client'
          ? '打印客户端离线'
          : hint?.code === 'queued_concurrency'
            ? '任务排队中'
            : '已加入打印队列'
    return successResponse(
      res,
      {
        queued: true,
        ...(slim.replayed ? { replayed: true } : {}),
        jobId: slim.id,
        printerCode: slim.printerCode,
        printerName: slim.printerName,
        dispatchHint: hint || null,
        contentType: slim.contentType ?? null,
        content: slim.content ?? null,
      },
      slim.replayed ? '已查到原打印任务，本次未重复送印' : msg,
    )
  } catch (err) {
    return next(err)
  }
}

async function printLabels(req, res, next) {
  try {
    const result = await labelSvc.enqueueBatchPrintLabels(req.body.ids, {
      userId: req.user?.userId ?? req.user?.id ?? null,
      requestKey: extractRequestKey(req),
      scopeWarehouseIds: effectiveScopeOf(req),
    })
    const msg =
      result.queuedCount === 0
        ? '未绑定可用标签打印机'
        : result.unprintableCount > 0
          ? `已提交 ${result.queuedCount} 个分拣格条码，${result.unprintableCount} 个因仓库未绑定打印机跳过`
          : `已提交 ${result.queuedCount} 个分拣格条码打印`
    return successResponse(res, result, result.replayed ? '已查到原批次，本次未重复送印' : msg)
  } catch (err) {
    return next(err)
  }
}

module.exports = { scan, detail, listAllWarehouses, listByWarehouse, create, batchCreate, update, forceRelease, remove, autoAssign, printLabel, printLabels }
