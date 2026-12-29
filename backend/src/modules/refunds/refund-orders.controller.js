const svc = require('./refund-orders.service')
const { successResponse } = require('../../utils/response')
const { getOperatorFromRequest } = require('../../utils/operator')
const { extractRequestKey } = require('../../utils/requestKey')

async function list(req, res, next) {
  try {
    const q = req.query || {}
    const result = await svc.findAll({
      ...require('../../utils/pagination').listPagination(q),
      keyword: q.keyword || '',
      saleOrderNo: typeof q.saleOrderNo === 'string' ? q.saleOrderNo : '',
      status: q.status ? +q.status : null,
      startDate: q.startDate || null,
      endDate: q.endDate || null,
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
    })
    return successResponse(res, result, '查询成功')
  } catch (e) { next(e) }
}

async function detail(req, res, next) {
  try {
    return successResponse(res, await svc.findById(+req.params.id, req.user?.warehouseIds ?? null, { trace: req.query.trace === '1' }), '查询成功')
  } catch (e) { next(e) }
}

async function create(req, res, next) {
  try {
    const result = await svc.create(req.body || {}, getOperatorFromRequest(req), req.user?.warehouseIds ?? null, extractRequestKey(req))
    return successResponse(res, result, '退款单已创建')
  } catch (e) { next(e) }
}

async function submit(req, res, next) {
  try {
    await svc.submit(+req.params.id, getOperatorFromRequest(req), req.user?.warehouseIds ?? null)
    return successResponse(res, null, '退款单已确认')
  } catch (e) { next(e) }
}

async function execute(req, res, next) {
  try {
    const result = await svc.execute(+req.params.id, getOperatorFromRequest(req), req.user?.warehouseIds ?? null, extractRequestKey(req), {
      expectedPreview: req.body?.expectedPreview,
      expectedVersion: req.body?.expectedVersion,
    })
    return successResponse(res, result, '退款已完成')
  } catch (e) { next(e) }
}

async function cancel(req, res, next) {
  try {
    await svc.cancel(+req.params.id, req.user?.warehouseIds ?? null)
    return successResponse(res, null, '退款单已取消')
  } catch (e) { next(e) }
}

module.exports = { list, detail, create, submit, execute, cancel }
