'use strict'

const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { beijingTodayYmd } = require('../../utils/backendTime')
const { scopeFilter } = require('../../utils/warehouseScope')
const { getInventoryDisplayProjectionSql } = require('../inventory/inventoryProjection')
const { createdRange } = require('./reports.created-range')
const { withExportSnapshot } = require('../../utils/exportRows')
const { saleEligibility, readAdjustedSales, adjustedSaleJoin } = require('./reports.frozen-sales')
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
  const saleWhere = `WHERE ${saleEligibility}${dateClause}${soWh.sql}`
  const filters = [...saleDate.params, ...soWh.params]
  const adjusted = adjustedSaleJoin(await readAdjustedSales(conn, saleWhere, filters))
  const saleParams = [...adjusted.params, ...filters]

  const effCostP = effectiveCostSql('p')
  const effCostPr = effectiveCostSql('p_r')
  const effQtyExpr = 'CASE WHEN so.status = 4 THEN soi.quantity ELSE COALESCE(soi.shipped_qty, 0) END'
  const effGrossExpr = 'CASE WHEN so.status = 4 THEN soi.amount ELSE ROUND(COALESCE(soi.shipped_qty, 0) * soi.unit_price, 2) END'
  const kitConfirmedGrossExpr = `(SELECT COALESCE(SUM(dg.confirmed_gross), 0) FROM sale_dispatch_groups dg WHERE dg.order_id = so.id AND dg.confirmed_at IS NOT NULL AND dg.active = 1)`
  const fullNet = 'GREATEST(0, GREATEST(0, so.total_amount) - GREATEST(0, COALESCE(so.discount_amount, 0)))'
  const knownNet = adjusted.earned(`CASE WHEN so.status = 4 THEN ${fullNet} END`)
  // GROUP BY 物化时只保存原始分子、分母。提前存储除法结果会截短中间精度，
  // 令后续税额比例与原来按完整表达式计算的结果不同。
  const shippedOrderNetExpr = `COALESCE(a.known_net, CASE
    WHEN a.commercial_model = 'kit-v1'
      THEN GREATEST(0, a.kit_gross - COALESCE(a.discount * a.kit_gross / NULLIF(a.gross, 0), 0))
    ELSE GREATEST(0, a.items_amount - COALESCE(a.discount * a.items_amount / NULLIF(a.gross, 0), 0))
  END)`
  // 销项税额扣减（统一不含税收入口径）：扣除主账套(company_id=1)已开具未红冲销项发票税额；
  // 部分出库(status=3)按已发净额占整单折后净额比例分摊销项税，防止整单预开票把部分发货收入扣成 0。
  const orderFullNetExpr = adjusted.target(fullNet)
  const rawOutputTaxExpr = `COALESCE((
    SELECT SUM(fi.tax_amount)
    FROM fin_invoices fi
    WHERE fi.company_id = 1 AND fi.invoice_type = 2 AND fi.source_type = 'sale_order' AND fi.source_id = so.id
      AND fi.status = 1 AND fi.deleted_at IS NULL
  ), 0)`
  const orderOutputTaxExpr = `CASE
    WHEN b.status = 4 THEN LEAST(b.shipped_before_tax, b.raw_output_tax)
    ELSE LEAST(b.shipped_before_tax, ROUND(b.raw_output_tax * LEAST(1, COALESCE(b.shipped_before_tax / NULLIF(b.full_net, 0), 0)), 2))
  END`
  const orderTaxExclRatioExpr = `CASE WHEN o.shipped_before_tax > 0 THEN GREATEST(0, o.shipped_before_tax - o.output_tax) / o.shipped_before_tax ELSE 1 END`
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

  // 按原范围先聚合到每单一行。两张榜共用这层，避免税额与已发净额随每个引用重复展开。
  const orderBasisSql = `SELECT
       so.id, so.order_no, so.customer_name, so.warehouse_name, so.created_at, so.status,
       so.commercial_model, GREATEST(0, so.total_amount) AS gross,
       GREATEST(0, COALESCE(so.discount_amount, 0)) AS discount,
       CASE WHEN so.status = 3 AND so.commercial_model = 'kit-v1' THEN ${kitConfirmedGrossExpr} END AS kit_gross,
       ${knownNet} AS known_net, ${orderFullNetExpr} AS full_net,
       ${rawOutputTaxExpr} AS raw_output_tax, ${orderReturnRevExpr} AS returned_amount,
       COALESCE(SUM(${effGrossExpr}), 0) AS items_amount,
       GREATEST(0, COALESCE(SUM((${effQtyExpr}) * COALESCE(soi.cost_snapshot, NULLIF(${effCostP}, 0), 0)), 0) - (${orderReturnCostExpr})) AS cost_amount,
       COALESCE(SUM(CASE WHEN (${effQtyExpr}) > 0 AND soi.cost_snapshot IS NULL AND (${effCostP}) <> 0
                         THEN (${effQtyExpr}) * (${effCostP}) ELSE 0 END), 0) AS estimated_cost_amount,
       COALESCE(SUM(CASE WHEN (${effQtyExpr}) > 0 AND soi.cost_snapshot IS NULL AND (${effCostP}) = 0 THEN 1 ELSE 0 END), 0) AS missing_cost_line_count
     FROM sale_orders so
     INNER JOIN sale_order_items soi ON soi.order_id = so.id
     INNER JOIN product_items p ON p.id = soi.product_id
     ${adjusted.sql}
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

  const productTotalsSql = `SELECT
         p.id, p.code, p.name, p.unit, p.article_number, p.spec, p.color,
         COALESCE(SUM(GREATEST(0, (${productEffQty}) - (${lineRetQtyExpr}))), 0) AS total_qty,
         ${productRevenue} AS revenue_amount,
         ${productCost} AS cost_amount,
         COALESCE(SUM(CASE WHEN (${productEffQty}) > 0 AND soi.cost_snapshot IS NULL AND (${effCostP}) <> 0
                           THEN (${productEffQty}) * (${effCostP}) ELSE 0 END), 0) AS estimated_cost_amount,
         COALESCE(SUM(CASE WHEN (${productEffQty}) > 0 AND soi.cost_snapshot IS NULL AND (${effCostP}) = 0 THEN 1 ELSE 0 END), 0) AS missing_cost_line_count
       FROM sale_amounts so
       INNER JOIN sale_order_items soi ON soi.order_id = so.id
       INNER JOIN product_items p ON p.id = soi.product_id
       GROUP BY p.id, p.code, p.name, p.unit, p.article_number, p.spec, p.color`

  // 订单汇总先覆盖全集，两个榜单分别排序、截取。UNION ALL 仅合并两种标记，
  // 不混合日期、商品信息或精度不同的 DECIMAL。外层还原各榜的同额排序。
  // 成本窗口让 MySQL 在订单金额算完后物化 sale_amounts，保留原逐单 DECIMAL 精度。
  // 商品分摊与收入汇总都读该结果，不能跨过这层直接代入未物化的除法余数。
  const boards = await fetchMany(
    `SELECT ranks.* FROM (
       WITH order_basis AS (${orderBasisSql}),
       shipped_amounts AS (
         SELECT a.*, ${shippedOrderNetExpr} AS shipped_before_tax FROM order_basis a
       ),
       order_tax AS (
         SELECT b.*, ${orderOutputTaxExpr} AS output_tax FROM shipped_amounts b
       ),
       sale_amounts AS (
         SELECT o.id, o.order_no, o.customer_name, o.warehouse_name, o.created_at, o.status,
                GREATEST(0, o.shipped_before_tax - o.output_tax) AS shipped_net_amount,
                ${orderTaxExclRatioExpr} AS tax_excl_ratio,
                GREATEST(0, o.shipped_before_tax - o.output_tax - ROUND(o.returned_amount * (${orderTaxExclRatioExpr}), 2)) AS total_amount,
                o.items_amount, o.cost_amount, o.estimated_cost_amount, o.missing_cost_line_count,
                SUM(o.cost_amount) OVER () AS costAmount,
                SUM(o.estimated_cost_amount) OVER () AS estimatedCostAmount,
                SUM(o.missing_cost_line_count) OVER () AS missingCostLineCount
         FROM order_tax o
       ),
       sale_top AS (
         SELECT s.id, s.order_no, s.customer_name, s.warehouse_name, s.created_at, s.status,
                s.shipped_net_amount, s.tax_excl_ratio, s.total_amount, s.items_amount,
                s.cost_amount, s.estimated_cost_amount, s.missing_cost_line_count,
                s.total_amount - s.cost_amount AS gross_profit,
                SUM(s.total_amount) OVER () AS saleAmount,
                s.costAmount, s.estimatedCostAmount, s.missingCostLineCount
         FROM sale_amounts s
         ORDER BY gross_profit DESC, s.created_at DESC, s.id DESC
         LIMIT 20
       ),
       product_totals AS (${productTotalsSql}),
       product_top AS (
         SELECT p.*, p.revenue_amount - p.cost_amount AS gross_profit
         FROM product_totals p
         ORDER BY gross_profit DESC, p.revenue_amount DESC, p.id ASC
         LIMIT 20
       )
       SELECT s.*, p.id AS product_id, p.code, p.name, p.unit, p.article_number, p.spec, p.color,
              p.total_qty, p.revenue_amount, p.cost_amount AS product_cost_amount,
              p.gross_profit AS product_gross_profit, p.estimated_cost_amount AS product_estimated_cost_amount,
              p.missing_cost_line_count AS product_missing_cost_line_count
       FROM (SELECT 1 AS sale_side UNION ALL SELECT 0) side
       LEFT JOIN sale_top s ON side.sale_side = 1
       LEFT JOIN product_top p ON side.sale_side = 0
     ) ranks
     WHERE ranks.id IS NOT NULL OR ranks.product_id IS NOT NULL
     ORDER BY ranks.gross_profit DESC, ranks.created_at DESC, ranks.id DESC,
              ranks.product_gross_profit DESC, ranks.revenue_amount DESC, ranks.product_id ASC`,
    saleParams, conn,
  )
  const saleRows = [], productRows = []
  for (const row of boards) {
    const {
      product_id, code, name, unit, article_number, spec, color, total_qty, revenue_amount,
      product_cost_amount, product_gross_profit, product_estimated_cost_amount, product_missing_cost_line_count,
      ...sale
    } = row
    if (sale.id != null) saleRows.push(sale)
    else if (product_id != null) productRows.push({
      id: product_id, code, name, unit, article_number, spec, color, total_qty, revenue_amount,
      cost_amount: product_cost_amount, gross_profit: product_gross_profit,
      estimated_cost_amount: product_estimated_cost_amount, missing_cost_line_count: product_missing_cost_line_count,
    })
  }

  const { saleAmount = 0, costAmount = 0, estimatedCostAmount = 0, missingCostLineCount = 0 } = saleRows[0] || {}
  const summaryRow = { saleAmount, costAmount, estimatedCostAmount, missingCostLineCount }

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

// 一份 KPI 报表只读一次冻结依据。对比月可能不在趋势窗口内，不读取中间无关月份。
async function kpiAdjustments(conn, { period, months, offsetPeriods, scopeWarehouseIds }) {
  const start = shiftKpiMonth(period, 1 - months)
  const previous = shiftKpiMonth(period, offsetPeriods)
  const bounds = [`${start}-01`, `${shiftKpiMonth(period, 1)}-01`]
  let dateSql = 'so.sale_date >= ? AND so.sale_date < ?'
  if (previous < start || previous > period) {
    dateSql = `((${dateSql}) OR (so.sale_date >= ? AND so.sale_date < ?))`
    bounds.push(`${previous}-01`, `${shiftKpiMonth(previous, 1)}-01`)
  }
  const wh = saleReportScope(scopeWarehouseIds)
  return readAdjustedSales(conn, `WHERE ${saleEligibility} AND ${dateSql}${wh.sql}`, [...bounds, ...wh.params])
}

function kpiSalesQuery(start, end, scopeWarehouseIds, adjustments) {
  const adjusted = adjustedSaleJoin(adjustments, start, end)
  const wh = saleReportScope(scopeWarehouseIds)
  const effCostP = effectiveCostSql('p')
  const effCostPr = effectiveCostSql('p_r')
  const effQty = 'CASE WHEN so.status = 4 THEN soi.quantity ELSE COALESCE(soi.shipped_qty, 0) END'
  const effGross = 'CASE WHEN so.status = 4 THEN soi.amount ELSE ROUND(COALESCE(soi.shipped_qty, 0) * soi.unit_price, 2) END'
  const kitGross = `(SELECT COALESCE(SUM(dg.confirmed_gross), 0) FROM sale_dispatch_groups dg WHERE dg.order_id = so.id AND dg.confirmed_at IS NOT NULL AND dg.active = 1)`
  const fullNet = 'GREATEST(0, GREATEST(0, so.total_amount) - GREATEST(0, COALESCE(so.discount_amount, 0)))'
  const knownNet = adjusted.earned(`CASE WHEN so.status = 4 THEN ${fullNet} END`)
  // 先按单汇总原始金额，组合确认、销项税和已发毛额各读取一次。
  // 部分出库的折扣除法保留在最终订单表达式内，以免中间结果落列后截短税额比例。
  const shippedNet = `COALESCE(x.known_net, CASE
    WHEN x.commercial_model = 'kit-v1'
      THEN GREATEST(0, x.kit_gross - COALESCE(x.discount * x.kit_gross / NULLIF(x.gross, 0), 0))
    ELSE GREATEST(0, x.items_amount - COALESCE(x.discount * x.items_amount / NULLIF(x.gross, 0), 0))
  END)`
  const rawOutTax = `COALESCE((
    SELECT SUM(fi.tax_amount)
    FROM fin_invoices fi
    WHERE fi.company_id = 1 AND fi.invoice_type = 2 AND fi.source_type = 'sale_order' AND fi.source_id = so.id
      AND fi.status = 1 AND fi.deleted_at IS NULL
  ), 0)`
  const outTax = `CASE
    WHEN x.status = 4 THEN LEAST(${shippedNet}, x.raw_output_tax)
    ELSE LEAST(${shippedNet}, ROUND(x.raw_output_tax * LEAST(1, COALESCE((${shippedNet}) / NULLIF(x.full_net, 0), 0)), 2))
  END`
  const kpiTaxExclRatio = `CASE WHEN (${shippedNet}) > 0 THEN GREATEST(0, (${shippedNet}) - (${outTax})) / (${shippedNet}) ELSE 1 END`
  const retRev = `COALESCE((
    SELECT SUM(sr.total_amount)
    FROM sale_returns sr
    WHERE sr.sale_order_id = x.id AND sr.status = 3 AND sr.deleted_at IS NULL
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
  // 退货按本单收入比例扣减。保持先生成每单的 DECIMAL 结果，再按月或按仓累计。
  return {
    sql: `SELECT x.id, x.sale_date, x.warehouse_id, x.warehouse_name,
            GREATEST(0, (${shippedNet}) - (${outTax}) - ROUND((${retRev}) * (${kpiTaxExclRatio}), 2)) AS gmv,
            x.cost, x.estimated_cost_amount, x.missing_cost_line_count
          FROM (
            SELECT so.id, so.sale_date, so.warehouse_id, so.warehouse_name, so.status, so.commercial_model,
              GREATEST(0, so.total_amount) AS gross,
              GREATEST(0, COALESCE(so.discount_amount, 0)) AS discount,
              CASE WHEN so.status = 3 AND so.commercial_model = 'kit-v1' THEN ${kitGross} END AS kit_gross,
              ${knownNet} AS known_net, ${adjusted.target(fullNet)} AS full_net,
              ${rawOutTax} AS raw_output_tax, COALESCE(SUM(${effGross}), 0) AS items_amount,
              GREATEST(0, COALESCE(SUM((${effQty}) * COALESCE(soi.cost_snapshot, NULLIF(${effCostP}, 0), 0)), 0) - (${retCost})) AS cost,
              COALESCE(SUM(CASE WHEN (${effQty}) > 0 AND soi.cost_snapshot IS NULL AND (${effCostP}) <> 0
                                THEN (${effQty}) * (${effCostP}) ELSE 0 END), 0) AS estimated_cost_amount,
              COALESCE(SUM(CASE WHEN (${effQty}) > 0 AND soi.cost_snapshot IS NULL AND (${effCostP}) = 0 THEN 1 ELSE 0 END), 0) AS missing_cost_line_count
            FROM sale_orders so
            INNER JOIN sale_order_items soi ON soi.order_id = so.id
            INNER JOIN product_items p ON p.id = soi.product_id
            ${adjusted.sql}
            WHERE ${saleEligibility}
              AND so.sale_date >= ? AND so.sale_date < ?${wh.sql}
            GROUP BY so.id
          ) x`,
    params: [...adjusted.params, start, end, ...wh.params],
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

const kpiTotals = `COALESCE(SUM(s.gmv), 0) AS gmv, COALESCE(SUM(s.cost), 0) AS cost, COUNT(*) AS orderCount,
                   COALESCE(SUM(s.estimated_cost_amount), 0) AS estimatedCostAmount,
                   COALESCE(SUM(s.missing_cost_line_count), 0) AS missingCostLineCount`

async function readKpiMonth(conn, month, scopeWarehouseIds, adjustments) {
  const start = `${month}-01`
  const end = `${shiftKpiMonth(month, 1)}-01`
  const saleQuery = kpiSalesQuery(start, end, scopeWarehouseIds, adjustments)
  const receiptQuery = kpiReceiptsQuery(start, end, scopeWarehouseIds)
  const [sale, receipt] = await Promise.all([
    fetchOne(`SELECT ${kpiTotals} FROM (${saleQuery.sql}) s`, saleQuery.params, conn),
    fetchOne(`SELECT COALESCE(SUM(pe.amount), 0) AS received ${receiptQuery.sql}`, receiptQuery.params, conn),
  ])
  return mapKpiValues(sale, receipt.received)
}

/** KPI 当期与对比期：销售按业务日期，回款按到账日期，均用半开月区间。 */
async function fetchKpiRows(params = {}, conn = pool, sharedAdjustments) {
  const normalized = normalizeKpiParams(params)
  const { period, offsetPeriods, scopeWarehouseIds } = normalized
  const adjustments = sharedAdjustments ?? await kpiAdjustments(conn, { ...normalized, months: 1 })
  const prevPeriod = shiftKpiMonth(period, offsetPeriods)
  const readMonth = month => readKpiMonth(conn, month, scopeWarehouseIds, adjustments)
  const [current, previous] = await Promise.all([readMonth(period), readMonth(prevPeriod)])
  return { period, prevPeriod, current, previous }
}

/** 最近 N 个月（含所选月）；查询在数据库截断至下月首日，空月补零。 */
async function fetchKpiTrendRows(params = {}, conn = pool, sharedAdjustments) {
  const normalized = normalizeKpiParams(params)
  const { period, months, scopeWarehouseIds } = normalized
  const adjustments = sharedAdjustments ?? await kpiAdjustments(conn, { ...normalized, offsetPeriods: 0 })
  const start = `${shiftKpiMonth(period, -(months - 1))}-01`
  const end = `${shiftKpiMonth(period, 1)}-01`
  const saleQuery = kpiSalesQuery(start, end, scopeWarehouseIds, adjustments)
  const receiptQuery = kpiReceiptsQuery(start, end, scopeWarehouseIds)
  // 销售与到账的日期、归属不同。先各按月聚合再合并，保留只有到账的月份。
  const rows = await fetchMany(
    `SELECT month, SUM(gmv) AS gmv, SUM(cost) AS cost, SUM(orderCount) AS orderCount, SUM(received) AS received
     FROM (
       SELECT DATE_FORMAT(s.sale_date, '%Y-%m') AS month, SUM(s.gmv) AS gmv, SUM(s.cost) AS cost,
              COUNT(*) AS orderCount, 0 AS received
       FROM (${saleQuery.sql}) s GROUP BY month
       UNION ALL
       SELECT DATE_FORMAT(pe.payment_date, '%Y-%m') AS month, 0, 0, 0, SUM(pe.amount)
       ${receiptQuery.sql} GROUP BY month
     ) monthly GROUP BY month ORDER BY month ASC`,
    [...saleQuery.params, ...receiptQuery.params], conn,
  )
  const byMonth = new Map(rows.map(row => [row.month, row]))
  return Array.from({ length: months }, (_, i) => {
    const month = shiftKpiMonth(period, i - (months - 1))
    const row = byMonth.get(month)
    return { month, ...mapKpiValues(row, row?.received) }
  })
}

/** 分仓归属沿用订单头；按仓库 ID 合并历史名称变化，已删除仓的历史销售保留。 */
async function fetchKpiByWarehouseRows(params = {}, conn = pool, sharedAdjustments) {
  const normalized = normalizeKpiParams(params)
  const { period, scopeWarehouseIds } = normalized
  const adjustments = sharedAdjustments ?? await kpiAdjustments(conn, { ...normalized, offsetPeriods: 0, months: 1 })
  const saleQuery = kpiSalesQuery(`${period}-01`, `${shiftKpiMonth(period, 1)}-01`, scopeWarehouseIds, adjustments)
  const rows = await fetchMany(
    `SELECT s.warehouse_id, COALESCE(MAX(w.name), MAX(s.warehouse_name)) AS warehouse_name,
            COALESCE(SUM(s.gmv), 0) AS gmv, COALESCE(SUM(s.cost), 0) AS cost, COUNT(*) AS orderCount
     FROM (${saleQuery.sql}) s
     LEFT JOIN inventory_warehouses w ON w.id = s.warehouse_id
     GROUP BY s.warehouse_id
     ORDER BY gmv DESC, s.warehouse_id ASC`, saleQuery.params, conn,
  )
  return rows.map(mapKpiWarehouse)
}

function mapKpiWarehouse(row) {
  const { gmv, cost, orderCount } = row
  const { received: _received, ...values } = mapKpiValues({ gmv, cost, orderCount })
  return { warehouseId: Number(row.warehouse_id), warehouseName: row.warehouse_name, ...values }
}

async function fetchKpiReportRows(params = {}) {
  const normalized = normalizeKpiParams(params)
  const { period, months, offsetPeriods, scopeWarehouseIds } = normalized
  const prevPeriod = shiftKpiMonth(period, offsetPeriods)
  const first = shiftKpiMonth(period, 1 - months)
  const start = `${first}-01`
  const end = `${shiftKpiMonth(period, 1)}-01`
  return withExportSnapshot(pool, async conn => {
    const adjustments = await kpiAdjustments(conn, normalized)
    const saleQuery = kpiSalesQuery(start, end, scopeWarehouseIds, adjustments)
    // 一次汇总产出每月小计和当期分仓。月小计直接由原始销售金额计算，避免累加舍入后的分仓数值。
    // sale_date 已按半开区间排除 NULL，总计的月份为 NULL。用 GROUPING 区分小计与空仓分组。
    const sales = await fetchMany(
      `SELECT m.*, COALESCE(w.name, m.snapshot_name) AS warehouse_name
       FROM (
         SELECT DATE_FORMAT(s.sale_date, '%Y-%m') AS month, s.warehouse_id,
                GROUPING(s.warehouse_id) AS month_total, MAX(s.warehouse_name) AS snapshot_name,
                ${kpiTotals}
         FROM (${saleQuery.sql}) s
         GROUP BY month, s.warehouse_id WITH ROLLUP
       ) m
       LEFT JOIN inventory_warehouses w ON w.id = m.warehouse_id
       WHERE m.month IS NOT NULL AND (m.month_total = 1 OR m.month = ?)
       ORDER BY m.gmv DESC, m.warehouse_id ASC`,
      [...saleQuery.params, period], conn,
    )
    const monthly = new Map()
    const byWarehouse = []
    for (const row of sales) {
      if (Number(row.month_total) === 1) monthly.set(row.month, row)
      else byWarehouse.push(mapKpiWarehouse(row))
    }

    // 到账和销售分开按月汇总，避免遗漏无销售但有回款的月份。
    const receiptQuery = kpiReceiptsQuery(start, end, scopeWarehouseIds)
    const receipts = await fetchMany(
      `SELECT DATE_FORMAT(pe.payment_date, '%Y-%m') AS month, SUM(pe.amount) AS received
       ${receiptQuery.sql} GROUP BY month`, receiptQuery.params, conn,
    )
    const received = new Map(receipts.map(r => [r.month, r.received]))
    const card = month => mapKpiValues(monthly.get(month) ?? { estimatedCostAmount: 0 }, received.get(month))
    const current = card(period)
    const previous = prevPeriod >= first && prevPeriod <= period
      ? card(prevPeriod)
      : await readKpiMonth(conn, prevPeriod, scopeWarehouseIds, adjustments)
    const trend = Array.from({ length: months }, (_, i) => {
      const month = shiftKpiMonth(first, i)
      const { estimatedCostAmount: _estimated, missingCostLineCount: _missing, ...values } = card(month)
      return { month, ...values }
    })
    return { period, prevPeriod, current, previous, trend, byWarehouse }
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
