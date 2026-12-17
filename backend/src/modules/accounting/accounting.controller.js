/**
 * 发票跟踪 Controller（会计总账/凭证/期末结账等已退役，仅保留轻量开票/收票跟踪工作台）
 */
const invoiceSvc = require('./accounting.invoice.service')
const { successResponse } = require('../../utils/response')

const companyOf = (req) => req.companyId ?? 1
const scopeOf = (req) => req.user?.warehouseIds ?? null
const requestKeyOf = (req) => req.headers?.['x-request-key'] || req.headers?.['idempotency-key'] || null

const invoiceList = async (req, res, next) => {
  try {
    const { list, pagination } = await invoiceSvc.listInvoices({
      invoiceType: req.query.invoiceType, status: req.query.status, keyword: req.query.keyword,
      startDate: req.query.startDate, endDate: req.query.endDate,
      page: req.query.page, pageSize: req.query.pageSize,
      scopeWarehouseIds: scopeOf(req),
    }, companyOf(req))
    return successResponse(res, { list, pagination }, '查询成功')
  } catch (e) { next(e) }
}
const invoiceDetail = async (req, res, next) => {
  try {
    return successResponse(
      res,
      await invoiceSvc.getInvoice(+req.params.id, companyOf(req), { scopeWarehouseIds: scopeOf(req) }),
      '查询成功',
    )
  } catch (e) { next(e) }
}
const invoiceCreate = async (req, res, next) => {
  try {
    return successResponse(
      res,
      await invoiceSvc.createInvoice(req.body, req.user, companyOf(req), {
        scopeWarehouseIds: scopeOf(req),
        requestKey: requestKeyOf(req),
      }),
      '创建成功',
      201,
    )
  } catch (e) { next(e) }
}
const invoiceUpdate = async (req, res, next) => {
  try {
    await invoiceSvc.updateInvoice(+req.params.id, req.body, req.user, companyOf(req), {
      scopeWarehouseIds: scopeOf(req),
    })
    return successResponse(res, null, '更新成功')
  } catch (e) { next(e) }
}
const invoiceStatus = async (req, res, next) => {
  try {
    return successResponse(
      res,
      await invoiceSvc.changeStatus(+req.params.id, req.body.action, req.user, companyOf(req), {
        scopeWarehouseIds: scopeOf(req),
        requestKey: requestKeyOf(req),
      }),
      '操作成功',
    )
  } catch (e) { next(e) }
}
const invoiceRemove = async (req, res, next) => {
  try {
    await invoiceSvc.removeInvoice(+req.params.id, req.user, companyOf(req), {
      scopeWarehouseIds: scopeOf(req),
    })
    return successResponse(res, null, '删除成功')
  } catch (e) { next(e) }
}
const invoiceOrderTracking = async (req, res, next) => {
  try {
    const data = await invoiceSvc.getOrderInvoiceTracking({
      direction: req.query.direction,
      status: req.query.status,
      includeUnpaid: req.query.includeUnpaid,
      accountId: req.query.accountId,
      keyword: req.query.keyword,
      startDate: req.query.startDate,
      endDate: req.query.endDate,
      page: req.query.page,
      pageSize: req.query.pageSize,
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
    }, companyOf(req))
    return successResponse(res, data, '查询成功')
  } catch (e) { next(e) }
}
const invoiceOrderExempt = async (req, res, next) => {
  try {
    const data = await invoiceSvc.setOrderInvoiceExempt({
      direction: req.body.direction,
      orderId: req.body.orderId,
      exempt: req.body.exempt,
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
    }, req.user)
    return successResponse(res, data, data.invoiceExempt ? '已标记为无需开票' : '已恢复开票跟踪')
  } catch (e) { next(e) }
}

module.exports = {
  invoiceList, invoiceDetail, invoiceCreate, invoiceUpdate, invoiceStatus, invoiceRemove,
  invoiceOrderTracking, invoiceOrderExempt,
}
