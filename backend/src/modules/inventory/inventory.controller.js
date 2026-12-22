const svc = require('./inventory.service')
const AppError = require('../../utils/AppError')
const aging = require('./inventory.aging')
const procurement = require('./inventory.procurement')
const reservationRead = require('./inventory.reservations')
const { successResponse } = require('../../utils/response')
const { getOperatorFromRequest } = require('../../utils/operator')
const { extractRequestKey } = require('../../utils/requestKey')

async function reservations(req, res, next) {
  try { return successResponse(res, await reservationRead.listReservations(req.query, req.user), '查询成功') }
  catch (error) { next(error) }
}

async function trace(req, res, next) {
  try {
    const productId = +req.params.productId
    if (!productId) return res.status(400).json({ success: false, message: 'productId 无效', data: null })
    const q = req.query || {}
    const includeLegacy = q.includeLegacy === '1' || q.includeLegacy === 'true'
    const containerId = q.containerId ? +q.containerId : null
    const sourceType = q.sourceType ? String(q.sourceType) : null
    const sourceRefId = q.sourceRefId != null && q.sourceRefId !== '' ? +q.sourceRefId : null
    const result = await svc.traceByProductId(productId, {
      containerId: containerId || null,
      sourceType: sourceType || null,
      sourceRefId: Number.isFinite(sourceRefId) && sourceRefId > 0 ? sourceRefId : null,
      includeLegacy,
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
    })
    return successResponse(res, result, '查询成功')
  } catch (e) { next(e) }
}

async function checkConsistency(req, res, next) {
  try {
    const q = req.query || {}
    const result = await svc.checkStockConsistency({
      productId: q.productId ? +q.productId : null,
      warehouseId: q.warehouseId ? +q.warehouseId : null,
      limit: q.limit ? +q.limit : 500,
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
    })
    return successResponse(res, result, result.ok ? '缓存与容器一致' : '发现差异')
  } catch (e) { next(e) }
}

/**
 * 修复缓存漂移（成本对账页「修复缓存」按钮后端）：
 * 仅重算存在漂移的组合;非超管只修自己 scope 内的仓库(scopeWarehouseIds 由 auth 中间件注入,
 * 超管恒 null=全仓)。与 check-consistency 同权限(INVENTORY_TRACE_VIEW)。
 */
async function resyncStock(req, res, next) {
  try {
    const result = await svc.resyncStock({ scopeWarehouseIds: req.user?.warehouseIds ?? null })
    return successResponse(res, result, result.fixed > 0 ? `已修复 ${result.fixed} 项漂移` : '缓存与容器一致，无需修复')
  } catch (e) { next(e) }
}

async function stock(req, res, next) {
  try {
    let productIds = null
    if (req.query.productIds !== undefined) {
      const tokens = typeof req.query.productIds === 'string' ? req.query.productIds.split(',') : []
      if (!tokens.length || tokens.length > 100 || !tokens.every(t => /^[1-9]\d*$/.test(t) && Number.isSafeInteger(Number(t)))) {
        return res.status(400).json({ success: false, message: '商品编号必须为 1 至 100 个正整数', data: null })
      }
      productIds = [...new Set(tokens.map(Number))]
    }
    const result = await svc.getStock({
      productIds,
      page: +req.query.page||1, pageSize: +req.query.pageSize||20,
      keyword: req.query.keyword||'',
      warehouseId: req.query.warehouseId ? +req.query.warehouseId : null,
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
    })
    return successResponse(res, result, '查询成功')
  } catch(e){next(e)}
}

async function logs(req, res, next) {
  try {
    const result = await svc.getLogs({
      page: +req.query.page||1, pageSize: +req.query.pageSize||20,
      type: req.query.type ? +req.query.type : null,
      productId: req.query.productId ? +req.query.productId : null,
      warehouseId: req.query.warehouseId ? +req.query.warehouseId : null,
      startDate: req.query.startDate || null,
      endDate: req.query.endDate || null,
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
    })
    return successResponse(res, result, '查询成功')
  } catch(e){next(e)}
}

async function inbound(req, res, next) {
  try {
    const result = await svc.changeStock({
      type: 1, ...req.body,
      operator: getOperatorFromRequest(req),
    })
    return successResponse(res, result, '入库成功')
  } catch(e){next(e)}
}

async function outbound(_req, _res, next) {
  return next(new AppError(
    'ERP 直接出库已关闭：请在 ERP 创建「其他出库」申请并由 PDA 扫描来源箱码完成出库',
    410,
    'MANUAL_OUTBOUND_MOVED',
  ))
}

async function adjust(req, res, next) {
  try {
    const result = await svc.changeStock({
      type: 3, ...req.body,
      operator: getOperatorFromRequest(req),
    })
    return successResponse(res, result, '调整成功')
  } catch(e){next(e)}
}

async function containers(req, res, next) {
  try {
    const productId   = req.query.productId   ? +req.query.productId   : null
    const warehouseId = req.query.warehouseId ? +req.query.warehouseId : null
    if (!productId) return res.status(400).json({ success: false, message: '缺少 productId', data: null })
    const includeLegacy = req.query.includeLegacy === '1' || req.query.includeLegacy === 'true'
    const result = await svc.getContainers({ productId, warehouseId, includeLegacy, scopeWarehouseIds: req.user?.warehouseIds ?? null })
    return successResponse(res, result, '查询成功')
  } catch(e){next(e)}
}

async function containerLogs(req, res, next) {
  try {
    return successResponse(res, await svc.getContainerLogs(+req.params.id, req.user?.warehouseIds ?? null), '查询成功')
  } catch(e){next(e)}
}

async function overview(req, res, next) {
  try {
    const result = await svc.getOverview({
      page:        +req.query.page        || 1,
      pageSize:    +req.query.pageSize    || 20,
      keyword:      req.query.keyword     || '',
      warehouseId:  req.query.warehouseId ? +req.query.warehouseId : null,
      categoryId:   req.query.categoryId  ? +req.query.categoryId  : null,
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
    })
    return successResponse(res, result, '查询成功')
  } catch(e){next(e)}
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

async function containerByBarcode(req, res, next) {
  try {
    const result = await svc.getContainerByBarcode(req.params.bc, effectiveScopeOf(req))
    return successResponse(res, result, '查询成功')
  } catch (e) { next(e) }
}

async function queryByBarcode(req, res, next) {
  try {
    const barcode = String(req.query.barcode || '').trim()
    if (!barcode) return res.status(400).json({ success: false, message: '缺少条码参数', data: null })
    const result = await svc.queryByBarcode(barcode, {
      scopeWarehouseIds: effectiveScopeOf(req),
    })
    return successResponse(res, result, '查询成功')
  } catch (e) { next(e) }
}

async function queryByLocation(req, res, next) {
  try {
    const code = String(req.query.code || '').trim()
    if (!code) return res.status(400).json({ success: false, message: '缺少库位条码或编码参数', data: null })
    const result = await svc.queryByLocation(code, {
      scopeWarehouseIds: effectiveScopeOf(req),
    })
    return successResponse(res, result, '查询成功')
  } catch (e) { next(e) }
}

async function queryByRack(req, res, next) {
  try {
    const code = String(req.query.code || '').trim()
    if (!code) return res.status(400).json({ success: false, message: '缺少货架条码或编码参数', data: null })
    const result = await svc.queryByRack(code, {
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
      pdaWarehouseId: req.pda?.warehouseId ?? null,
    })
    return successResponse(res, result, '查询成功')
  } catch (e) { next(e) }
}

async function queryByProduct(req, res, next) {
  try {
    const productId = req.query.productId ? +req.query.productId : null
    const keyword = typeof req.query.keyword === 'string' ? req.query.keyword.trim() : ''
    if (!productId && !keyword) {
      return res.status(400).json({ success: false, message: '缺少 productId 或 keyword 参数', data: null })
    }
    const warehouseId = req.query.warehouseId ? +req.query.warehouseId : null
    const result = productId
      ? await svc.queryByProduct({
          productId,
          warehouseId,
          scopeWarehouseIds: effectiveScopeOf(req),
        })
      : await svc.queryByProductKeyword({
          keyword,
          warehouseId,
          scopeWarehouseIds: effectiveScopeOf(req),
        })
    return successResponse(res, result, '查询成功')
  } catch (e) { next(e) }
}

async function assignContainerLocation(req, res, next) {
  try {
    const containerId = +req.params.containerId
    const { locationId } = req.body
    if (!containerId || !locationId) return res.status(400).json({ success: false, message: 'containerId 和 locationId 必填', data: null })
    const result = await svc.assignContainerLocation(containerId, locationId, req.user?.warehouseIds ?? null, req.pda?.warehouseId ?? null)
    return successResponse(res, result, '上架成功')
  } catch (e) { next(e) }
}

async function productByBarcode(req, res, next) {
  try {
    const result = await svc.getProductByBarcode(req.params.bc)
    return successResponse(res, result, '查询成功')
  } catch (e) { next(e) }
}

async function batchMoveContainers(req, res, next) {
  try {
    const { containerIds, locationId, productId } = req.body
    const result = await svc.assignContainersLocationBatch(containerIds, locationId, {
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
      pdaWarehouseId: req.pda?.warehouseId ?? null,
      productId: productId != null ? Number(productId) : null,
      requestKey: extractRequestKey(req),
      userId: req.user?.userId ?? null,
    })
    return successResponse(res, result, '移库成功')
  } catch (e) { next(e) }
}

async function splitContainer(req, res, next) {
  try {
    const id = +req.params.id
    const { qty, remark, printLabel, targetContainerId } = req.body
    const result = await svc.splitContainerOp(id, {
      qty,
      remark,
      printLabel: !!printLabel,
      targetContainerId: targetContainerId != null ? Number(targetContainerId) : null,
      userId:     req.user.userId,
      userName:   req.user.realName || req.user.username || null,
      requestKey: extractRequestKey(req),
      isPda: Boolean(req.pda),
      pdaWarehouseId: req.pda?.warehouseId ?? null,
    }, req.user?.warehouseIds ?? null)
    return successResponse(res, result, '拆分成功')
  } catch (e) { next(e) }
}

async function splitContainerToCases(req, res, next) {
  try {
    const id = +req.params.id
    const { perBoxQty, boxCount, items, remark, printLabel } = req.body
    const result = await svc.splitContainerToCasesOp(id, {
      perBoxQty,
      boxCount,
      items,
      remark,
      printLabel: printLabel !== false,
      userId:     req.user.userId,
      userName:   req.user.realName || req.user.username || null,
      requestKey: extractRequestKey(req),
      isPda: Boolean(req.pda),
      pdaWarehouseId: req.pda?.warehouseId ?? null,
    }, req.user?.warehouseIds ?? null)
    return successResponse(res, result, '拆箱成功')
  } catch (e) { next(e) }
}

async function mergeContainersToCases(req, res, next) {
  try {
    const { sourceContainerIds, locationId, remark, printLabel } = req.body
    const result = await svc.mergeContainersToCasesOp({
      sourceContainerIds,
      locationId: locationId ?? null,
      remark,
      printLabel: printLabel !== false,
      userId:     req.user.userId,
      userName:   req.user.realName || req.user.username || null,
      requestKey: extractRequestKey(req),
      isPda: Boolean(req.pda),
      pdaWarehouseId: req.pda?.warehouseId ?? null,
    }, req.user?.warehouseIds ?? null)
    return successResponse(res, result, '合并成功')
  } catch (e) { next(e) }
}

async function pendingConfirmContainers(req, res, next) {
  try {
    const hasPaging = req.query.page !== undefined || req.query.pageSize !== undefined
    const list = await svc.listPendingConfirmContainersOp(req.user?.warehouseIds ?? null, {
      pdaWarehouseId: req.pda?.warehouseId ?? null,
      ...(hasPaging ? {
        page: req.query.page != null ? +req.query.page : 1,
        pageSize: req.query.pageSize != null ? +req.query.pageSize : 100,
      } : {}),
    })
    return successResponse(res, list)
  } catch (e) { next(e) }
}

async function confirmSplitBarcode(req, res, next) {
  try {
    const { barcode, locationId } = req.body
    const result = await svc.confirmSplitContainerOp({
      barcode,
      locationId: locationId ?? null,
      isPda: Boolean(req.pda),
      pdaWarehouseId: req.pda?.warehouseId ?? null,
    }, req.user?.warehouseIds ?? null)
    return successResponse(res, result, result.alreadyConfirmed ? '该条码此前已确认在库' : '新条码已扫码确认生效')
  } catch (e) { next(e) }
}

async function replenishment(req, res, next) {
  try {
    const mode = req.query.mode === 'unified' ? 'unified' : 'replenishment'
    const source = ['all', 'replenishment', 'forecast'].includes(req.query.source) ? req.query.source : 'all'
    const result = await svc.getReplenishment({
      page:           +req.query.page     || 1,
      pageSize:       +req.query.pageSize || 20,
      keyword:         req.query.keyword  || '',
      productId:       req.query.productId   ? +req.query.productId   : null,
      warehouseId:     req.query.warehouseId ? +req.query.warehouseId : null,
      categoryId:      req.query.categoryId  ? +req.query.categoryId  : null,
      mode,
      source,
      window:          req.query.window ? +req.query.window : undefined,
      horizon:         req.query.horizon ? +req.query.horizon : undefined,
      forecastMethod:  req.query.forecastMethod === 'wma' ? 'wma' : 'sma',
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
    })
    return successResponse(res, result, '查询成功')
  } catch (e) { next(e) }
}

async function stockPolicies(req, res, next) {
  try {
    const productId = req.query.productId ? +req.query.productId : null
    if (!productId) return res.status(400).json({ success: false, message: '缺少 productId', data: null })
    const result = await svc.getStockPolicies({ productId, scopeWarehouseIds: req.user?.warehouseIds ?? null })
    return successResponse(res, result, '查询成功')
  } catch (e) { next(e) }
}

async function saveStockPolicies(req, res, next) {
  try {
    const result = await svc.saveStockPolicies(req.body.items, req.user?.warehouseIds)
    return successResponse(res, result, '保存成功')
  } catch (e) { next(e) }
}

async function inventoryAging(req, res, next) {
  try {
    const result = await aging.getInventoryAging({
      page: +req.query.page || 1,
      pageSize: +req.query.pageSize || 20,
      keyword: req.query.keyword || '',
      warehouseId: req.query.warehouseId ? +req.query.warehouseId : null,
      staleDays: req.query.staleDays ? +req.query.staleDays : 90,
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
    })
    return successResponse(res, result, '查询成功')
  } catch (e) { next(e) }
}

async function procurementPlan(req, res, next) {
  try {
    const result = await procurement.getProcurementPlanPage({
      userId: req.user?.userId,
      snapshotId: req.query.snapshotId,
      page: req.query.page,
      pageSize: req.query.pageSize,
      window: req.query.window ? +req.query.window : 30,
      horizon: req.query.horizon ? +req.query.horizon : 30,
      keyword: req.query.keyword || '',
      warehouseId: req.query.warehouseId ? +req.query.warehouseId : null,
      defaultLeadTime: req.query.defaultLeadTime ? +req.query.defaultLeadTime : 7,
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
    })
    return successResponse(res, result, '查询成功')
  } catch (e) { next(e) }
}

module.exports = {
  reservations,
  trace,
  replenishment,
  stockPolicies,
  saveStockPolicies,
  inventoryAging,
  procurementPlan,
  checkConsistency,
  resyncStock,
  stock,
  logs,
  inbound,
  outbound,
  adjust,
  overview,
  containers,
  containerLogs,
  containerByBarcode,
  productByBarcode,
  queryByBarcode,
  queryByLocation,
  queryByRack,
  queryByProduct,
  assignContainerLocation,
  batchMoveContainers,
  splitContainer,
  splitContainerToCases,
  mergeContainersToCases,
  pendingConfirmContainers,
  confirmSplitBarcode,
}
