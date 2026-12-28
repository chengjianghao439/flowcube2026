const svc = require('./inbound-tasks.service')
const { successResponse } = require('../../utils/response')
const { extractRequestKey } = require('../../utils/requestKey')
const { getOperatorFromRequest } = require('../../utils/operator')
const { hasPermission } = require('../../middleware/auth')
const { PERMISSIONS } = require('../../constants/permissions')

const isPdaRequest = (req) => req.pda != null || String(req.get?.('X-Client') || '').toLowerCase() === 'pda'
const canViewPurchasePrice = (req) => !isPdaRequest(req) && hasPermission(req, PERMISSIONS.PURCHASE_ORDER_VIEW)

function sanitizeInboundTask(task, req) {
  if (!task) return task
  const pda = isPdaRequest(req)
  const allowPrice = canViewPurchasePrice(req)
  if (allowPrice && !pda) return task
  const next = { ...task }
  if (pda) {
    next.freightAmount = null
    next.freightType = null
    next.freightSettlementMode = null
    next.freightPayableId = null
  }
  if (!allowPrice && Array.isArray(next.items)) {
    next.items = next.items.map(it => ({ ...it, unitPrice: null }))
  }
  return next
}

function sanitizeCandidates(data, req) {
  if (!data || canViewPurchasePrice(req)) return data
  const strip = item => (item ? { ...item, unitPrice: null } : item)
  if (Array.isArray(data)) return data.map(strip)
  if (Array.isArray(data.list)) return { ...data, list: data.list.map(strip) }
  return data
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

const pendingContainers = async (req, res, next) => {
  try {
    const data = await svc.listAllPendingPutawayContainers(effectiveScopeOf(req))
    return successResponse(res, data)
  } catch (e) { next(e) }
}

/** status 支持单值或数组（?status=1&status=2），过滤掉非法值 */
function normalizeStatusParam(raw) {
  if (raw === undefined || raw === null || raw === '') return null
  const list = (Array.isArray(raw) ? raw : [raw]).map(v => +v).filter(n => Number.isFinite(n) && n > 0)
  return list.length ? list : null
}

const list = async (req, res, next) => {
  try {
    const { page = 1, pageSize = 20, keyword = '', status, productId, warehouseId, operatorId, startDate, endDate, remark, supplierId, submittedOnly } = req.query
    const data = await svc.findAll({
      ...require('../../utils/pagination').listPagination({ page, pageSize }), keyword,
      status: normalizeStatusParam(status),
      productId: productId ? +productId : null,
      warehouseId: warehouseId ? +warehouseId : null,
      operatorId: operatorId ? +operatorId : null,
      startDate: startDate || null,
      endDate: endDate || null,
      remark: remark || null,
      supplierId: supplierId ? +supplierId : null,
      submittedOnly: submittedOnly === '1' || submittedOnly === 'true',
      scopeWarehouseIds: effectiveScopeOf(req),
    })
    if (data && Array.isArray(data.list)) {
      data.list = data.list.map(t => sanitizeInboundTask(t, req))
    }
    return successResponse(res, data)
  } catch (e) { next(e) }
}

const purchaseItems = async (req, res, next) => {
  try {
    const data = await svc.findPurchasableItems({
      supplierId: req.query.supplierId,
      keyword: req.query.keyword || '',
      bounded: req.query.bounded === '1',
      page: req.query.page, pageSize: req.query.pageSize,
      purchaseItemIds: req.query.purchaseItemIds,
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
    })
    return successResponse(res, sanitizeCandidates(data, req))
  } catch (e) { next(e) }
}

const create = async (req, res, next) => {
  try {
    const requestOptions = { userId: req.user?.userId, requestKey: extractRequestKey(req) }
    const data = 'poId' in req.body
      ? await svc.createFromPoId(req.body.poId, req.user?.warehouseIds ?? null, req.body, requestOptions)
      : await svc.createManualTask(req.body, req.user?.warehouseIds ?? null, requestOptions)
    return successResponse(res, data, '入库任务已创建', 201)
  } catch (e) { next(e) }
}

const detail = async (req, res, next) => {
  try { return successResponse(res, sanitizeInboundTask(await svc.findById(+req.params.id, effectiveScopeOf(req)), req)) } catch (e) { next(e) }
}

const editContext = async (req, res, next) => {
  try {
    const ctx = await svc.getEditContext(+req.params.id, req.user?.warehouseIds ?? null)
    if (ctx) {
      ctx.task = sanitizeInboundTask(ctx.task, req)
      ctx.candidates = sanitizeCandidates(ctx.candidates, req)
    }
    return successResponse(res, ctx)
  } catch (e) { next(e) }
}
const editPurchaseItems = async (req, res, next) => {
  try {
    const data = await svc.findEditPurchasableItems(+req.params.id, req.query, req.user?.warehouseIds ?? null)
    return successResponse(res, sanitizeCandidates(data, req))
  } catch (e) { next(e) }
}
const update = async (req, res, next) => {
  try {
    const data = await svc.updateDraft(+req.params.id, req.body, {
      userId: req.user?.userId, requestKey: extractRequestKey(req),
      scopeWarehouseIds: req.user?.warehouseIds ?? null, operator: getOperatorFromRequest(req),
    })
    return successResponse(res, data, '收货草稿已保存')
  } catch (e) { next(e) }
}

const submit = async (req, res, next) => {
  try {
    const operator = getOperatorFromRequest(req)
    const data = sanitizeInboundTask(await svc.submit(+req.params.id, operator, req.user?.warehouseIds ?? null), req)
    return successResponse(res, data, '已提交到 PDA')
  } catch (e) { next(e) }
}

const reprint = async (req, res, next) => {
  try {
    const operator = getOperatorFromRequest(req)
    const data = await svc.reprint(+req.params.id, req.body || {}, operator, req.user?.warehouseIds ?? null, { requestKey: extractRequestKey(req) })
    return successResponse(res, data, '补打任务已加入打印队列')
  } catch (e) { next(e) }
}

const containers = async (req, res, next) => {
  try {
    return successResponse(res, await svc.listContainers(+req.params.id, effectiveScopeOf(req)))
  } catch (e) { next(e) }
}

const receive = async (req, res, next) => {
  try {
    const data = await svc.receive(+req.params.id, req.body, {
      userId: req.user?.userId ?? null,
      requestKey: extractRequestKey(req),
      pdaWarehouseId: req.pda?.warehouseId ?? null,
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
    })
    return successResponse(res, data, '收货成功')
  } catch (e) { next(e) }
}

const putaway = async (req, res, next) => {
  try {
    const operator = getOperatorFromRequest(req)
    const data = await svc.putaway(+req.params.id, req.body, operator, {
      requestKey: extractRequestKey(req),
      pdaWarehouseId: req.pda?.warehouseId ?? null,
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
    })
    return successResponse(res, data, '上架成功')
  } catch (e) { next(e) }
}

const cancel = async (req, res, next) => {
  try {
    await svc.cancel(+req.params.id, req.user?.warehouseIds ?? null)
    return successResponse(res, null, '任务已取消')
  } catch (e) { next(e) }
}

const voidPending = async (req, res, next) => {
  try {
    return successResponse(res, await svc.listVoidPendingTasks(effectiveScopeOf(req)))
  } catch (e) { next(e) }
}

const requestVoidReceipt = async (req, res, next) => {
  try {
    const operator = getOperatorFromRequest(req)
    const data = sanitizeInboundTask(await svc.requestVoidReceipt(+req.params.id, { reason: req.body?.reason ?? null }, operator, req.user?.warehouseIds ?? null), req)
    return successResponse(res, data, '已发起撤回收货申请，待 PDA 逐箱扫码核实后生效')
  } catch (e) { next(e) }
}

const cancelVoidReceiptRequest = async (req, res, next) => {
  try {
    const operator = getOperatorFromRequest(req)
    const data = sanitizeInboundTask(await svc.cancelVoidReceiptRequest(+req.params.id, operator, req.user?.warehouseIds ?? null), req)
    return successResponse(res, data, '已取消撤回收货申请')
  } catch (e) { next(e) }
}

const verifyVoidContainer = async (req, res, next) => {
  try {
    const operator = getOperatorFromRequest(req)
    const data = await svc.verifyVoidContainer(+req.params.id, { barcode: req.body?.barcode }, operator, {
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
      pdaWarehouseId: req.pda?.warehouseId ?? null,
      deviceId: req.pda?.deviceId ?? null,
    })
    return successResponse(res, data, data.allVerified ? '全部待撤回容器已核实，可确认撤回' : '容器已核实')
  } catch (e) { next(e) }
}

const voidReceipt = async (req, res, next) => {
  try {
    const operator = getOperatorFromRequest(req)
    const data = sanitizeInboundTask(await svc.voidReceipt(+req.params.id, operator, req.user?.warehouseIds ?? null, { pdaWarehouseId: req.pda?.warehouseId ?? null }), req)
    return successResponse(res, data, '已撤回收货，恢复为待收货')
  } catch (e) { next(e) }
}

const closeReceiving = async (req, res, next) => {
  try {
    const operator = getOperatorFromRequest(req)
    const data = await svc.closeReceiving(+req.params.id, operator, req.user?.warehouseIds ?? null, { requestKey: req.get('X-Request-Key') })
    return successResponse(res, data, data.status === 4 ? '已结束收货，实收已全部上架并完成结算' : '已结束收货，待实收全部上架后结算')
  } catch (e) { next(e) }
}

module.exports = { pendingContainers, voidPending, list, purchaseItems, create, detail, editContext, editPurchaseItems, update, submit, reprint, containers, receive, putaway, cancel, requestVoidReceipt, cancelVoidReceiptRequest, verifyVoidContainer, voidReceipt, closeReceiving }
