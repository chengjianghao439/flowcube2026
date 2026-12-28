const svc = require('./stock-outbound.service')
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

const list = async (req, res, next) => {
  try {
    const q = req.query || {}
    const data = await svc.findAll({
      ...require('../../utils/pagination').listPagination(q),
      status: q.status !== undefined && q.status !== '' ? +q.status : null,
      warehouseId: q.warehouseId ? +q.warehouseId : null,
      keyword: q.keyword || '',
      scopeWarehouseIds: effectiveScopeOf(req),
    })
    return successResponse(res, data, '查询成功')
  } catch (e) { next(e) }
}

const pending = async (req, res, next) => {
  try {
    const q = req.query || {}
    const data = await svc.listPendingForPda({
      page: +q.page || 1,
      pageSize: +q.pageSize || 100,
      scopeWarehouseIds: effectiveScopeOf(req),
    })
    return successResponse(res, data, '查询成功')
  } catch (e) { next(e) }
}

const detail = async (req, res, next) => {
  try {
    const data = await svc.findById(+req.params.id, effectiveScopeOf(req))
    return successResponse(res, data, '查询成功')
  } catch (e) { next(e) }
}

const create = async (req, res, next) => {
  try {
    const data = await svc.create({
      ...req.body,
      operator: getOperatorFromRequest(req),
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
      requestKey: extractRequestKey(req),
    })
    return successResponse(res, data, req.body?.submit === false ? '草稿已保存' : '已提交至 PDA 待出库', 201)
  } catch (e) { next(e) }
}

const submit = async (req, res, next) => {
  try {
    const data = await svc.submitOrder(+req.params.id, req.user?.warehouseIds ?? null)
    return successResponse(res, data, '已提交至 PDA 待出库')
  } catch (e) { next(e) }
}

const cancel = async (req, res, next) => {
  try {
    await svc.cancelOrder(+req.params.id, req.user?.warehouseIds ?? null)
    return successResponse(res, null, '已取消')
  } catch (e) { next(e) }
}

const execute = async (req, res, next) => {
  try {
    const data = await svc.executeByPda(+req.params.id, {
      scans: req.body?.scans,
      operator: getOperatorFromRequest(req),
      requestKey: extractRequestKey(req),
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
      pdaWarehouseId: req.pda?.warehouseId ?? null,
      deviceId: req.pda?.deviceId ?? null,
    })
    return successResponse(res, data, '其他出库已完成')
  } catch (e) { next(e) }
}

module.exports = { list, pending, detail, create, submit, cancel, execute }
