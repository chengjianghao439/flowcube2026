const svc = require('./inventory.service')
const AppError = require('../../utils/AppError')
const aging = require('./inventory.aging')
const procurement = require('./inventory.procurement')
const reservationRead = require('./inventory.reservations')
const { successResponse } = require('../../utils/response')
const { getOperatorFromRequest } = require('../../utils/operator')
const { extractRequestKey } = require('../../utils/requestKey')

async function reservations(req, res, next) {
  try {
    const user = req.pda ? { ...req.user, warehouseIds: effectiveScopeOf(req) } : req.user
    return successResponse(res, await reservationRead.listReservations(req.query, user), '查询成功')
  } catch (error) { next(error) }
}

async function trace(req, res, next) {
  try {
    const result = await svc.traceByProductId(Number(req.params.productId), {
      ...require('./inventory.read-params').traceFilters(req.query),
      scopeWarehouseIds: effectiveScopeOf(req),
    })
    return successResponse(res, result, '查询成功')
  } catch (e) { next(e) }
}

async function checkConsistency(req, res, next) {
  try {
    const result = await svc.checkStockConsistency({
      ...require('./inventory.read-params').consistencyFilters(req.query),
      scopeWarehouseIds: effectiveScopeOf(req),
    })
    return successResponse(res, result, result.ok ? '缓存与容器一致' : '发现差异')
  } catch (e) { next(e) }
}

/**
 * 修复缓存漂移（成本对账页「修复缓存」按钮后端）：
 * 仅修复账号与设备仓交集内的差异。写权限为 INVENTORY_ADJUST，禁止通过参数扩展仓库范围。
 */
async function resyncStock(req, res, next) {
  try {
    const result = await svc.resyncStock({
      scopeWarehouseIds: require('../../utils/warehouseScope').requestWarehouseScope(req),
      confirmation: require('./inventory.reconciliation').readStockConfirmation(req),
    })
    const message = result.affectedDimensions
      ? `已校正库存数量 ${result.fixed} 项，预占数量 ${result.reservedFixed} 项`
      : '库存与预占均相符，无需校正'
    return successResponse(res, result, message)
  } catch (e) { next(e) }
}

async function stock(req, res, next) {
  try {
    const result = await svc.getStock({
      ...require('../../utils/pagination').listPagination(req.query),
      ...require('./inventory.read-params').stockListFilters(req.query),
      scopeWarehouseIds: effectiveScopeOf(req),
    })
    return successResponse(res, result, '查询成功')
  } catch(e){next(e)}
}

async function logs(req, res, next) {
  try {
    const result = await svc.getLogs({
      ...require('../../utils/pagination').listPagination(req.query),
      ...require('./inventory.filters').logFilters(req.query),
      scopeWarehouseIds: effectiveScopeOf(req),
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
    const result = await svc.getContainers({
      ...require('./inventory.read-params').containerFilters(req.query),
      scopeWarehouseIds: effectiveScopeOf(req),
    })
    return successResponse(res, result, '查询成功')
  } catch(e){next(e)}
}

async function containerLogs(req, res, next) {
  try {
    return successResponse(res, await svc.getContainerLogs(+req.params.id, effectiveScopeOf(req)), '查询成功')
  } catch(e){next(e)}
}

async function overview(req, res, next) {
  try {
    const result = await svc.getOverview({
      ...require('../../utils/pagination').listPagination(req.query),
      ...require('./inventory.filters').stockFilters(req.query),
      scopeWarehouseIds: effectiveScopeOf(req),
    })
    return successResponse(res, result, '查询成功')
  } catch(e){next(e)}
}

function effectiveScopeOf(req) {
  // ERP 写通用策略时，服务层须区分未提供授权和明确的不限仓。
  if (!req.pda) return req.user?.warehouseIds
  return require('../../utils/warehouseScope').requestWarehouseScope(req)
}

async function containerByBarcode(req, res, next) {
  try {
    const result = await svc.getContainerByBarcode(req.params.bc, effectiveScopeOf(req))
    return successResponse(res, result, '查询成功')
  } catch (e) { next(e) }
}

async function queryByBarcode(req, res, next) {
  try {
    const { queryText } = require('../../utils/warehouseMasterParams')
    const barcode = queryText(req.query, 'barcode', '条码').trim()
    if (!barcode) return res.status(400).json({ success: false, message: '缺少条码参数', data: null })
    const result = await svc.queryByBarcode(barcode, {
      scopeWarehouseIds: effectiveScopeOf(req),
    })
    return successResponse(res, result, '查询成功')
  } catch (e) { next(e) }
}

async function queryByLocation(req, res, next) {
  try {
    const { placeLookup } = require('./inventory.lookup-params')
    const { code, paging } = placeLookup(req.query)
    const result = await svc.queryByLocation(code, {
      ...paging,
      scopeWarehouseIds: effectiveScopeOf(req),
    })
    return successResponse(res, result, '查询成功')
  } catch (e) { next(e) }
}

async function queryByRack(req, res, next) {
  try {
    const { placeLookup } = require('./inventory.lookup-params')
    const { code, paging } = placeLookup(req.query)
    const result = await svc.queryByRack(code, {
      ...paging,
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
      pdaWarehouseId: req.pda?.warehouseId ?? null,
    })
    return successResponse(res, result, '查询成功')
  } catch (e) { next(e) }
}

async function queryByProduct(req, res, next) {
  try {
    const { productLookup } = require('./inventory.lookup-params')
    const params = { ...productLookup(req.query), scopeWarehouseIds: effectiveScopeOf(req) }
    const result = params.productId ? await svc.queryByProduct(params) : await svc.queryByProductKeyword(params)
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
    const { pendingPaging } = require('./inventory.pending-confirm')
    const list = await svc.listPendingConfirmContainersOp(req.user?.warehouseIds ?? null, {
      pdaWarehouseId: req.pda?.warehouseId ?? null,
      ...pendingPaging(req.query),
    })
    return successResponse(res, list)
  } catch (e) { next(e) }
}

async function confirmSplitBarcode(req, res, next) {
  try {
    const { barcode, locationId, expectedContainer, expectedLocation } = req.body
    const result = await svc.confirmSplitContainerOp({
      barcode, expectedContainer, expectedLocation,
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
      ...require('../../utils/pagination').listPagination(req.query),
      keyword:         req.query.keyword  || '',
      productId:       req.query.productId   ? +req.query.productId   : null,
      warehouseId:     req.query.warehouseId ? +req.query.warehouseId : null,
      categoryId:      req.query.categoryId  ? +req.query.categoryId  : null,
      mode,
      source,
      window:          req.query.window ? +req.query.window : undefined,
      horizon:         req.query.horizon ? +req.query.horizon : undefined,
      forecastMethod:  req.query.forecastMethod === 'wma' ? 'wma' : 'sma',
      scopeWarehouseIds: effectiveScopeOf(req),
    })
    return successResponse(res, result, '查询成功')
  } catch (e) { next(e) }
}

async function stockPolicies(req, res, next) {
  try {
    const productId = require('./inventory.read-params').requiredProduct(req.query)
    const result = await svc.getStockPolicies({ productId, scopeWarehouseIds: effectiveScopeOf(req) })
    return successResponse(res, result, '查询成功')
  } catch (e) { next(e) }
}

async function saveStockPolicies(req, res, next) {
  try {
    const result = await svc.saveStockPolicies(req.body.items, effectiveScopeOf(req))
    return successResponse(res, result, '保存成功')
  } catch (e) { next(e) }
}

async function inventoryAging(req, res, next) {
  try {
    const result = await aging.getInventoryAging({
      ...require('../../utils/pagination').listPagination(req.query),
      ...require('./inventory.filters').agingFilters(req.query),
      userId: Number(req.user?.userId), device: req.pda,
      scopeWarehouseIds: effectiveScopeOf(req),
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
      scopeWarehouseIds: effectiveScopeOf(req),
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
