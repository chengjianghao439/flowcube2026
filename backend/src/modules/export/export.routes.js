const { Router } = require('express')
const { authMiddleware, requirePermission } = require('../../middleware/auth')
const { PERMISSIONS } = require('../../constants/permissions')
const { pdaSessionOptional } = require('../../middleware/pdaSession')
const { validatePositiveIntParam } = require('../../utils/route')
const controller = require('./export.controller')
const AppError = require('../../utils/AppError')

const router = Router()

// 导出并发闸门：ExcelJS 在 1024m 容器内构建工作簿内存开销较大，限制同时在途导出 ≤ 3
const EXPORT_MAX_CONCURRENT = Math.max(1, Number(process.env.EXPORT_MAX_CONCURRENT) || 3)
let activeExports = 0
function exportAdmission(_req, res, next) {
  if (activeExports >= EXPORT_MAX_CONCURRENT) {
    return next(new AppError('当前导出任务较多，请稍后再试', 429, 'EXPORT_BUSY'))
  }
  activeExports += 1
  let released = false
  const release = () => {
    if (released) return
    released = true
    activeExports = Math.max(0, activeExports - 1)
  }
  res.once('finish', release)
  res.once('close', release)
  return next()
}

router.use(authMiddleware)
router.use(exportAdmission)

router.get('/purchase', requirePermission(PERMISSIONS.PURCHASE_ORDER_VIEW), pdaSessionOptional(), controller.exportPurchase)
router.get('/sale', requirePermission(PERMISSIONS.SALE_ORDER_VIEW), pdaSessionOptional(), controller.exportSale)
router.get('/sale/:id/packing-list', requirePermission(PERMISSIONS.SALE_ORDER_VIEW), pdaSessionOptional(), validatePositiveIntParam('id', '销售单编号'), controller.exportSalePackingList)
router.get('/sale-trade', requirePermission(PERMISSIONS.SALE_ORDER_VIEW), pdaSessionOptional(), controller.exportSaleTrade)
router.get('/purchase-trade', requirePermission(PERMISSIONS.PURCHASE_ORDER_VIEW), pdaSessionOptional(), controller.exportPurchaseTrade)
router.get('/reconciliation', requirePermission(PERMISSIONS.REPORT_VIEW), pdaSessionOptional(), controller.exportReconciliation)
router.get('/inbound-tasks', requirePermission(PERMISSIONS.INBOUND_ORDER_VIEW), pdaSessionOptional(), controller.exportInboundTasks)
router.get('/stock', requirePermission(PERMISSIONS.INVENTORY_VIEW), pdaSessionOptional(), controller.exportStock)
router.get('/inventory-logs', requirePermission(PERMISSIONS.INVENTORY_VIEW), pdaSessionOptional(), controller.exportInventoryLogs)
router.get('/transfer', requirePermission(PERMISSIONS.TRANSFER_ORDER_VIEW), pdaSessionOptional(), controller.exportTransfer)
router.get('/purchase-returns', requirePermission(PERMISSIONS.RETURN_ORDER_VIEW), pdaSessionOptional(), controller.exportPurchaseReturns)
router.get('/sale-returns', requirePermission(PERMISSIONS.RETURN_ORDER_VIEW), pdaSessionOptional(), controller.exportSaleReturns)

// 账款 / 核销 / 对账单。对账单明细是发给往来方核对的正式单据格式（带抬头与签章栏）。
router.get('/payments', requirePermission(PERMISSIONS.PAYMENT_VIEW), controller.exportPayments)
router.get('/payment-receipts', requirePermission(PERMISSIONS.PAYMENT_VIEW), controller.exportPaymentReceipts)
router.get('/statements', requirePermission(PERMISSIONS.PAYMENT_VIEW), controller.exportStatements)
router.get('/statements/:id', requirePermission(PERMISSIONS.PAYMENT_VIEW), controller.exportStatementDetail)

// ── 后加实体导出（v0.4.79 批量补齐）───────────────────────────────────────────
router.get('/waybills', requirePermission(PERMISSIONS.LOGISTICS_VIEW), pdaSessionOptional(), controller.exportWaybills)
router.get('/expense-claims', requirePermission(PERMISSIONS.FINANCE_EXPENSE_VIEW), controller.exportExpenseClaims)
router.get('/finance-accounts', requirePermission(PERMISSIONS.FINANCE_ACCOUNT_VIEW), controller.exportFinanceAccounts)
router.get('/finance-transactions', requirePermission(PERMISSIONS.FINANCE_ACCOUNT_VIEW), controller.exportFinanceTransactions)
router.get('/disposals', requirePermission(PERMISSIONS.INVENTORY_DISPOSAL_VIEW), pdaSessionOptional(), controller.exportDisposals)
router.get('/abc', requirePermission(PERMISSIONS.STOCKCHECK_ABC_VIEW), pdaSessionOptional(), controller.exportAbc)
router.get('/credit-overrides', requirePermission(PERMISSIONS.SALE_CREDIT_OVERRIDE_VIEW), pdaSessionOptional(), controller.exportCreditOverrides)
router.get('/picking-waves', requirePermission(PERMISSIONS.PICKING_WAVE_VIEW), pdaSessionOptional(), controller.exportPickingWaves)
router.get('/users', requirePermission(PERMISSIONS.USER_VIEW), controller.exportUsers)
router.get('/oplogs', requirePermission(PERMISSIONS.AUDIT_LOG_VIEW), controller.exportOplogs)
router.get('/carriers', requirePermission(PERMISSIONS.CARRIER_VIEW), controller.exportCarriers)
router.get('/plastic-boxes', requirePermission(PERMISSIONS.INVENTORY_VIEW), pdaSessionOptional(), controller.exportPlasticBoxes)
router.get('/locations', pdaSessionOptional(), requirePermission(PERMISSIONS.LOCATION_VIEW), controller.exportLocations)
router.get('/racks', pdaSessionOptional(), requirePermission(PERMISSIONS.RACK_VIEW), controller.exportRacks)
router.get('/sorting-bins', requirePermission(PERMISSIONS.SORTING_BIN_VIEW), pdaSessionOptional(), controller.exportSortingBins)
router.get('/suppliers', requirePermission(PERMISSIONS.SUPPLIER_VIEW), controller.exportSuppliers)
router.get('/customers', requirePermission(PERMISSIONS.CUSTOMER_VIEW), controller.exportCustomers)
router.get('/profit-analysis', requirePermission(PERMISSIONS.REPORT_VIEW), pdaSessionOptional(), controller.exportProfitAnalysis)
router.get('/purchase-price-trend', requirePermission(PERMISSIONS.REPORT_VIEW), pdaSessionOptional(), controller.exportPurchasePriceTrend)
router.get('/aging', requirePermission(PERMISSIONS.PAYMENT_VIEW), controller.exportAging)
router.get('/products', requirePermission(PERMISSIONS.PRODUCT_VIEW), controller.exportProducts)
router.get('/stockcheck', requirePermission(PERMISSIONS.STOCKCHECK_VIEW), pdaSessionOptional(), controller.exportStockcheck)
router.get('/warehouse-tasks', requirePermission(PERMISSIONS.WAREHOUSE_TASK_VIEW), pdaSessionOptional(), controller.exportWarehouseTasks)

module.exports = router
