const metrics = require('./reports.metrics')
const trends = require('./reports.trends')
const trade = require('./reports.trade')
const profile = require('./reports.profile')

module.exports = {
  purchaseStats: metrics.purchaseStats,
  saleStats: metrics.saleStats,
  inventoryStats: metrics.inventoryStats,
  pdaPerformance: metrics.pdaPerformance,
  wavePerformance: trends.wavePerformance,
  warehouseOps: metrics.warehouseOps,
  roleWorkbench: metrics.roleWorkbench,
  reconciliationReport: metrics.reconciliationReport,
  profitAnalysis: metrics.profitAnalysis,
  kpiMetrics: metrics.kpiMetrics,
  avgCostReconciliation: metrics.avgCostReconciliation,
  purchasePriceTrend: metrics.purchasePriceTrend,
  querySaleTrade: trade.querySaleTrade,
  queryPurchaseTrade: trade.queryPurchaseTrade,
  getCustomerProfile: profile.getCustomerProfile,
  getSupplierProfile: profile.getSupplierProfile,
}
