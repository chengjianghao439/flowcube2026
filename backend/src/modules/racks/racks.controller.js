const racksService = require('./racks.service')
const rackBindingsService = require('./rack-bindings.service')
const { successResponse } = require('../../utils/response')
const { effectiveWarehouseScope } = require('../../utils/warehouseScope')
const { queryId, queryText, rackFilters, rackBody } = require('../../utils/warehouseMasterParams')
const { listPagination } = require('../../utils/pagination')

const scopeOf = (req) => req.user?.warehouseIds ?? null
const effectiveScopeOf = (req) => effectiveWarehouseScope(scopeOf(req), req.pda?.warehouseId)
const operatorOf = (req) => ({
  userId: req.user?.userId ?? null,
  username: req.user?.username ?? null,
  realName: req.user?.realName ?? null,
})

async function list(req, res, next) {
  try {
    const result = await racksService.findAll({
      ...listPagination(req.query),
      ...rackFilters(req.query),
      scopeWarehouseIds: effectiveScopeOf(req),
    })
    return successResponse(res, result, '查询成功')
  } catch (err) { next(err) }
}

async function listActive(req, res, next) {
  try {
    const warehouseId = queryId(req.query, 'warehouseId', '仓库编号')
    const data = await racksService.findActive(warehouseId, effectiveScopeOf(req))
    return successResponse(res, data, '查询成功')
  } catch (err) { next(err) }
}

async function detail(req, res, next) {
  try {
    const data = await racksService.findById(Number(req.params.id), effectiveScopeOf(req))
    return successResponse(res, data, '查询成功')
  } catch (err) { next(err) }
}

async function create(req, res, next) {
  try {
    const result = await racksService.create(rackBody(req.body, { create: true }), scopeOf(req))
    return successResponse(res, result, '创建成功', 201)
  } catch (err) { next(err) }
}

async function update(req, res, next) {
  try {
    const result = await racksService.update(Number(req.params.id), rackBody(req.body), scopeOf(req))
    return successResponse(res, result, '更新成功')
  } catch (err) { next(err) }
}

async function remove(req, res, next) {
  try {
    await racksService.softDelete(Number(req.params.id), scopeOf(req))
    return successResponse(res, null, '删除成功')
  } catch (err) { next(err) }
}

async function printLabel(req, res, next) {
  try {
    const id = Number(req.params.id)
    const slim = await racksService.enqueuePrintLabel(id, {
      userId: req.user?.userId ?? null,
      scopeWarehouseIds: scopeOf(req),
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

async function scanHint(req, res, next) {
  try {
    const result = await racksService.scanHint(req.body, scopeOf(req))
    return successResponse(res, result, 'ok')
  } catch (err) { next(err) }
}

async function resolveBindingTarget(req, res, next) {
  try {
    const data = await rackBindingsService.resolveTarget(queryText(req.query, 'code', '货架码或库位码'), {
      scopeWarehouseIds: scopeOf(req),
      pdaWarehouseId: req.pda?.warehouseId ?? null,
    })
    return successResponse(res, data, '查询成功')
  } catch (err) { next(err) }
}

async function listBindings(req, res, next) {
  try {
    const data = await rackBindingsService.listBindings({
      productId: queryId(req.query, 'productId', '商品编号'),
      rackId: queryId(req.query, 'rackId', '货架编号'),
      locationId: queryId(req.query, 'locationId', '库位编号'),
      warehouseId: queryId(req.query, 'warehouseId', '仓库编号'),
      scopeWarehouseIds: scopeOf(req),
      pdaWarehouseId: req.pda?.warehouseId ?? null,
    })
    return successResponse(res, data, '查询成功')
  } catch (err) { next(err) }
}

async function createBinding(req, res, next) {
  try {
    const data = await rackBindingsService.bindProductToRack(req.body, operatorOf(req), {
      scopeWarehouseIds: scopeOf(req),
      pdaWarehouseId: req.pda?.warehouseId ?? null,
    })
    const msg = data.alreadyBound
      ? (data.promotedToPrimary ? '已设为主货架绑定' : '该商品已绑定至此位置')
      : '商品货架绑定成功'
    return successResponse(res, data, msg, data.alreadyBound ? 200 : 201)
  } catch (err) { next(err) }
}

async function setPrimaryBinding(req, res, next) {
  try {
    const data = await rackBindingsService.setPrimaryBinding(Number(req.params.bindingId), operatorOf(req), {
      scopeWarehouseIds: scopeOf(req),
      pdaWarehouseId: req.pda?.warehouseId ?? null,
    })
    return successResponse(res, data, '已设为主货架')
  } catch (err) { next(err) }
}

async function deleteBinding(req, res, next) {
  try {
    const data = await rackBindingsService.unbindProduct(Number(req.params.bindingId), operatorOf(req), {
      scopeWarehouseIds: scopeOf(req),
      pdaWarehouseId: req.pda?.warehouseId ?? null,
    })
    return successResponse(res, data, '已解除绑定')
  } catch (err) { next(err) }
}

module.exports = {
  async areas(req, res, next) {
    try { return successResponse(res, await require('./areas').list(scopeOf(req))) } catch (err) { next(err) }
  },
  async saveArea(req, res, next) {
    try { return successResponse(res, await require('./areas').save(req.body, scopeOf(req), require('../printer-bindings/config-request').configRequest(req))) } catch (err) { next(err) }
  },
  list, listActive, detail, create, update, remove, printLabel, scanHint,
  resolveBindingTarget, listBindings, createBinding, setPrimaryBinding, deleteBinding,
}
