const { getInboundClosureThresholds } = require('../../utils/inboundThresholds')
const { beijingTodayYmd } = require('../../utils/backendTime')
const AppError = require('../../utils/AppError')
const { WT_STATUS_ACTIVE, WT_STATUS_NAME } = require('../../constants/warehouseTaskStatus')
const {
  firstValue,
  mapWorkbenchItem,
  sortWorkbenchSections,
  pickTopWorkbenchCard,
  paymentStatusName,
  paymentTypeName,
  safeNum,
} = require('./reports.helpers')
const {
  fetchPurchaseStatsRows,
  fetchSaleStatsRows,
  fetchInventoryStatsRows,
  fetchPdaPerformanceRows,
  fetchWarehouseOpsRows,
  fetchRoleWorkbenchRows,
  fetchReconciliationRows,
  fetchProfitAnalysisRows,
  fetchKpiReportRows,
  fetchPurchasePriceTrend,
} = require('./reports.query')

async function purchaseStats(params) {
  const { byMonth, bySupplier, byProduct } = await fetchPurchaseStatsRows(params)
  return {
    byMonth: byMonth.map(r => ({ month: r.month, orderCount: +r.order_count, totalAmount: +r.total_amount, receivedAmount: +r.received_amount })),
    bySupplier: bySupplier.map(r => ({ supplierId: r.supplier_id != null ? Number(r.supplier_id) : undefined, supplierName: r.supplier_name, orderCount: +r.order_count, totalAmount: +r.total_amount, receivedAmount: +r.received_amount })),
    byProduct: byProduct.map(r => ({ productId: r.product_id != null ? Number(r.product_id) : undefined, productCode: r.product_code, productName: r.product_name, articleNumber: r.article_number || null, spec: r.spec || null, color: r.color || null, totalQty: +r.total_qty, totalAmount: +r.total_amount })),
  }
}

async function saleStats(params) {
  const { byMonth, byCustomer, byProduct } = await fetchSaleStatsRows(params)
  return {
    byMonth: byMonth.map(r => ({ month: r.month, orderCount: +r.order_count, totalAmount: +r.total_amount, shippedAmount: +r.shipped_amount })),
    byCustomer: byCustomer.map(r => ({ customerId: r.customer_id != null ? Number(r.customer_id) : undefined, customerName: r.customer_name, orderCount: +r.order_count, totalAmount: +r.total_amount })),
    byProduct: byProduct.map(r => ({ productCode: r.product_code, productName: r.product_name, articleNumber: r.article_number || null, spec: r.spec || null, color: r.color || null, totalQty: +r.total_qty, totalAmount: +r.total_amount })),
  }
}

async function inventoryStats(params) {
  return fetchInventoryStatsRows(params)
}

async function pdaPerformance(scopeWarehouseIds = null) {
  const { todaySummary, byOperator, daily } = await fetchPdaPerformanceRows(scopeWarehouseIds)
  const operators = byOperator.map(r => {
    const first = r.first_scan ? new Date(r.first_scan) : null
    const last = r.last_scan ? new Date(r.last_scan) : null
    const avgMinutes = (first && last && r.scan_count > 1)
      ? Math.round((last - first) / 1000 / 60)
      : null
    return {
      operatorId: r.operator_id,
      operatorName: r.operator_name || '未知',
      scanCount: Number(r.scan_count),
      pickQty: Number(r.pick_qty),
      avgMinutes,
    }
  })

  return {
    today: {
      scanCount: Number(todaySummary.scan_count),
      pickQty: Number(todaySummary.pick_qty),
    },
    topOperator: operators[0] || null,
    operators,
    daily: daily.map(d => ({
      // mysql2 将 DATE 解析为北京午夜，按业务时区取日，避免宿主时区使日期回退。
      date: d.date instanceof Date && !Number.isNaN(d.date.getTime())
        ? beijingTodayYmd(d.date)
        : String(d.date),
      scanCount: Number(d.scan_count),
      pickQty: Number(d.pick_qty),
    })),
  }
}

async function warehouseOps(scopeWarehouseIds = null) {
  const {
    todayShipped,
    todayPicking,
    todayInbound,
    scanSummary,
    errSummary,
    undoSummary,
    byOperator,
    errByOp,
    flowRows,
    hourlyRows,
    recentErrors,
  } = await fetchWarehouseOpsRows(scopeWarehouseIds)

  const count = (row, key) => row === null ? null : Number(row[key] ?? 0)
  const totalScans = count(scanSummary, 'scan_count')
  const totalErrors = count(errSummary, 'error_count')
  const rate = (scans, errors) => scans === null || errors === null ? null
    : scans > 0 ? `${(errors / scans * 100).toFixed(1)}%` : '0%'
  const errorRate = rate(totalScans, totalErrors)

  const errOpMap = errByOp && Object.fromEntries(errByOp.map(r => [r.operatorId, Number(r.errCount)]))
  const operators = byOperator?.map(r => {
    const first = r.firstScan ? new Date(r.firstScan) : null
    const last = r.lastScan ? new Date(r.lastScan) : null
    const durationMin = (first && last) ? Math.round((last - first) / 60000) : null
    const sc = Number(r.scanCount)
    const ec = errOpMap === null ? null : (errOpMap[r.operatorId] ?? 0)
    return {
      operatorId: r.operatorId,
      operatorName: r.operatorName || '未知',
      scanCount: sc,
      pickQty: Number(r.pickQty),
      errorCount: ec,
      errorRate: rate(sc, ec),
      durationMin,
      efficiency: (durationMin && durationMin > 0) ? (Number(r.pickQty) / durationMin).toFixed(1) : null,
    }
  }) ?? null

  const flowBottleneck = flowRows && WT_STATUS_ACTIVE.map(s => ({
    status: s,
    label: WT_STATUS_NAME[s],
    count: Number(flowRows.find(r => r.status === s)?.cnt ?? 0),
  }))

  const hourlyTrend = hourlyRows && Array.from({ length: 24 }, (_, h) => ({
    hour: `${String(h).padStart(2, '0')}:00`,
    count: Number(hourlyRows.find(r => r.hr === h)?.cnt ?? 0),
  }))

  const summary = {
    shippedToday: count(todayShipped, 'shipped_count'),
    pickingNow: count(todayPicking, 'picking_count'),
    inboundToday: count(todayInbound, 'inbound_count'),
    scanCount: totalScans,
    pickQty: count(scanSummary, 'pick_qty'),
    errorCount: totalErrors,
    undoCount: count(undoSummary, 'undo_count'),
    errorRate,
  }
  const unavailableMetrics = Object.entries({
    ...summary, operators, operatorErrors: errOpMap, flowBottleneck, hourlyTrend, recentErrors,
  }).filter(([, value]) => value === null).map(([metric]) => metric)
  return {
    summary,
    unavailableMetrics,
    operators,
    flowBottleneck,
    hourlyTrend,
    recentErrors: recentErrors?.map(r => ({
      id: r.id,
      taskId: r.taskId,
      barcode: r.barcode,
      reason: r.reason,
      operatorName: r.operatorName,
      createdAt: r.createdAt,
    })) ?? null,
  }
}

async function roleWorkbench(scopeWarehouseIds = null, batch = {}) {
  const thresholds = await getInboundClosureThresholds()
  const rows = await fetchRoleWorkbenchRows({ thresholds, scopeWarehouseIds, batchPage: batch.batchPage, batchSize: batch.batchSize })

  const sections = [
    {
      key: 'warehouse',
      title: '仓库角色',
      description: '收货、上架和补打，聚焦一线仓库收口。',
      cards: [
        {
          key: 'warehouse-pending-receive',
          title: '待收货',
          description: '已建但尚未进入收货闭环的收货订单。',
          count: firstValue(rows.pendingReceiveCount, 'count'),
          path: rows.pendingReceiveRows[0] ? `/inbound-tasks/${rows.pendingReceiveRows[0].id}` : '/inbound-tasks',
          actionLabel: rows.pendingReceiveRows[0] ? '打开首单' : '查看收货订单',
          accent: 'blue',
          items: rows.pendingReceiveRows.map(mapWorkbenchItem),
        },
        {
          key: 'warehouse-putaway',
          title: '待上架',
          description: '已打印库存条码但尚未完成上架的容器。',
          count: firstValue(rows.waitingPutawayCount, 'count'),
          path: rows.waitingPutawayRows[0]?.path ?? '/inbound-tasks',
          actionLabel: rows.waitingPutawayRows[0] ? '打开首条' : '查看收货订单',
          accent: 'amber',
          items: rows.waitingPutawayRows.map(mapWorkbenchItem),
        },
        {
          key: 'warehouse-print',
          title: '打印失败待补打',
          description: '收货库存条码打印异常或超时待确认。',
          count: firstValue(rows.printFailureCount, 'count'),
          path: rows.printFailureRows[0]?.path ?? '/settings/barcode-print-query?category=inbound&status=failed',
          actionLabel: rows.printFailureRows[0] ? '打开首单' : '打开补打中心',
          accent: 'rose',
          items: rows.printFailureRows.map(mapWorkbenchItem),
        },
      ],
    },
    {
      key: 'sale',
      title: '销售/客服',
      description: '出库推进和销售价格提醒，直接查看关联销售单。',
      cards: [
        {
          key: 'sale-pending-ship',
          title: '待出库',
          description: '已确认或已进入出库流程的销售单。',
          count: firstValue(rows.pendingShipCount, 'count'),
          path: rows.pendingShipRows[0]?.path ?? '/sale',
          actionLabel: rows.pendingShipRows[0] ? '打开首单' : '查看销售单',
          accent: 'blue',
          items: rows.pendingShipRows.map(mapWorkbenchItem),
        },
        {
          key: 'sale-below-cost',
          title: '低于进价单据',
          description: '存在低于成本价销售行的销售单。',
          count: firstValue(rows.belowCostCount, 'count'),
          path: rows.belowCostRows[0]?.path ?? '/sale',
          actionLabel: rows.belowCostRows[0] ? '打开首单' : '查看销售单',
          accent: 'amber',
          items: rows.belowCostRows.map(mapWorkbenchItem),
        },
      ],
    },
  ]

  const summary = {
    totalAlerts: sections.reduce((sum, section) => sum + section.cards.reduce((cardSum, card) => cardSum + card.count, 0), 0),
    warehouseCount: sections[0].cards.reduce((sum, card) => sum + card.count, 0),
    saleCount: sections[1].cards.reduce((sum, card) => sum + card.count, 0),
    managementCount: 0,
  }

  const sortedSections = sortWorkbenchSections(sections)
  return {
    summary,
    topAlert: pickTopWorkbenchCard(sortedSections),
    sections: sortedSections,
    hasMore: Object.entries(rows).some(([key, value]) => key.endsWith('Rows') && Array.isArray(value) && value.length >= Math.min(200, Math.max(1, Math.floor(Number(batch.batchSize) || 5)))),
  }
}

async function reconciliationReport(params = {}, conn, businessDate) {
  const { typeNum, pageNum, pageSizeNum, summaryRow, countRow, rows } = await fetchReconciliationRows(params, conn, businessDate)
  const list = rows.map(row => ({
    id: Number(row.id),
    type: Number(row.type),
    typeName: paymentTypeName(row.type),
    orderId: row.order_id != null ? Number(row.order_id) : null,
    orderNo: row.order_no,
    partyName: row.party_name,
    totalAmount: safeNum(row.total_amount),
    paidAmount: safeNum(row.paid_amount),
    balance: safeNum(row.balance),
    status: Number(row.status),
    statusName: row.status_name || paymentStatusName(row.status, row.type),
    confirmStatus: row.confirm_status != null ? Number(row.confirm_status) : 1,
    dueDate: row.due_date || null,
    remark: row.remark || null,
    statementName: row.statement_name,
    sourceOrderId: row.source_order_id != null ? Number(row.source_order_id) : null,
    sourceOrderNo: row.source_order_no || row.order_no,
    sourcePath: row.source_path || null,
    receiptTaskId: row.receipt_task_id != null ? Number(row.receipt_task_id) : null,
    receiptTaskNo: row.receipt_task_no || null,
    receiptPath: row.receipt_path || null,
    createdAt: row.created_at,
  }))

  return {
    summary: {
      totalRecords: Number(summaryRow.totalRecords || 0),
      totalAmount: safeNum(summaryRow.totalAmount),
      paidAmount: safeNum(summaryRow.paidAmount),
      balance: safeNum(summaryRow.balance),
      overdueCount: Number(summaryRow.overdueCount || 0),
      pendingCount: Number(summaryRow.pendingCount || 0),
    },
    list,
    type: typeNum,
    pagination: {
      page: pageNum,
      pageSize: pageSizeNum,
      total: Number(countRow.total || 0),
    },
  }
}

/**
 * 行级成本来源标签（2026-09-27 P2）。由**同一个聚合**里的两个量推出，不额外查询：
 *  - `snapshot`  全部走出库成本快照（精确）
 *  - `estimated` 有明细缺快照，但能用当前进价估算
 *  - `missing`   有明细完全没有成本（按 0 计）——毛利不可信，必须能在该行看到
 *  - `mixed`     估算与缺失同时存在（同时给出估算额与缺失行数）
 * 放在后端是为了让页面与导出共用同一判定，避免两端各算一套。
 */
function costBasisOf(row) {
  const estimated = safeNum(row.estimated_cost_amount)
  const missing = Number(row.missing_cost_line_count || 0)
  if (missing > 0 && estimated > 0) return 'mixed'
  if (missing > 0) return 'missing'
  if (estimated > 0) return 'estimated'
  return 'snapshot'
}

async function profitAnalysis(params = {}) {
  const { summaryRow, stockSummaryRow, slowSummaryRow, saleRows, productRows, stockRows, slowRows } = await fetchProfitAnalysisRows(params)
  const saleAmount = safeNum(summaryRow.saleAmount)
  const costAmount = safeNum(summaryRow.costAmount)

  return {
    summary: {
      saleAmount,
      costAmount,
      grossProfit: saleAmount - costAmount,
      /* 成本基准（2026-09-27 P2）：这是**经营估算口径**——快照优先，缺快照时用「当前进价」估算，
         完全无成本的行记 0；与凭证侧的**快照记账口径**（成本未知即记 0）不是一回事，勿混称。
         两个量供页面/导出提示，避免把估算毛利当成精确利润。 */
      estimatedCostAmount: safeNum(summaryRow.estimatedCostAmount),
      missingCostLineCount: Number(summaryRow.missingCostLineCount || 0),
      stockValue: safeNum(stockSummaryRow.stockValue),
      slowMovingValue: safeNum(slowSummaryRow.slowMovingValue),
      slowMovingCount: Number(slowSummaryRow.slowMovingCount || 0),
    },
    saleOrders: saleRows.map(row => ({
      id: Number(row.id),
      orderNo: row.order_no,
      customerName: row.customer_name,
      warehouseName: row.warehouse_name,
      totalAmount: safeNum(row.total_amount),
      costAmount: safeNum(row.cost_amount),
      grossProfit: safeNum(row.gross_profit),
      marginRate: safeNum(row.total_amount) > 0 ? ((safeNum(row.gross_profit) / safeNum(row.total_amount)) * 100) : 0,
      // 行级成本来源（2026-09-27 P2）：让用户能在**这一行**就看出毛利可不可信——
      // 缺失成本的订单会顶着 100% 毛利排在榜首，只有全局汇总提示是不够的。
      estimatedCostAmount: safeNum(row.estimated_cost_amount),
      missingCostLineCount: Number(row.missing_cost_line_count || 0),
      costBasis: costBasisOf(row),
      path: `/sale/${row.id}`,
    })),
    products: productRows.map(row => ({
      id: Number(row.id),
      code: row.code,
      name: row.name,
      unit: row.unit,
      articleNumber: row.article_number || null,
      spec: row.spec || null,
      color: row.color || null,
      totalQty: safeNum(row.total_qty),
      revenueAmount: safeNum(row.revenue_amount),
      costAmount: safeNum(row.cost_amount),
      grossProfit: safeNum(row.gross_profit),
      marginRate: safeNum(row.revenue_amount) > 0 ? ((safeNum(row.gross_profit) / safeNum(row.revenue_amount)) * 100) : 0,
      // 行级成本来源：与销售榜同口径
      estimatedCostAmount: safeNum(row.estimated_cost_amount),
      missingCostLineCount: Number(row.missing_cost_line_count || 0),
      costBasis: costBasisOf(row),
      path: `/products/${row.id}`,
    })),
    stockValue: stockRows.map(row => ({
      id: Number(row.id),
      code: row.code,
      name: row.name,
      unit: row.unit,
      articleNumber: row.article_number || null,
      spec: row.spec || null,
      color: row.color || null,
      warehouseId: Number(row.warehouse_id),
      warehouseName: row.warehouse_name,
      totalQty: safeNum(row.total_qty),
      totalValue: safeNum(row.total_value),
      path: `/inventory/overview?keyword=${encodeURIComponent(row.code || row.name)}&warehouseId=${row.warehouse_id}&warehouseName=${encodeURIComponent(row.warehouse_name || '')}`,
    })),
    slowMoving: slowRows.map(row => ({
      id: Number(row.id),
      code: row.code,
      name: row.name,
      unit: row.unit,
      articleNumber: row.article_number || null,
      spec: row.spec || null,
      color: row.color || null,
      currentQty: safeNum(row.current_qty),
      stockValue: safeNum(row.stock_value),
      lastOutboundAt: row.last_outbound_at || null,
      outbound90d: safeNum(row.outbound_90d),
      path: `/inventory/overview?keyword=${encodeURIComponent(row.code || row.name)}`,
    })),
  }
}

/** 经营 KPI：销售净额/毛利/回款/订单数/客单 + 对比期 + 月度趋势 + 当月分仓。gmv key 保持兼容。 */
async function kpiMetrics(params = {}) {
  const { period, prevPeriod, current, previous, trend, byWarehouse } = await fetchKpiReportRows(params)
  // 环比变化率（%）：上期为负时按绝对值作分母；上期为 0 时返回 null（同为0则0）
  const pct = (cur, prev) => {
    const c = Number(cur) || 0
    const p = Number(prev) || 0
    if (p === 0) return c === 0 ? 0 : null
    return Math.round(((c - p) / Math.abs(p)) * 1000) / 10
  }
  return {
    period,
    prevPeriod,
    trend,
    byWarehouse,
    /* 成本基准（2026-09-27 P2）：这是**经营估算口径**——快照优先，缺快照时用「当前进价」估算；
       它与凭证侧的**快照记账口径**（成本未知即记 0）是两回事，不要混称"成本记账口径"。
       **两期都要给**：KPI 卡片展示"当期 vs 上期 + 环比"，只给当期的话，上期存在缺失/估算时
       环比会被无提示地当成可靠。**只读补充字段**，刻意不放进 metrics 数组（避免多出指标卡）；
       trend / byWarehouse 的外层聚合没有这两列，故它们不含此口径——见 mapKpiValues。 */
    costBasis: {
      current: {
        estimatedCostAmount: Number(current.estimatedCostAmount ?? 0),
        missingCostLineCount: Number(current.missingCostLineCount ?? 0),
      },
      previous: {
        estimatedCostAmount: Number(previous.estimatedCostAmount ?? 0),
        missingCostLineCount: Number(previous.missingCostLineCount ?? 0),
      },
    },
    metrics: [
      { key: 'gmv', label: '销售净额', current: current.gmv, previous: previous.gmv, changePct: pct(current.gmv, previous.gmv) },
      { key: 'grossProfit', label: '毛利', current: current.grossProfit, previous: previous.grossProfit, changePct: pct(current.grossProfit, previous.grossProfit) },
      { key: 'orderCount', label: '订单数', current: current.orderCount, previous: previous.orderCount, changePct: pct(current.orderCount, previous.orderCount) },
      { key: 'received', label: '回款', current: current.received, previous: previous.received, changePct: pct(current.received, previous.received) },
      { key: 'avgOrderValue', label: '平均客单', current: current.avgOrderValue, previous: previous.avgOrderValue, changePct: pct(current.avgOrderValue, previous.avgOrderValue) },
    ],
  }
}

/**
 * avg_cost 对账报表（文档12）：容器口径 vs 缓存口径的数量/价值漂移检查。
 * 容器口径 = ACTIVE 容器 remaining_qty 合计 × avg_cost（唯一事实源）；
 * 缓存口径 = inventory_stock.quantity × avg_cost（只应由 syncStockFromContainers 写）。
 * 数量或价值有差异即视为缓存漂移（违反 docs/claude-md-archive-2026-09-04.md 不变量 1/2），提示走 resync 修复。
 * 纯只读，不写库。基座复用 inventory.service 的 findStockDrift，与
 * /inventory/check-consistency 同一实现，避免同一不变量两套 SQL。
 */
async function avgCostReconciliation({ scopeWarehouseIds = null, includeReserved = false, reviewer = null } = {}) {
  const { findStockDrift } = require('../inventory/inventory.service')
  const { cashCents, cashNumber } = require('../../utils/cashMoney')
  const previewLimit = 200
  const { list: all, reserved, matchedRows = all.length } = await findStockDrift({ scopeWarehouseIds, includeReserved, previewLimit })
  const list = all.slice(0, previewLimit)
  const dimensions = new Set()
  let allCents = 0n, shownCents = 0n, driftedCount = 0
  for (const [i, row] of all.entries()) {
    const cents = row.diffValue === 0 ? 0n : cashCents(row.diffValue)
    allCents += cents
    if (row.drifted) dimensions.add(row.rowKey)
    if (i < list.length) {
      shownCents += cents
      if (row.drifted) driftedCount++
    }
  }
  // 原字段继续指实物对账。仅可查看库存时一并核对预占，不把预占计入库存价值。
  const allDriftedCount = dimensions.size
  const result = {
    ok: allDriftedCount === 0,
    driftedCount,
    totalDiffValue: cashNumber(shownCents),
    allDriftedCount,
    allDiffValue: cashNumber(allCents),
    totalRows: list.length,
    list,
    matchedRows,
    truncated: matchedRows > list.length,
  }
  if (reviewer) {
    const { stockReviewVersion } = require('../inventory/inventory.reconciliation')
    result.reviewVersion = stockReviewVersion(reviewer, scopeWarehouseIds, all.filter(row => row.drifted),
      includeReserved ? reserved : null)
  }
  if (!includeReserved) return result
  for (const row of reserved) dimensions.add(row.rowKey)
  return {
    ...result,
    allConsistent: dimensions.size === 0,
    affectedDimensions: dimensions.size,
    reservedDriftedCount: reserved.length,
    reservedList: reserved.slice(0, previewLimit),
    reservedTruncated: reserved.length > previewLimit,
  }
}

/**
 * 采购价格趋势：按商品查询已收齐采购单的逐月均价序列。
 * productId 必填（无商品维度的全库均价没有业务意义）；非法值 400。
 */
async function purchasePriceTrend({ productId = null, startDate = null, endDate = null, scopeWarehouseIds = null } = {}) {
  const pid = Number(productId)
  if (!Number.isInteger(pid) || pid <= 0) throw new AppError('请选择商品', 400)
  const rows = await fetchPurchasePriceTrend({ productId: pid, startDate, endDate, scopeWarehouseIds })
  return rows.map(r => ({
    month: r.month,
    avgPrice: Math.round(Number(r.avg_price) * 100) / 100,
    orderCount: Number(r.order_count),
  }))
}

module.exports = {
  purchaseStats,
  saleStats,
  inventoryStats,
  pdaPerformance,
  warehouseOps,
  roleWorkbench,
  reconciliationReport,
  profitAnalysis,
  kpiMetrics,
  avgCostReconciliation,
  purchasePriceTrend,
}
