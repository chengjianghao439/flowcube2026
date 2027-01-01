const svc = require('./reports.service')
const AppError = require('../../utils/AppError')
const { PERMISSIONS } = require('../../constants/permissions')
const { requestWarehouseScope } = require('../../utils/warehouseScope')
const { successResponse } = require('../../utils/response')

const parseQuery = (q) => ({ startDate: q.startDate || null, endDate: q.endDate || null })
const parseReconciliationQuery = (q) => ({
  type: q.type || '1',
  startDate: q.startDate || null,
  endDate: q.endDate || null,
  keyword: q.keyword || '',
  orderNo: q.orderNo || '',
  partyName: q.partyName || '',
  status: q.status || null,
  // 对账页固定只看月结往来方；非法值会在 fetchReconciliationRows 里被丢掉
  settlementTypes: q.settlementTypes || null,
  minAmount: q.minAmount || '',
  maxAmount: q.maxAmount || '',
  dueStart: q.dueStart || '',
  dueEnd: q.dueEnd || '',
  page: q.page ?? 1,
  pageSize: q.pageSize ?? 20,
})

// 统一从认证上下文取得可查仓库。请求参数只能筛选，不能扩大服务端范围。
function report(read) {
  return async (req, res, next) => {
    try {
      const data = await read(requestWarehouseScope(req), req.query, req)
      return successResponse(res, data, '查询成功')
    } catch (error) { next(error) }
  }
}

const purchase = report((scopeWarehouseIds, q) => svc.purchaseStats({ ...parseQuery(q), scopeWarehouseIds }))
const sale = report((scopeWarehouseIds, q) => svc.saleStats({ ...parseQuery(q), scopeWarehouseIds }))
const inventory = report((scopeWarehouseIds, q) => svc.inventoryStats({ ...parseQuery(q), scopeWarehouseIds }))
const pdaPerformance = report(scope => svc.pdaPerformance(scope))
const wavePerformance = report((scopeWarehouseIds, q) => svc.wavePerformance({ ...parseQuery(q), scopeWarehouseIds }))
const warehouseOps = report(scope => svc.warehouseOps(scope))
const roleWorkbench = report((scope, q) => svc.roleWorkbench(scope, { batchPage: q.batchPage, batchSize: q.batchSize }))
const reconciliation = report((scopeWarehouseIds, q) =>
  svc.reconciliationReport({ ...parseReconciliationQuery(q), scopeWarehouseIds }))
const avgCostReconciliation = report((scopeWarehouseIds, _query, req) => svc.avgCostReconciliation({
  scopeWarehouseIds,
  includeReserved: require('../../middleware/auth').hasPermission(req, PERMISSIONS.INVENTORY_VIEW),
  reviewer: require('../inventory/inventory.reconciliation').reviewerOf(req),
}))
const profitAnalysis = report((scopeWarehouseIds, q) => svc.profitAnalysis({ ...parseQuery(q), scopeWarehouseIds }))
const kpi = report((scopeWarehouseIds, q) => svc.kpiMetrics({
  period: q.period || null, offsetPeriods: q.offset ? Number(q.offset) : -1, months: q.months ?? 12, scopeWarehouseIds,
}))
const purchasePriceTrend = report((scopeWarehouseIds, q) =>
  svc.purchasePriceTrend({ productId: q.productId || null, ...parseQuery(q), scopeWarehouseIds }))
const saleTrade = report((scopeWarehouseIds, q) => svc.querySaleTrade({ ...q, scopeWarehouseIds }))
const purchaseTrade = report((scopeWarehouseIds, q) => svc.queryPurchaseTrade({ ...q, scopeWarehouseIds }))

const customerProfile = async (req, res, next) => {
  try {
    const isSuper = Number(req.user?.roleId) === 1
    const perms = Array.isArray(req.user?.permissions) ? req.user.permissions : []
    if (!isSuper && !perms.includes(PERMISSIONS.CUSTOMER_VIEW)) {
      throw new AppError('当前账号缺少客户查看权限', 403, 'FORBIDDEN')
    }
    return successResponse(res, await svc.getCustomerProfile(Number(req.params.id), {
      scopeWarehouseIds: requestWarehouseScope(req),
      permissions: perms,
      isSuper,
    }), '查询成功')
  } catch (e) { next(e) }
}
const supplierProfile = async (req, res, next) => {
  try {
    const isSuper = Number(req.user?.roleId) === 1
    const perms = Array.isArray(req.user?.permissions) ? req.user.permissions : []
    if (!isSuper && !perms.includes(PERMISSIONS.SUPPLIER_VIEW)) {
      throw new AppError('当前账号缺少供应商查看权限', 403, 'FORBIDDEN')
    }
    return successResponse(res, await svc.getSupplierProfile(Number(req.params.id), {
      scopeWarehouseIds: requestWarehouseScope(req),
      permissions: perms,
      isSuper,
    }), '查询成功')
  } catch (e) { next(e) }
}

module.exports = { purchase, sale, inventory, pdaPerformance, wavePerformance, warehouseOps, roleWorkbench, reconciliation, profitAnalysis, kpi, avgCostReconciliation, purchasePriceTrend, saleTrade, purchaseTrade, customerProfile, supplierProfile }
