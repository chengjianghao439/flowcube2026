'use strict'

const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { beijingTodayYmd } = require('../../utils/backendTime')
const { scopeFilter } = require('../../utils/warehouseScope')
const { getInventoryDisplayProjectionSql } = require('../inventory/inventoryProjection')
const { createdRange } = require('./reports.created-range')
const { withExportSnapshot } = require('../../utils/exportRows')
const { effectiveCostSql } = require('../../utils/costBasis')

async function fetchOne(sql, params = [], conn = pool) {
  const [rows] = await conn.query(sql, params)
  return rows[0] || {}
}

async function fetchMany(sql, params = [], conn = pool) {
  const [rows] = await conn.query(sql, params)
  return rows
}

// 销售报表与销售列表使用同一整单权限：不能展示含越权明细仓的局部销售单。
function saleReportScope(scopeWarehouseIds) {
  const wh = scopeFilter(scopeWarehouseIds, 'so.warehouse_id')
  if (!Array.isArray(scopeWarehouseIds) || !scopeWarehouseIds.length) return wh
  return {
    sql: `${wh.sql} AND NOT EXISTS (SELECT 1 FROM sale_order_items si_scope WHERE si_scope.order_id = so.id AND si_scope.warehouse_id NOT IN (?))`,
    params: [...wh.params, scopeWarehouseIds],
  }
}

async function fetchProfitAnalysisRows({ startDate = null, endDate = null, scopeWarehouseIds = null } = {}) {
  const saleDate = createdRange({ startDate, endDate }, 'profit')
  return withExportSnapshot(pool, conn => readProfitRows(conn, saleDate, scopeWarehouseIds))
}

async function readProfitRows(conn, saleDate, scopeWarehouseIds) {
  const inventoryDisplayProjectionSql = getInventoryDisplayProjectionSql()
  const dateClause = saleDate.clauses.length ? ' AND ' + saleDate.clauses.join(' AND ') : ''
  const soWh = saleReportScope(scopeWarehouseIds)
  const ipWh = scopeFilter(scopeWarehouseIds, 'ip.warehouse_id')
  const lWh = scopeFilter(scopeWarehouseIds, 'l.warehouse_id')
  // 包含已出库(4)与已有实际发货的执行中订单(3)，并扣减已执行销售退货(status=3)的净额与成本，
  // 避免部分发货被遗漏或全额退货后报表仍虚报高营收与毛利。
  const saleWhere = `WHERE so.deleted_at IS NULL AND (so.status = 4 OR (so.status = 3 AND EXISTS (SELECT 1 FROM sale_order_items si_s WHERE si_s.order_id = so.id AND COALESCE(si_s.shipped_qty, 0) > 0)))${dateClause}${soWh.sql}`
  const saleParams = [...saleDate.params, ...soWh.params]

  const effCostP = effectiveCostSql('p')
  const effCostPr = effectiveCostSql('p_r')
  const effQtyExpr = 'CASE WHEN so.status = 4 THEN soi.quantity ELSE COALESCE(soi.shipped_qty, 0) END'
  const effGrossExpr = 'CASE WHEN so.status = 4 THEN soi.amount ELSE ROUND(COALESCE(soi.shipped_qty, 0) * soi.unit_price, 2) END'
  const kitConfirmedGrossExpr = `(SELECT COALESCE(SUM(dg.confirmed_gross), 0) FROM sale_dispatch_groups dg WHERE dg.order_id = so.id AND dg.confirmed_at IS NOT NULL AND dg.active = 1)`
  const shippedOrderNetExpr = `CASE
    WHEN so.status = 4
      THEN GREATEST(0, GREATEST(0, so.total_amount) - GREATEST(0, COALESCE(so.discount_amount, 0)))
    WHEN so.commercial_model = 'kit-v1'
      THEN GREATEST(0, (${kitConfirmedGrossExpr}) - COALESCE(GREATEST(0, COALESCE(so.discount_amount, 0)) * (${kitConfirmedGrossExpr}) / NULLIF(GREATEST(0, so.total_amount), 0), 0))
    ELSE GREATEST(0, COALESCE(SUM(${effGrossExpr}), 0) - COALESCE(GREATEST(0, COALESCE(so.discount_amount, 0)) * COALESCE(SUM(${effGrossExpr}), 0) / NULLIF(GREATEST(0, so.total_amount), 0), 0))
  END`
  // 销项税额扣减（统一不含税收入口径）：扣除主账套(company_id=1)已开具未红冲销项发票税额；
  // 部分出库(status=3)按已发净额占整单折后净额比例分摊销项税，防止整单预开票把部分发货收入扣成 0。
  const orderFullNetExpr = 'GREATEST(0, GREATEST(0, so.total_amount) - GREATEST(0, COALESCE(so.discount_amount, 0)))'
  const rawOutputTaxExpr = `COALESCE((
    SELECT SUM(fi.tax_amount)
    FROM fin_invoices fi
    WHERE fi.company_id = 1 AND fi.invoice_type = 2 AND fi.source_type = 'sale_order' AND fi.source_id = so.id
      AND fi.status = 1 AND fi.deleted_at IS NULL
  ), 0)`
  const orderOutputTaxExpr = `CASE
    WHEN so.status = 4 THEN LEAST(${shippedOrderNetExpr}, ${rawOutputTaxExpr})
    ELSE LEAST(${shippedOrderNetExpr}, ROUND(${rawOutputTaxExpr} * LEAST(1, COALESCE((${shippedOrderNetExpr}) / NULLIF(${orderFullNetExpr}, 0), 0)), 2))
  END`
  const orderTaxExclRatioExpr = `CASE WHEN (${shippedOrderNetExpr}) > 0 THEN GREATEST(0, (${shippedOrderNetExpr}) - (${orderOutputTaxExpr})) / (${shippedOrderNetExpr}) ELSE 1 END`
  const orderReturnRevExpr = `COALESCE((
    SELECT SUM(sr.total_amount)
    FROM sale_returns sr
    WHERE sr.sale_order_id = so.id AND sr.status = 3 AND sr.deleted_at IS NULL
  ), 0)`
  const orderReturnCostExpr = `COALESCE((
    SELECT SUM(
      COALESCE(rti_agg.good_qty, sri.quantity) * COALESCE(soi_r.cost_snapshot, NULLIF(${effCostPr}, 0), 0)
    )
    FROM sale_returns sr
    INNER JOIN sale_return_items sri ON sri.return_id = sr.id
    LEFT JOIN (
      SELECT rti.return_item_id, SUM(GREATEST(0, rti.checked_qty - rti.rejected_qty)) AS good_qty
      FROM return_task_items rti
      INNER JOIN return_tasks rt ON rt.id = rti.task_id AND rt.return_type = 'sale' AND rt.deleted_at IS NULL
      GROUP BY rti.return_item_id
    ) rti_agg ON rti_agg.return_item_id = sri.id
    LEFT JOIN sale_order_items soi_r ON soi_r.id = sri.sale_item_id AND soi_r.order_id = sr.sale_order_id
    LEFT JOIN product_items p_r ON p_r.id = sri.product_id
    WHERE sr.sale_order_id = so.id AND sr.status = 3 AND sr.deleted_at IS NULL
  ), 0)`

  const saleOrderSql = `SELECT
       so.id, so.order_no, so.customer_name, so.warehouse_name, so.created_at, so.status,
       GREATEST(0, (${shippedOrderNetExpr}) - (${orderOutputTaxExpr})) AS shipped_net_amount,
       (${orderTaxExclRatioExpr}) AS tax_excl_ratio,
       GREATEST(0, (${shippedOrderNetExpr}) - (${orderOutputTaxExpr}) - ROUND((${orderReturnRevExpr}) * (${orderTaxExclRatioExpr}), 2)) AS total_amount,
       COALESCE(SUM(${effGrossExpr}), 0) AS items_amount,
       GREATEST(0, COALESCE(SUM((${effQtyExpr}) * COALESCE(soi.cost_snapshot, NULLIF(${effCostP}, 0), 0)), 0) - (${orderReturnCostExpr})) AS cost_amount,
       COALESCE(SUM(CASE WHEN (${effQtyExpr}) > 0 AND soi.cost_snapshot IS NULL AND (${effCostP}) <> 0
                         THEN (${effQtyExpr}) * (${effCostP}) ELSE 0 END), 0) AS estimated_cost_amount,
       COALESCE(SUM(CASE WHEN (${effQtyExpr}) > 0 AND soi.cost_snapshot IS NULL AND (${effCostP}) = 0 THEN 1 ELSE 0 END), 0) AS missing_cost_line_count
     FROM sale_orders so
     INNER JOIN sale_order_items soi ON soi.order_id = so.id
     INNER JOIN product_items p ON p.id = soi.product_id
     ${saleWhere}
     GROUP BY so.id`

  const productEffQty = 'CASE WHEN so.status = 4 THEN soi.quantity ELSE COALESCE(soi.shipped_qty, 0) END'
  const productEffGross = 'CASE WHEN so.status = 4 THEN soi.amount ELSE ROUND(COALESCE(soi.shipped_qty, 0) * soi.unit_price, 2) END'
  const lineRetMatchCond = `(sri.sale_item_id = soi.id OR (sri.sale_item_id IS NULL AND sri.product_id = soi.product_id AND soi.id = (SELECT MIN(soi_m.id) FROM sale_order_items soi_m WHERE soi_m.order_id = so.id AND soi_m.product_id = soi.product_id)))`
  const lineRetQtyExpr = `COALESCE((
    SELECT SUM(COALESCE(rti_agg.good_qty, sri.quantity))
    FROM sale_returns sr
    INNER JOIN sale_return_items sri ON sri.return_id = sr.id
    LEFT JOIN (
      SELECT rti.return_item_id, SUM(GREATEST(0, rti.checked_qty - rti.rejected_qty)) AS good_qty
      FROM return_task_items rti
      INNER JOIN return_tasks rt ON rt.id = rti.task_id AND rt.return_type = 'sale' AND rt.deleted_at IS NULL
      GROUP BY rti.return_item_id
    ) rti_agg ON rti_agg.return_item_id = sri.id
    WHERE sr.sale_order_id = so.id AND sr.status = 3 AND sr.deleted_at IS NULL
      AND ${lineRetMatchCond}
  ), 0)`
  // 新分位回执落库时，退货行已按实际合格量写成冲减净额。只认同单同行的执行凭据，
  // 不按申请标记推断，也不通过联接回执展开重复的退货行。
  const lineRetRevExpr = `COALESCE((
    SELECT SUM(
      CASE
        WHEN sri.dispatch_component_id IS NOT NULL THEN COALESCE(cri.financial_amount, sri.amount)
        WHEN sr.cash_policy = 'ordinary-net-v1' THEN sri.amount
        WHEN sr.cash_policy = 'cash-cents-v1' AND sr.ordinary_net_basis_order_id = so.id
          AND EXISTS (
            SELECT 1 FROM sale_ordinary_return_receipts net_receipt
            WHERE net_receipt.order_id = so.id AND net_receipt.return_item_id = sri.id
              AND net_receipt.cash_execution_basis IS NOT NULL
          ) THEN sri.amount
        WHEN rti_agg.good_qty IS NOT NULL AND sri.quantity > 0
          THEN ROUND(sri.amount * rti_agg.good_qty / sri.quantity, 2)
        ELSE sri.amount
      END
    )
    FROM sale_returns sr
    INNER JOIN sale_return_items sri ON sri.return_id = sr.id
    LEFT JOIN sale_commercial_refund_receipts cri ON cri.return_item_id = sri.id
    LEFT JOIN (
      SELECT rti.return_item_id, SUM(GREATEST(0, rti.checked_qty - rti.rejected_qty)) AS good_qty
      FROM return_task_items rti
      INNER JOIN return_tasks rt ON rt.id = rti.task_id AND rt.return_type = 'sale' AND rt.deleted_at IS NULL
      GROUP BY rti.return_item_id
    ) rti_agg ON rti_agg.return_item_id = sri.id
    WHERE sr.sale_order_id = so.id AND sr.status = 3 AND sr.deleted_at IS NULL
      AND ${lineRetMatchCond}
  ), 0)`
  const productRevenue = `COALESCE(SUM(GREATEST(0, COALESCE(so.shipped_net_amount * (${productEffGross}) / NULLIF(so.items_amount, 0), 0) - ROUND((${lineRetRevExpr}) * COALESCE(so.tax_excl_ratio, 1), 2))), 0)`
  const productCost = `COALESCE(SUM(GREATEST(0, (${productEffQty}) - (${lineRetQtyExpr})) * COALESCE(soi.cost_snapshot, NULLIF(${effCostP}, 0), 0)), 0)`

  // 分两批有限并发（3 + 4），既显著降低响应延迟又避免单请求打满 3.5 GiB 主机连接池。
  const [summaryRow, saleRows, productRows] = await Promise.all([
    fetchOne(
      `SELECT COALESCE(SUM(s.total_amount), 0) AS saleAmount,
              COALESCE(SUM(s.cost_amount), 0) AS costAmount,
              COALESCE(SUM(s.estimated_cost_amount), 0) AS estimatedCostAmount,
              COALESCE(SUM(s.missing_cost_line_count), 0) AS missingCostLineCount
       FROM (${saleOrderSql}) s`,
      saleParams, conn,
    ),
    fetchMany(
      `SELECT s.*, s.total_amount - s.cost_amount AS gross_profit
       FROM (${saleOrderSql}) s
       ORDER BY gross_profit DESC, s.created_at DESC, s.id DESC
       LIMIT 20`,
      saleParams, conn,
    ),
    fetchMany(
      `SELECT
         p.id, p.code, p.name, p.unit, p.article_number, p.spec, p.color,
         COALESCE(SUM(GREATEST(0, (${productEffQty}) - (${lineRetQtyExpr}))), 0) AS total_qty,
         ${productRevenue} AS revenue_amount,
         ${productCost} AS cost_amount,
         ${productRevenue} - ${productCost} AS gross_profit,
         COALESCE(SUM(CASE WHEN (${productEffQty}) > 0 AND soi.cost_snapshot IS NULL AND (${effCostP}) <> 0
                           THEN (${productEffQty}) * (${effCostP}) ELSE 0 END), 0) AS estimated_cost_amount,
         COALESCE(SUM(CASE WHEN (${productEffQty}) > 0 AND soi.cost_snapshot IS NULL AND (${effCostP}) = 0 THEN 1 ELSE 0 END), 0) AS missing_cost_line_count
       FROM (${saleOrderSql}) so
       INNER JOIN sale_order_items soi ON soi.order_id = so.id
       INNER JOIN product_items p ON p.id = soi.product_id
       GROUP BY p.id, p.code, p.name, p.unit, p.article_number, p.spec, p.color
       ORDER BY gross_profit DESC, revenue_amount DESC, p.id ASC
       LIMIT 20`,
      saleParams, conn,
    ),
  ])

  const stockFrom = `FROM ${inventoryDisplayProjectionSql} ip
     INNER JOIN product_items p ON p.id = ip.product_id
     INNER JOIN inventory_warehouses w ON w.id = ip.warehouse_id
     WHERE p.deleted_at IS NULL AND w.deleted_at IS NULL${ipWh.sql}`

  const slowFrom = `FROM product_items p
     INNER JOIN (
       SELECT ip.product_id, SUM(ip.quantity) AS qty,
              SUM(ip.quantity * (${effCostP})) AS value
       ${stockFrom}
       GROUP BY ip.product_id
     ) st ON st.product_id = p.id
     LEFT JOIN (
       SELECT l.product_id,
              MAX(l.created_at) AS last_outbound_at,
              SUM(CASE WHEN l.created_at >= DATE_SUB(CURDATE(), INTERVAL 90 DAY) THEN l.quantity ELSE 0 END) AS outbound_90d
       FROM inventory_logs l
       INNER JOIN inventory_warehouses w ON w.id = l.warehouse_id AND w.deleted_at IS NULL
       WHERE l.type = 2${lWh.sql}
       GROUP BY l.product_id
     ) lo ON lo.product_id = p.id
     WHERE p.deleted_at IS NULL AND st.qty > 0
       AND (lo.last_outbound_at IS NULL OR lo.last_outbound_at < DATE_SUB(CURDATE(), INTERVAL 90 DAY))`
  const slowParams = [...ipWh.params, ...lWh.params]

  const [stockSummaryRow, stockRows, slowSummaryRow, slowRows] = await Promise.all([
    fetchOne(
      `SELECT COALESCE(SUM(ip.quantity * (${effCostP})), 0) AS stockValue
       ${stockFrom}`,
      ipWh.params, conn,
    ),
    fetchMany(
      `SELECT
         p.id, p.code, p.name, p.unit, p.article_number, p.spec, p.color,
         w.id AS warehouse_id, w.name AS warehouse_name,
         SUM(ip.quantity) AS total_qty,
         SUM(ip.quantity * (${effCostP})) AS total_value
       ${stockFrom}
       GROUP BY p.id, p.code, p.name, p.unit, p.article_number, p.spec, p.color, w.id, w.name
       ORDER BY total_value DESC, p.id ASC, w.id ASC
       LIMIT 30`,
      ipWh.params, conn,
    ),
    fetchOne(
      `SELECT COUNT(*) AS slowMovingCount, COALESCE(SUM(st.value), 0) AS slowMovingValue
       ${slowFrom}`,
      slowParams, conn,
    ),
    fetchMany(
      `SELECT
         p.id, p.code, p.name, p.unit, p.article_number, p.spec, p.color,
         st.qty AS current_qty, st.value AS stock_value,
         lo.last_outbound_at, COALESCE(lo.outbound_90d, 0) AS outbound_90d
       ${slowFrom}
       ORDER BY stock_value DESC, current_qty DESC, p.id ASC
       LIMIT 30`,
      slowParams, conn,
    ),
  ])

  return { summaryRow, stockSummaryRow, slowSummaryRow, saleRows, productRows, stockRows, slowRows }
}

function shiftKpiMonth(period, delta) {
  const [year, month] = period.split('-').map(Number)
  const serial = year * 12 + month - 1 + delta
  const shiftedYear = Math.floor(serial / 12)
  if (shiftedYear < 1000 || shiftedYear > 9999) {
    throw new AppError('统计日期窗口超出支持范围（1000 至 9999 年）', 400, 'KPI_PERIOD_OUT_OF_RANGE')
  }
  return `${shiftedYear}-${String(serial % 12 + 1).padStart(2, '0')}`
}

/** 统一验证 KPI 月份与窗口；所有边界均须是 MySQL DATE 支持的月份首日。 */
function normalizeKpiParams({ period = null, offsetPeriods = -1, months = 12, scopeWarehouseIds = null } = {}) {
  const selected = period == null || period === '' ? beijingTodayYmd().slice(0, 7) : period
  if (typeof selected !== 'string' || !/^[1-9]\d{3}-(?:0[1-9]|1[0-2])$/.test(selected)) {
    throw new AppError('统计月份无效，请使用 YYYY-MM 格式和有效年月', 400, 'KPI_INVALID_PERIOD')
  }
  const offset = Number(offsetPeriods)
  const count = Number(months)
  if (!Number.isInteger(offset) || offset < -36 || offset > 36) {
    throw new AppError('对比月份偏移必须是 -36 到 36 的整数', 400, 'KPI_INVALID_OFFSET')
  }
  if (!Number.isInteger(count) || count < 1 || count > 36) {
    throw new AppError('趋势月份数必须是 1 到 36 的整数', 400, 'KPI_INVALID_MONTHS')
  }
  for (const delta of [1, offset, offset + 1, -(count - 1)]) shiftKpiMonth(selected, delta)
  return { period: selected, offsetPeriods: offset, months: count, scopeWarehouseIds }
}

function kpiSalesQuery(start, end, scopeWarehouseIds) {
  const wh = saleReportScope(scopeWarehouseIds)
  const effCostP = effectiveCostSql('p')
  const effCostPr = effectiveCostSql('p_r')
  const effQty = 'CASE WHEN so.status = 4 THEN soi.quantity ELSE COALESCE(soi.shipped_qty, 0) END'
  const effGross = 'CASE WHEN so.status = 4 THEN soi.amount ELSE ROUND(COALESCE(soi.shipped_qty, 0) * soi.unit_price, 2) END'
  const kitGross = `(SELECT COALESCE(SUM(dg.confirmed_gross), 0) FROM sale_dispatch_groups dg WHERE dg.order_id = so.id AND dg.confirmed_at IS NOT NULL AND dg.active = 1)`
  const shippedNet = `CASE
    WHEN so.status = 4
      THEN GREATEST(0, GREATEST(0, so.total_amount) - GREATEST(0, COALESCE(so.discount_amount, 0)))
    WHEN so.commercial_model = 'kit-v1'
      THEN GREATEST(0, (${kitGross}) - COALESCE(GREATEST(0, COALESCE(so.discount_amount, 0)) * (${kitGross}) / NULLIF(GREATEST(0, so.total_amount), 0), 0))
    ELSE GREATEST(0, COALESCE(SUM(${effGross}), 0) - COALESCE(GREATEST(0, COALESCE(so.discount_amount, 0)) * COALESCE(SUM(${effGross}), 0) / NULLIF(GREATEST(0, so.total_amount), 0), 0))
  END`
  const fullNet = 'GREATEST(0, GREATEST(0, so.total_amount) - GREATEST(0, COALESCE(so.discount_amount, 0)))'
  const rawOutTax = `COALESCE((
    SELECT SUM(fi.tax_amount)
    FROM fin_invoices fi
    WHERE fi.company_id = 1 AND fi.invoice_type = 2 AND fi.source_type = 'sale_order' AND fi.source_id = so.id
      AND fi.status = 1 AND fi.deleted_at IS NULL
  ), 0)`
  const outTax = `CASE
    WHEN so.status = 4 THEN LEAST(${shippedNet}, ${rawOutTax})
    ELSE LEAST(${shippedNet}, ROUND(${rawOutTax} * LEAST(1, COALESCE((${shippedNet}) / NULLIF(${fullNet}, 0), 0)), 2))
  END`
  const kpiTaxExclRatio = `CASE WHEN (${shippedNet}) > 0 THEN GREATEST(0, (${shippedNet}) - (${outTax})) / (${shippedNet}) ELSE 1 END`
  const retRev = `COALESCE((
    SELECT SUM(sr.total_amount)
    FROM sale_returns sr
    WHERE sr.sale_order_id = so.id AND sr.status = 3 AND sr.deleted_at IS NULL
  ), 0)`
  const retCost = `COALESCE((
    SELECT SUM(
      COALESCE(rti_agg.good_qty, sri.quantity) * COALESCE(soi_r.cost_snapshot, NULLIF(${effCostPr}, 0), 0)
    )
    FROM sale_returns sr
    INNER JOIN sale_return_items sri ON sri.return_id = sr.id
    LEFT JOIN (
      SELECT rti.return_item_id, SUM(GREATEST(0, rti.checked_qty - rti.rejected_qty)) AS good_qty
      FROM return_task_items rti
      INNER JOIN return_tasks rt ON rt.id = rti.task_id AND rt.return_type = 'sale' AND rt.deleted_at IS NULL
      GROUP BY rti.return_item_id
    ) rti_agg ON rti_agg.return_item_id = sri.id
    LEFT JOIN sale_order_items soi_r ON soi_r.id = sri.sale_item_id AND soi_r.order_id = sr.sale_order_id
    LEFT JOIN product_items p_r ON p_r.id = sri.product_id
    WHERE sr.sale_order_id = so.id AND sr.status = 3 AND sr.deleted_at IS NULL
  ), 0)`
  return {
    sql: `SELECT so.id, so.sale_date, so.warehouse_id, so.warehouse_name,
            GREATEST(0, (${shippedNet}) - (${outTax}) - ROUND((${retRev}) * (${kpiTaxExclRatio}), 2)) AS gmv,
            GREATEST(0, COALESCE(SUM((${effQty}) * COALESCE(soi.cost_snapshot, NULLIF(${effCostP}, 0), 0)), 0) - (${retCost})) AS cost,
            COALESCE(SUM(CASE WHEN (${effQty}) > 0 AND soi.cost_snapshot IS NULL AND (${effCostP}) <> 0
                              THEN (${effQty}) * (${effCostP}) ELSE 0 END), 0) AS estimated_cost_amount,
            COALESCE(SUM(CASE WHEN (${effQty}) > 0 AND soi.cost_snapshot IS NULL AND (${effCostP}) = 0 THEN 1 ELSE 0 END), 0) AS missing_cost_line_count
          FROM sale_orders so
          INNER JOIN sale_order_items soi ON soi.order_id = so.id
          INNER JOIN product_items p ON p.id = soi.product_id
          WHERE so.deleted_at IS NULL
            AND (so.status = 4 OR (so.status = 3 AND EXISTS (SELECT 1 FROM sale_order_items si_s WHERE si_s.order_id = so.id AND COALESCE(si_s.shipped_qty, 0) > 0)))
            AND so.sale_date >= ? AND so.sale_date < ?${wh.sql}
          GROUP BY so.id`,
    params: [start, end, ...wh.params],
  }
}

function kpiReceiptsQuery(start, end, scopeWarehouseIds) {
  const wh = saleReportScope(scopeWarehouseIds)
  const receiptScope = !Array.isArray(scopeWarehouseIds) ? ''
    : ` AND EXISTS (SELECT 1 FROM sale_orders so WHERE so.id = pr.order_id AND so.deleted_at IS NULL${wh.sql})`
  return {
    sql: `FROM payment_entries pe
          INNER JOIN payment_records pr ON pr.id = pe.record_id AND pr.type = 2
          WHERE pe.payment_date >= ? AND pe.payment_date < ?${receiptScope}`,
    params: [start, end, ...wh.params],
  }
}

function mapKpiValues(sale = {}, received = 0) {
  const gmv = Number(sale.gmv || 0)
  const cost = Number(sale.cost || 0)
  const orderCount = Number(sale.orderCount || 0)
  return {
    gmv: Math.round(gmv * 100) / 100,
    grossProfit: Math.round((gmv - cost) * 100) / 100,
    orderCount,
    received: Math.round(Number(received || 0) * 100) / 100,
    avgOrderValue: orderCount > 0 ? Math.round((gmv / orderCount) * 100) / 100 : 0,
    ...(sale.estimatedCostAmount === undefined ? {} : {
      estimatedCostAmount: Math.round(Number(sale.estimatedCostAmount || 0) * 100) / 100,
      missingCostLineCount: Number(sale.missingCostLineCount || 0),
    }),
  }
}

/** KPI 当期与对比期：销售按业务日期，回款按到账日期，均用半开月区间。 */
async function fetchKpiRows(params = {}, conn = pool) {
  const { period, offsetPeriods, scopeWarehouseIds } = normalizeKpiParams(params)
  const prevPeriod = shiftKpiMonth(period, offsetPeriods)
  const readMonth = async (month) => {
    const start = `${month}-01`
    const end = `${shiftKpiMonth(month, 1)}-01`
    const saleQuery = kpiSalesQuery(start, end, scopeWarehouseIds)
    const receiptQuery = kpiReceiptsQuery(start, end, scopeWarehouseIds)
    const [sale, receipt] = await Promise.all([
      fetchOne(
        `SELECT COALESCE(SUM(s.gmv), 0) AS gmv, COALESCE(SUM(s.cost), 0) AS cost, COUNT(*) AS orderCount,
                COALESCE(SUM(s.estimated_cost_amount), 0) AS estimatedCostAmount,
                COALESCE(SUM(s.missing_cost_line_count), 0) AS missingCostLineCount
         FROM (${saleQuery.sql}) s`, saleQuery.params, conn,
      ),
      fetchOne(`SELECT COALESCE(SUM(pe.amount), 0) AS received ${receiptQuery.sql}`, receiptQuery.params, conn),
    ])
    return mapKpiValues(sale, receipt.received)
  }
  const [current, previous] = await Promise.all([readMonth(period), readMonth(prevPeriod)])
  return { period, prevPeriod, current, previous }
}

/** 最近 N 个月（含所选月）；查询在数据库截断至下月首日，空月补零。 */
async function fetchKpiTrendRows(params = {}, conn = pool) {
  const { period, months, scopeWarehouseIds } = normalizeKpiParams(params)
  const start = `${shiftKpiMonth(period, -(months - 1))}-01`
  const end = `${shiftKpiMonth(period, 1)}-01`
  const saleQuery = kpiSalesQuery(start, end, scopeWarehouseIds)
  const receiptQuery = kpiReceiptsQuery(start, end, scopeWarehouseIds)
  const [saleRows, receiptRows] = await Promise.all([
    fetchMany(
      `SELECT DATE_FORMAT(s.sale_date, '%Y-%m') AS month,
              COALESCE(SUM(s.gmv), 0) AS gmv, COALESCE(SUM(s.cost), 0) AS cost, COUNT(*) AS orderCount
       FROM (${saleQuery.sql}) s
       GROUP BY month ORDER BY month ASC`, saleQuery.params, conn,
    ),
    fetchMany(
      `SELECT DATE_FORMAT(pe.payment_date, '%Y-%m') AS month, COALESCE(SUM(pe.amount), 0) AS received
       ${receiptQuery.sql}
       GROUP BY month ORDER BY month ASC`, receiptQuery.params, conn,
    ),
  ])
  const saleMap = new Map(saleRows.map(r => [r.month, r]))
  const receiptMap = new Map(receiptRows.map(r => [r.month, r.received]))
  return Array.from({ length: months }, (_, i) => {
    const month = shiftKpiMonth(period, i - (months - 1))
    return { month, ...mapKpiValues(saleMap.get(month), receiptMap.get(month)) }
  })
}

/** 分仓归属沿用订单头；按仓库 ID 合并历史名称变化，已删除仓的历史销售保留。 */
async function fetchKpiByWarehouseRows(params = {}, conn = pool) {
  const { period, scopeWarehouseIds } = normalizeKpiParams(params)
  const saleQuery = kpiSalesQuery(`${period}-01`, `${shiftKpiMonth(period, 1)}-01`, scopeWarehouseIds)
  const rows = await fetchMany(
    `SELECT s.warehouse_id, COALESCE(MAX(w.name), MAX(s.warehouse_name)) AS warehouse_name,
            COALESCE(SUM(s.gmv), 0) AS gmv, COALESCE(SUM(s.cost), 0) AS cost, COUNT(*) AS orderCount
     FROM (${saleQuery.sql}) s
     LEFT JOIN inventory_warehouses w ON w.id = s.warehouse_id
     GROUP BY s.warehouse_id
     ORDER BY gmv DESC, s.warehouse_id ASC`, saleQuery.params, conn,
  )
  return rows.map(r => {
    const { received: _received, ...values } = mapKpiValues(r)
    return { warehouseId: Number(r.warehouse_id), warehouseName: r.warehouse_name, ...values }
  })
}

async function fetchKpiReportRows(params = {}) {
  const normalized = normalizeKpiParams(params)
  return withExportSnapshot(pool, async conn => {
    const comparison = await fetchKpiRows(normalized, conn)
    const trend = await fetchKpiTrendRows(normalized, conn)
    const byWarehouse = await fetchKpiByWarehouseRows(normalized, conn)
    return { ...comparison, trend, byWarehouse }
  })
}

module.exports = {
  fetchKpiReportRows,
  fetchProfitAnalysisRows,
  normalizeKpiParams,
  fetchKpiRows,
  fetchKpiTrendRows,
  fetchKpiByWarehouseRows,
}
