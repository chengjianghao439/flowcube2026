const svc = require('./reports.service')
const profileSvc = require('./reports.profile')
const AppError = require('../../utils/AppError')
const { PERMISSIONS } = require('../../constants/permissions')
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

const purchase = async(req,res,next)=>{ try{return successResponse(res,await svc.purchaseStats({...parseQuery(req.query), scopeWarehouseIds: req.user?.warehouseIds??null}),'查询成功')}catch(e){next(e)} }
const sale = async(req,res,next)=>{ try{return successResponse(res,await svc.saleStats({...parseQuery(req.query), scopeWarehouseIds: req.user?.warehouseIds??null}),'查询成功')}catch(e){next(e)} }
const inventory = async(req,res,next)=>{ try{return successResponse(res,await svc.inventoryStats({...parseQuery(req.query), scopeWarehouseIds: req.user?.warehouseIds??null}),'查询成功')}catch(e){next(e)} }
const pdaPerformance = async(req,res,next)=>{ try{return successResponse(res,await svc.pdaPerformance(req.user?.warehouseIds??null),'查询成功')}catch(e){next(e)} }
const wavePerformance = async(req,res,next)=>{ try{return successResponse(res,await svc.wavePerformance({...parseQuery(req.query), scopeWarehouseIds: req.user?.warehouseIds??null}),'查询成功')}catch(e){next(e)} }
const warehouseOps = async(req,res,next)=>{ try{return successResponse(res,await svc.warehouseOps(req.user?.warehouseIds??null),'查询成功')}catch(e){next(e)} }
const roleWorkbench = async(req,res,next)=>{ try{return successResponse(res,await svc.roleWorkbench(req.user?.warehouseIds??null,req.query),'查询成功')}catch(e){next(e)} }
const reconciliation = async(req,res,next)=>{ try{return successResponse(res,await svc.reconciliationReport({...parseReconciliationQuery(req.query), scopeWarehouseIds: req.user?.warehouseIds??null}),'查询成功')}catch(e){next(e)} }
const avgCostReconciliation = async(req,res,next)=>{ try{return successResponse(res,await svc.avgCostReconciliation({ scopeWarehouseIds: req.user?.warehouseIds??null }),'查询成功')}catch(e){next(e)} }
const profitAnalysis = async(req,res,next)=>{ try{return successResponse(res,await svc.profitAnalysis({...parseQuery(req.query), scopeWarehouseIds: req.user?.warehouseIds??null}),'查询成功')}catch(e){next(e)} }
const kpi = async(req,res,next)=>{ try{return successResponse(res,await svc.kpiMetrics({ period: req.query.period || null, offsetPeriods: req.query.offset ? Number(req.query.offset) : -1, months: req.query.months ?? 12, scopeWarehouseIds: req.user?.warehouseIds??null }),'查询成功')}catch(e){next(e)} }
const purchasePriceTrend = async(req,res,next)=>{ try{return successResponse(res,await svc.purchasePriceTrend({ productId: req.query.productId || null, ...parseQuery(req.query), scopeWarehouseIds: req.user?.warehouseIds??null }),'查询成功')}catch(e){next(e)} }
const saleTrade = async (req, res, next) => {
  try {
    return successResponse(res, await svc.querySaleTrade({ ...req.query, scopeWarehouseIds: req.user?.warehouseIds ?? null }), '查询成功')
  } catch (e) { next(e) }
}
const purchaseTrade = async (req, res, next) => {
  try {
    return successResponse(res, await svc.queryPurchaseTrade({ ...req.query, scopeWarehouseIds: req.user?.warehouseIds ?? null }), '查询成功')
  } catch (e) { next(e) }
}
const customerProfile = async (req, res, next) => {
  try {
    const isSuper = Number(req.user?.roleId) === 1
    const perms = Array.isArray(req.user?.permissions) ? req.user.permissions : []
    if (!isSuper && !perms.includes(PERMISSIONS.CUSTOMER_VIEW)) {
      throw new AppError('当前账号缺少客户查看权限', 403, 'FORBIDDEN')
    }
    return successResponse(res, await profileSvc.getCustomerProfile(Number(req.params.id), {
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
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
    return successResponse(res, await profileSvc.getSupplierProfile(Number(req.params.id), {
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
      permissions: perms,
      isSuper,
    }), '查询成功')
  } catch (e) { next(e) }
}

module.exports = { purchase, sale, inventory, pdaPerformance, wavePerformance, warehouseOps, roleWorkbench, reconciliation, profitAnalysis, kpi, avgCostReconciliation, purchasePriceTrend, saleTrade, purchaseTrade, customerProfile, supplierProfile }
