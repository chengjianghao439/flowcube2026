const { exportXlsx, exportStatementXlsx, exportMultiSheetXlsx, exportPackingListXlsx } = require('../../utils/excelExport')
const exportService = require('./export.service')
const salePackingListService = require('../sale/sale.packing-list')
const { PERMISSIONS } = require('../../constants/permissions')
const { getOperatorFromRequest } = require('../../utils/operator')

async function sendExport(res, payload) {
  await exportXlsx(res, payload.filename, payload.sheetName, payload.columns, payload.rows)
}

async function exportPurchase(req, res, next) {
  try {
    await sendExport(res, await exportService.getPurchaseExportPayload({ ...req.query, scopeWarehouseIds: req.user?.warehouseIds ?? null }))
  } catch (error) {
    next(error)
  }
}

async function exportSale(req, res, next) {
  try {
    await sendExport(res, await exportService.getSaleExportPayload({ ...req.query, scopeWarehouseIds: req.user?.warehouseIds ?? null }))
  } catch (error) {
    next(error)
  }
}

async function exportReconciliation(req, res, next) {
  try {
    await sendExport(res, await exportService.getReconciliationExportPayload({ ...req.query, scopeWarehouseIds: req.user?.warehouseIds ?? null }))
  } catch (error) {
    next(error)
  }
}

async function exportInboundTasks(req, res, next) {
  try {
    await sendExport(res, await exportService.getInboundTasksExportPayload({ ...req.query, scopeWarehouseIds: req.user?.warehouseIds ?? null }))
  } catch (error) {
    next(error)
  }
}

async function exportStock(req, res, next) {
  try {
    const query = req.query && (req.query.productId || req.query.warehouseId)
      ? { ...req.query, scopeWarehouseIds: req.user?.warehouseIds ?? null }
      : (req.user?.warehouseIds ?? null)
    await sendExport(res, await exportService.getStockExportPayload(query))
  } catch (error) {
    next(error)
  }
}

async function exportInventoryLogs(req, res, next) {
  try {
    await sendExport(res, await exportService.getInventoryLogsExportPayload({ ...req.query, scopeWarehouseIds: req.user?.warehouseIds ?? null }))
  } catch (error) {
    next(error)
  }
}

async function exportTransfer(req, res, next) {
  try {
    await sendExport(res, await exportService.getTransferExportPayload({ ...req.query, scopeWarehouseIds: req.user?.warehouseIds ?? null }))
  } catch (error) {
    next(error)
  }
}

async function exportPurchaseReturns(req, res, next) {
  try {
    await sendExport(res, await exportService.getPurchaseReturnsExportPayload({ ...req.query, scopeWarehouseIds: req.user?.warehouseIds ?? null }))
  } catch (error) {
    next(error)
  }
}

async function exportSaleReturns(req, res, next) {
  try {
    await sendExport(res, await exportService.getSaleReturnsExportPayload({ ...req.query, scopeWarehouseIds: req.user?.warehouseIds ?? null }))
  } catch (error) {
    next(error)
  }
}

async function exportPayments(req, res, next) {
  try {
    await sendExport(res, await exportService.getPaymentsExportPayload(req.query))
  } catch (error) {
    next(error)
  }
}

async function exportPaymentReceipts(req, res, next) {
  try {
    await sendExport(res, await exportService.getPaymentReceiptsExportPayload(req.query))
  } catch (error) {
    next(error)
  }
}

async function exportStatements(req, res, next) {
  try {
    await sendExport(res, await exportService.getStatementsExportPayload(req.query))
  } catch (error) {
    next(error)
  }
}

/** 单张对账单：正式单据格式，可直接发给往来方签字确认 */
async function exportStatementDetail(req, res, next) {
  try {
    const payload = await exportService.getStatementDetailExportPayload(Number(req.params.id))
    await exportStatementXlsx(res, payload.meta, payload.items)
  } catch (error) {
    next(error)
  }
}

// ── 后加实体导出（v0.4.79 批量补齐）───────────────────────────────────────────
async function exportWaybills(req, res, next) {
  try { await sendExport(res, await exportService.getWaybillsExportPayload({ ...req.query, scopeWarehouseIds: req.user?.warehouseIds ?? null })) } catch (e) { next(e) }
}
async function exportFixedAssets(req, res, next) {
  try { await sendExport(res, await exportService.getFixedAssetsExportPayload({ ...req.query, companyId: req.companyId })) } catch (e) { next(e) }
}
async function exportExpenseClaims(req, res, next) {
  try {
    // 越权读防护（对齐 finance 列表口径）：无 VIEW_ALL 时强制导出自己的报销单
    const canViewAll = Number(req.user?.roleId) === 1 || (req.user?.permissions || []).includes(PERMISSIONS.FINANCE_EXPENSE_VIEW_ALL)
    const query = canViewAll ? req.query : { ...req.query, applicantId: getOperatorFromRequest(req).operatorId }
    await sendExport(res, await exportService.getExpenseClaimsExportPayload(query))
  } catch (e) { next(e) }
}
async function exportFinanceAccounts(req, res, next) {
  try { await sendExport(res, await exportService.getFinanceAccountsExportPayload(req.query)) } catch (e) { next(e) }
}
async function exportFinanceTransactions(req, res, next) {
  try { await sendExport(res, await exportService.getFinanceTransactionsExportPayload(req.query)) } catch (e) { next(e) }
}
async function exportDisposals(req, res, next) {
  try { await sendExport(res, await exportService.getDisposalsExportPayload({ ...req.query, scopeWarehouseIds: req.user?.warehouseIds ?? null })) } catch (e) { next(e) }
}
async function exportAbc(req, res, next) {
  try { await sendExport(res, await exportService.getAbcExportPayload({ ...req.query, scopeWarehouseIds: req.user?.warehouseIds ?? null })) } catch (e) { next(e) }
}
async function exportCreditOverrides(req, res, next) {
  try { await sendExport(res, await exportService.getCreditOverridesExportPayload({ ...req.query, scopeWarehouseIds: req.user?.warehouseIds ?? null })) } catch (e) { next(e) }
}
async function exportPickingWaves(req, res, next) {
  try { await sendExport(res, await exportService.getPickingWavesExportPayload({ ...req.query, scopeWarehouseIds: req.user?.warehouseIds ?? null })) } catch (e) { next(e) }
}
async function exportUsers(req, res, next) {
  try { await sendExport(res, await exportService.getUsersExportPayload(req.query)) } catch (e) { next(e) }
}
async function exportOplogs(req, res, next) {
  try { await sendExport(res, await exportService.getOplogsExportPayload(req.query)) } catch (e) { next(e) }
}
async function exportCarriers(req, res, next) {
  try { await sendExport(res, await exportService.getCarriersExportPayload(req.query)) } catch (e) { next(e) }
}
async function exportPlasticBoxes(req, res, next) {
  try { await sendExport(res, await exportService.getPlasticBoxesExportPayload({ ...req.query, scopeWarehouseIds: req.user.warehouseIds })) } catch (e) { next(e) }
}
async function exportLocations(req, res, next) {
  try { await sendExport(res, await exportService.getLocationsExportPayload({ ...req.query, scopeWarehouseIds: req.user.warehouseIds })) } catch (e) { next(e) }
}
async function exportRacks(req, res, next) {
  try { await sendExport(res, await exportService.getRacksExportPayload({ ...req.query, scopeWarehouseIds: req.user.warehouseIds })) } catch (e) { next(e) }
}
async function exportSortingBins(req, res, next) {
  try { await sendExport(res, await exportService.getSortingBinsExportPayload({ ...req.query, scopeWarehouseIds: req.user.warehouseIds })) } catch (e) { next(e) }
}
async function exportSuppliers(req, res, next) {
  try { await sendExport(res, await exportService.getSuppliersExportPayload(req.query)) } catch (e) { next(e) }
}
async function exportCustomers(req, res, next) {
  try { await sendExport(res, await exportService.getCustomersExportPayload(req.query)) } catch (e) { next(e) }
}
async function exportAccountingPeriods(req, res, next) {
  try { await sendExport(res, await exportService.getAccountingPeriodsExportPayload({ companyId: req.companyId })) } catch (e) { next(e) }
}
async function exportTaxAdjustments(req, res, next) {
  try { await sendExport(res, await exportService.getTaxAdjustmentsExportPayload({ ...req.query, companyId: req.companyId })) } catch (e) { next(e) }
}
async function exportCompanies(req, res, next) {
  try { await sendExport(res, await exportService.getCompaniesExportPayload()) } catch (e) { next(e) }
}

/** 利润/库存分析导出：多 sheet（销售毛利/商品毛利/库存金额/滞销库存 + 汇总块） */
async function exportProfitAnalysis(req, res, next) {
  try {
    const payload = await exportService.getProfitAnalysisExportPayload({
      ...req.query,
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
    })
    await exportMultiSheetXlsx(res, payload.filename, payload.sheets)
  } catch (e) { next(e) }
}

/** 应收/应付账龄导出：多 sheet（分桶 + Top 往来方） */
async function exportAging(req, res, next) {
  try {
    const payload = await exportService.getAgingExportPayload()
    await exportMultiSheetXlsx(res, payload.filename, payload.sheets)
  } catch (e) { next(e) }
}

/** 商品/客户销售明细多 sheet 导出 */
async function exportSaleTrade(req, res, next) {
  try {
    const payload = await exportService.getSaleTradeExportPayload({
      ...req.query,
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
    })
    await exportMultiSheetXlsx(res, payload.filename, payload.sheets)
  } catch (e) { next(e) }
}

/** 商品/供应商采购明细多 sheet 导出 */
async function exportPurchaseTrade(req, res, next) {
  try {
    const payload = await exportService.getPurchaseTradeExportPayload({
      ...req.query,
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
    })
    await exportMultiSheetXlsx(res, payload.filename, payload.sheets)
  } catch (e) { next(e) }
}

/** 采购进价月度趋势导出 */
async function exportPurchasePriceTrend(req, res, next) {
  try {
    await sendExport(res, await exportService.getPurchasePriceTrendExportPayload({
      ...req.query,
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
    }))
  } catch (e) { next(e) }
}

async function exportProducts(req, res, next) {
  try {
    await sendExport(res, await exportService.getProductsExportPayload(req.query))
  } catch (e) { next(e) }
}

async function exportStockcheck(req, res, next) {
  try {
    await sendExport(res, await exportService.getStockcheckExportPayload({
      ...req.query,
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
    }))
  } catch (e) { next(e) }
}

async function exportWarehouseTasks(req, res, next) {
  try {
    await sendExport(res, await exportService.getWarehouseTasksExportPayload({
      ...req.query,
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
    }))
  } catch (e) { next(e) }
}

async function exportSalePackingList(req, res, next) {
  try {
    const packingList = await salePackingListService.getPackingList(+req.params.id, {
      taskId: req.query.taskId ?? null,
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
    })
    await exportPackingListXlsx(res, packingList)
  } catch (e) { next(e) }
}

module.exports = {
  exportPurchase,
  exportSale,
  exportSalePackingList,
  exportSaleTrade,
  exportPurchaseTrade,
  exportPurchasePriceTrend,
  exportReconciliation,
  exportInboundTasks,
  exportStock,
  exportInventoryLogs,
  exportTransfer,
  exportPurchaseReturns,
  exportSaleReturns,
  exportPayments,
  exportPaymentReceipts,
  exportStatements,
  exportStatementDetail,
  exportWaybills,
  exportFixedAssets,
  exportExpenseClaims,
  exportFinanceAccounts,
  exportFinanceTransactions,
  exportDisposals,
  exportAbc,
  exportCreditOverrides,
  exportPickingWaves,
  exportUsers,
  exportOplogs,
  exportCarriers,
  exportPlasticBoxes,
  exportLocations,
  exportRacks,
  exportSortingBins,
  exportSuppliers,
  exportCustomers,
  exportAccountingPeriods,
  exportTaxAdjustments,
  exportCompanies,
  exportProfitAnalysis,
  exportAging,
  exportProducts,
  exportStockcheck,
  exportWarehouseTasks,
}
