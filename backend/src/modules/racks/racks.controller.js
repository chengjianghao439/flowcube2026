const racksService = require('./racks.service')
const rackBindingsService = require('./rack-bindings.service')
const { successResponse } = require('../../utils/response')
const { effectiveWarehouseScope } = require('../../utils/warehouseScope')

const scopeOf = (req) => req.user?.warehouseIds ?? null
const effectiveScopeOf = (req) => effectiveWarehouseScope(scopeOf(req), req.pda?.warehouseId)
const operatorOf = (req) => ({
  userId: req.user?.userId ?? null,
  username: req.user?.username ?? null,
  realName: req.user?.realName ?? null,
})

async function list(req, res, next) {
  try {
    const { page, pageSize, keyword, warehouseId, zone } = req.query
    const result = await racksService.findAll({
      page:        parseInt(page)     || 1,
      pageSize:    parseInt(pageSize) || 20,
      keyword:     keyword            || '',
      warehouseId: warehouseId ? parseInt(warehouseId) : null,
      zone:        zone               || null,
      scopeWarehouseIds: effectiveScopeOf(req),
    })
    return successResponse(res, result, '查询成功')
  } catch (err) { next(err) }
}

async function listActive(req, res, next) {
  try {
    const warehouseId = req.query.warehouseId ? parseInt(req.query.warehouseId) : null
    const data = await racksService.findActive(warehouseId, effectiveScopeOf(req))
    return successResponse(res, data, '查询成功')
  } catch (err) { next(err) }
}

async function detail(req, res, next) {
  try {
    const data = await racksService.findById(parseInt(req.params.id), effectiveScopeOf(req))
    return successResponse(res, data, '查询成功')
  } catch (err) { next(err) }
}

async function create(req, res, next) {
  try {
    const result = await racksService.create(req.body, scopeOf(req))
    return successResponse(res, result, '创建成功', 201)
  } catch (err) { next(err) }
}

async function update(req, res, next) {
  try {
    const result = await racksService.update(parseInt(req.params.id), req.body, scopeOf(req))
    return successResponse(res, result, '更新成功')
  } catch (err) { next(err) }
}

async function remove(req, res, next) {
  try {
    await racksService.softDelete(parseInt(req.params.id), scopeOf(req))
    return successResponse(res, null, '删除成功')
  } catch (err) { next(err) }
}

async function printLabel(req, res, next) {
  try {
    const id = parseInt(req.params.id, 10)
    if (!Number.isFinite(id) || id <= 0) {
      return res.status(400).json({ success: false, message: '无效的货架 ID', data: null })
    }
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
    const data = await rackBindingsService.resolveTarget(req.query.code, {
      scopeWarehouseIds: scopeOf(req),
      pdaWarehouseId: req.pda?.warehouseId ?? null,
    })
    return successResponse(res, data, '查询成功')
  } catch (err) { next(err) }
}

async function listBindings(req, res, next) {
  try {
    const data = await rackBindingsService.listBindings({
      productId: req.query.productId ? parseInt(req.query.productId, 10) : null,
      rackId: req.query.rackId ? parseInt(req.query.rackId, 10) : null,
      locationId: req.query.locationId ? parseInt(req.query.locationId, 10) : null,
      warehouseId: req.query.warehouseId ? parseInt(req.query.warehouseId, 10) : null,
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
    const data = await rackBindingsService.setPrimaryBinding(parseInt(req.params.bindingId, 10), operatorOf(req), {
      scopeWarehouseIds: scopeOf(req),
      pdaWarehouseId: req.pda?.warehouseId ?? null,
    })
    return successResponse(res, data, '已设为主货架')
  } catch (err) { next(err) }
}

async function deleteBinding(req, res, next) {
  try {
    const data = await rackBindingsService.unbindProduct(parseInt(req.params.bindingId, 10), operatorOf(req), {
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
