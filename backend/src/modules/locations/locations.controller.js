const locationsService = require('./locations.service')
const { successResponse } = require('../../utils/response')
const { masterScope, queryId, locationFilters, locationBody } = require('../../utils/warehouseMasterParams')
const { listPagination } = require('../../utils/pagination')

async function list(req, res, next) {
  try {
    const result = await locationsService.findAll({
      ...listPagination(req.query),
      ...locationFilters(req.query),
      scopeWarehouseIds: masterScope(req),
    })
    return successResponse(res, result, '查询成功')
  } catch (err) { next(err) }
}

async function detail(req, res, next) {
  try {
    const data = await locationsService.findById(Number(req.params.id), masterScope(req))
    return successResponse(res, data, '查询成功')
  } catch (err) { next(err) }
}

async function create(req, res, next) {
  try {
    const result = await locationsService.create(locationBody(req.body), masterScope(req))
    return successResponse(res, result, '创建成功', 201)
  } catch (err) { next(err) }
}

async function update(req, res, next) {
  try {
    const result = await locationsService.update(Number(req.params.id), locationBody(req.body), masterScope(req))
    return successResponse(res, result, '更新成功')
  } catch (err) { next(err) }
}

async function remove(req, res, next) {
  try {
    await locationsService.softDelete(Number(req.params.id), masterScope(req))
    return successResponse(res, null, '删除成功')
  } catch (err) { next(err) }
}

async function findByCode(req, res, next) {
  try {
    const data = await locationsService.findByCode(
      req.params.code,
      masterScope(req),
      queryId(req.query, 'warehouseId', '仓库编号'),
    )
    return successResponse(res, data, '查询成功')
  } catch (err) { next(err) }
}

async function listByWarehouse(req, res, next) {
  try {
    const data = await locationsService.findAllByWarehouseId(Number(req.params.warehouseId), masterScope(req))
    return successResponse(res, data, '查询成功')
  } catch (err) { next(err) }
}

async function printLabel(req, res, next) {
  try {
    const id = Number(req.params.id)
    const slim = await locationsService.enqueuePrintLabel(id, {
      userId: req.user?.userId ?? null,
      scopeWarehouseIds: masterScope(req),
    })
    if (!slim) {
      return successResponse(
        res,
        { queued: false, jobId: null, printerCode: null, printerName: null },
        '未绑定打印机',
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
        queued:       true,
        jobId:        slim.id,
        printerCode:  slim.printerCode,
        printerName:  slim.printerName,
        dispatchHint: hint || null,
        contentType:  slim.contentType ?? null,
        content:      slim.content ?? null,
      },
      msg,
    )
  } catch (err) { next(err) }
}

module.exports = { list, detail, create, update, remove, findByCode, listByWarehouse, printLabel }
