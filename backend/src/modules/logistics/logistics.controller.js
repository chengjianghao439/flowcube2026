const svc = require('./logistics.service')
const freight = require('./logistics.freight')
const { successResponse } = require('../../utils/response')
const { getOperatorFromRequest } = require('../../utils/operator')
const AppError = require('../../utils/AppError')

const scope = req => req.user?.warehouseIds ?? null

function parseWaybillId(raw) {
  const s = String(raw ?? '').trim()
  if (!/^[1-9]\d*$/.test(s)) throw new AppError('运单ID无效', 400, 'INVALID_ID')
  const n = Number(s)
  if (!Number.isSafeInteger(n)) throw new AppError('运单ID无效', 400, 'INVALID_ID')
  return n
}

// ─── 运单 ─────────────────────────────────────────────────────────────────────
const list = async (req, res, next) => {
  try {
    return successResponse(res, await svc.listWaybills({
      page: +req.query.page || 1,
      pageSize: +req.query.pageSize || 20,
      keyword: req.query.keyword || '',
      status: req.query.status ?? null,
      startDate: req.query.startDate || '',
      endDate: req.query.endDate || '',
      carrierId: req.query.carrierId ? Number(req.query.carrierId) : null,
      warehouseIds: scope(req),
    }))
  } catch (e) { next(e) }
}
const detail = async (req, res, next) => {
  try { return successResponse(res, await svc.getWaybillById(parseWaybillId(req.params.id), { warehouseIds: scope(req) })) } catch (e) { next(e) }
}
const track = async (req, res, next) => {
  try { return successResponse(res, await svc.getTrackEvents(parseWaybillId(req.params.id), { warehouseIds: scope(req) })) } catch (e) { next(e) }
}
const updateShipment = async (req, res, next) => {
  try { return successResponse(res, await require('./logistics.shipment').updateShipment(parseWaybillId(req.params.id), req.body, { warehouseIds: scope(req) }), '寄件资料已保存，等待自动下单') } catch (e) { next(e) }
}
const setTracking = async (req, res, next) => {
  try { return successResponse(res, await svc.manualSetTracking(parseWaybillId(req.params.id), req.body, { warehouseIds: scope(req) }), '已录入快递单号') } catch (e) { next(e) }
}
const retry = async (req, res, next) => {
  try { return successResponse(res, await svc.retryFetch(parseWaybillId(req.params.id), { warehouseIds: scope(req) }), '已提交处理；已发送的平台订单仅查询原单') } catch (e) { next(e) }
}
const voidOne = async (req, res, next) => {
  try {
    return successResponse(
      res,
      await svc.voidWaybill(
        parseWaybillId(req.params.id),
        {
          reason: req.body?.reason || null,
          confirmExternalCancel: Boolean(req.body?.confirmExternalCancel),
          operator: getOperatorFromRequest(req),
        },
        { warehouseIds: scope(req) },
      ),
      '运单已作废',
    )
  } catch (e) { next(e) }
}

// ─── 运费对账 ─────────────────────────────────────────────────────────────────
const listBills = async (req, res, next) => {
  try {
    return successResponse(res, await freight.listFreightBills({
      page: +req.query.page || 1,
      pageSize: +req.query.pageSize || 20,
      carrierId: req.query.carrierId || null,
      billPeriod: req.query.billPeriod || '',
      reconciled: req.query.reconciled ?? null,
    }))
  } catch (e) { next(e) }
}
const createBill = async (req, res, next) => {
  try { return successResponse(res, await freight.createFreightBill(req.body), '已录入运费账单', 201) } catch (e) { next(e) }
}
const importBills = async (req, res, next) => {
  try {
    const { carrierId, billPeriod, items } = req.body
    const bills = items.map(row => ({ ...row, carrierId, billPeriod: row.billPeriod || billPeriod }))
    return successResponse(res, await freight.importFreightBills(bills), '批量导入运费账单完成', 201)
  } catch (e) { next(e) }
}
const listSettlements = async (req, res, next) => {
  try {
    return successResponse(res, await freight.listSettlements({
      page: +req.query.page || 1,
      pageSize: +req.query.pageSize || 20,
      carrierId: req.query.carrierId || null,
      billPeriod: req.query.billPeriod || '',
    }))
  } catch (e) { next(e) }
}
const generateSettlement = async (req, res, next) => {
  try {
    // 修正 2026-08-22：JWT payload 是 userId 而非 id，此前 createdBy 恒为 null（审计字段缺失）
    return successResponse(res, await freight.generateSettlement(req.body, { createdBy: req.user?.userId ?? null }), '已生成承运商应付')
  } catch (e) { next(e) }
}

module.exports = {
  list, detail, track, updateShipment, setTracking, retry, voidOne,
  listBills, createBill, importBills, listSettlements, generateSettlement,
}
