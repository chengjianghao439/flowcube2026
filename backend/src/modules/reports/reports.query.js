const { assertSqlIdentifier } = require('../../utils/sqlIdentifier')
const { normalizePagination } = require('../../utils/pagination')
const { pool } = require('../../config/db')
const { buildDateFilter, buildTimestampDateFilter } = require('./reports.helpers')
const { effectiveCostSql } = require('../../utils/costBasis')
const { SETTLEMENT_SCOPE_COLUMN, isValidSettlementType } = require('../../constants/settlementType')
const { getInventoryDisplayProjectionSql } = require('../inventory/inventoryProjection')
const { saleDocumentScopeFilter } = require('../../utils/saleDocumentScope')
const { scopeFilter } = require('../../utils/warehouseScope')
const { filterInboundPurchaseRows } = require('../inbound-tasks/inbound-purchase-visibility')
const { beijingTodayYmd } = require('../../utils/backendTime')
const logger = require('../../utils/logger')
const AppError = require('../../utils/AppError')
const { WT_STATUS, WT_STATUS_ACTIVE } = require('../../constants/warehouseTaskStatus')
const { getStatusRule } = require('../../constants/documentStatusRules')
const { CONTAINER_STATUS } = require('../../engine/containerEngine')

async function fetchOne(sql, params = [], conn = pool) {
  const [[row]] = await conn.query(sql, params)
  return row || {}
}

async function fetchMany(sql, params = [], conn = pool) {
  const [rows] = await conn.query(sql, params)
  return rows || []
}

async function fetchOptional(metricName, promise) {
  try {
    return await promise
  } catch (e) {
    logger.warn(
      '报表可选指标查询失败，已标记为不可用',
      {
        metricName,
        degradation: 'report_metric_fallback',
        error: e?.message || String(e),
      },
      'Reports',
    )
    return null
  }
}

async function fetchPurchaseStatsRows({ startDate, endDate, scopeWarehouseIds = null }) {
  const { sql: dateCond, params: dateParams } = buildTimestampDateFilter('o.created_at', startDate, endDate)
  const wh = scopeFilter(scopeWarehouseIds, 'o.warehouse_id')

  const byMonth = await fetchMany(
    `SELECT DATE_FORMAT(o.created_at,'%Y-%m') AS month,
            COUNT(*) AS order_count,
            SUM(o.total_amount) AS total_amount,
            SUM(CASE WHEN o.status=3 THEN o.total_amount ELSE 0 END) AS received_amount
     FROM purchase_orders o
     WHERE o.deleted_at IS NULL AND o.status != 4 ${dateCond}${wh.sql}
     GROUP BY month ORDER BY month ASC`,
    [...dateParams, ...wh.params],
  )

  const bySupplier = await fetchMany(
    `SELECT o.supplier_id, o.supplier_name,
            COUNT(*) AS order_count,
            SUM(o.total_amount) AS total_amount,
            SUM(CASE WHEN o.status=3 THEN o.total_amount ELSE 0 END) AS received_amount
     FROM purchase_orders o
     WHERE o.deleted_at IS NULL AND o.status != 4 ${dateCond}${wh.sql}
     GROUP BY o.supplier_id, o.supplier_name ORDER BY total_amount DESC LIMIT 20`,
    [...dateParams, ...wh.params],
  )

  const byProduct = await fetchMany(
    `SELECT i.product_id, i.product_code, i.product_name, i.article_number, i.spec, i.color,
            SUM(i.quantity) AS total_qty, SUM(i.amount) AS total_amount
     FROM purchase_order_items i
     JOIN purchase_orders o ON i.order_id = o.id
     WHERE o.deleted_at IS NULL AND o.status = 3 ${dateCond}${wh.sql}
     GROUP BY i.product_id, i.product_code, i.product_name, i.article_number, i.spec, i.color ORDER BY total_amount DESC LIMIT 20`,
    [...dateParams, ...wh.params],
  )

  return { byMonth, bySupplier, byProduct }
}

async function fetchSaleStatsRows({ startDate, endDate, scopeWarehouseIds = null }) {
  const { sql: dateCond, params: dateParams } = buildTimestampDateFilter('o.created_at', startDate, endDate)
  const wh = saleDocumentScopeFilter(scopeWarehouseIds, 'o.id')

  const byMonth = await fetchMany(
    `SELECT DATE_FORMAT(o.created_at,'%Y-%m') AS month,
            COUNT(*) AS order_count,
            SUM(o.total_amount) AS total_amount,
            SUM(CASE WHEN o.status=4 THEN o.total_amount ELSE 0 END) AS shipped_amount
     FROM sale_orders o
     WHERE o.deleted_at IS NULL AND o.status != 5 ${dateCond}${wh.sql}
     GROUP BY month ORDER BY month ASC`,
    [...dateParams, ...wh.params],
  )

  const byCustomer = await fetchMany(
    `SELECT o.customer_id, o.customer_name,
            COUNT(*) AS order_count,
            SUM(o.total_amount) AS total_amount
     FROM sale_orders o
     WHERE o.deleted_at IS NULL AND o.status != 5 ${dateCond}${wh.sql}
     GROUP BY o.customer_id, o.customer_name ORDER BY total_amount DESC LIMIT 20`,
    [...dateParams, ...wh.params],
  )

  const byProduct = await fetchMany(
    `SELECT i.product_code, i.product_name, i.article_number, i.spec, i.color,
            SUM(i.quantity) AS total_qty, SUM(i.amount) AS total_amount
     FROM sale_order_items i
     JOIN sale_orders o ON i.order_id = o.id
     WHERE o.deleted_at IS NULL AND o.status = 4 ${dateCond}${wh.sql}
     GROUP BY i.product_code, i.product_name, i.article_number, i.spec, i.color ORDER BY total_amount DESC LIMIT 20`,
    [...dateParams, ...wh.params],
  )

  return { byMonth, byCustomer, byProduct }
}

const DAY_MS = 24 * 60 * 60 * 1000
function turnoverPeriod(startDate, endDate) {
  const today = beijingTodayYmd()
  const start = Date.parse(startDate)
  const end = Date.parse(endDate)
  const validDay = (value, ms) => Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value
  if (!validDay(startDate, start) || !validDay(endDate, end) || start > end || endDate > today) {
    return { unavailableReason: 'date_range_required', days: null }
  }
  // 同库存流水清理的配置。边界日可能只留半天，所以从次日零点起才可核完整期。
  const configured = Number(process.env.INVENTORY_LOG_TTL_DAYS)
  const retentionDays = Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : 180
  if (start < Date.parse(today) - (retentionDays - 1) * DAY_MS) {
    return { unavailableReason: 'history_outside_retention', days: null }
  }
  return { unavailableReason: null, days: (end - start) / DAY_MS + 1 }
}

async function fetchInventoryStatsRows({ startDate, endDate, scopeWarehouseIds = null }) {
  const inventoryDisplayProjectionSql = getInventoryDisplayProjectionSql()
  const { sql: dateCond, params: dateParams } = buildTimestampDateFilter('l.created_at', startDate, endDate)
  const lWh = scopeFilter(scopeWarehouseIds, 'l.warehouse_id')
  const ipWh = scopeFilter(scopeWarehouseIds, 'ip.warehouse_id')
  const period = turnoverPeriod(startDate, endDate)
  const turnover = await fetchMany(
    `WITH bounds AS (
       SELECT CAST(? AS DATE) AS proof_start, DATE_ADD(CAST(? AS DATE), INTERVAL 1 DAY) AS end_exclusive
     ), ranked_products AS (
       SELECT l.product_id, COUNT(*) AS log_count,
              SUM(CASE WHEN l.type=1 THEN l.quantity ELSE 0 END) AS inbound_qty,
              SUM(CASE WHEN l.type=2 THEN l.quantity ELSE 0 END) AS outbound_qty
       FROM inventory_logs l JOIN product_items p ON p.id=l.product_id
       WHERE p.deleted_at IS NULL${dateCond}${lWh.sql}
       GROUP BY l.product_id ORDER BY outbound_qty DESC, l.product_id LIMIT 30
     ), scoped_stock AS (
       SELECT ip.product_id, ip.warehouse_id, ip.quantity, ip.updated_at
       FROM inventory_stock ip JOIN ranked_products rp ON rp.product_id=ip.product_id
       WHERE 1=1${ipWh.sql}
     ), history AS (
       SELECT l.product_id, l.warehouse_id, l.type, l.ref_type, l.quantity, l.before_qty, l.after_qty, l.created_at,
              LAG(l.after_qty) OVER stock_trace AS previous_qty,
              LEAD(l.id) OVER stock_trace AS next_id
       FROM inventory_logs l JOIN ranked_products rp ON rp.product_id=l.product_id CROSS JOIN bounds b
       WHERE l.created_at >= b.proof_start AND l.created_at <= NOW()${lWh.sql}
       WINDOW stock_trace AS (PARTITION BY l.product_id,l.warehouse_id ORDER BY l.created_at,l.id)
     ), warehouse_history AS (
       SELECT h.product_id, h.warehouse_id,
              SUM(IF(h.created_at < b.end_exclusive,h.after_qty-h.before_qty,0)) AS period_change,
              SUM(IF(h.created_at >= b.end_exclusive,h.after_qty-h.before_qty,0)) AS later_change,
              MAX(IF(h.next_id IS NULL,h.after_qty,NULL)) AS latest_quantity,
              SUM(CASE WHEN h.quantity < 0 OR h.before_qty < 0 OR h.after_qty < 0
                 OR (h.previous_qty IS NOT NULL AND h.previous_qty <> h.before_qty) THEN 1
                WHEN h.type=1 AND h.after_qty-h.before_qty=h.quantity THEN 0
                WHEN h.type=2 AND h.before_qty-h.after_qty=h.quantity THEN 0
                WHEN h.type=3 AND h.ref_type='container_split' AND h.after_qty=h.before_qty THEN 0
                WHEN h.type=3 AND h.ref_type='inbound_task' AND h.before_qty-h.after_qty=h.quantity THEN 0
                ELSE 1 END) AS gaps
       FROM history h CROSS JOIN bounds b GROUP BY h.product_id,h.warehouse_id
     ), dimensions AS (
       SELECT product_id,warehouse_id FROM scoped_stock
       UNION
       SELECT product_id,warehouse_id FROM warehouse_history
     ), product_totals AS (
       SELECT d.product_id,
              SUM(COALESCE(s.quantity,0)) AS current_qty,
              SUM(COALESCE(s.quantity,0)-COALESCE(h.later_change,0)) AS period_end_qty,
              SUM(COALESCE(h.period_change,0)) AS period_change,
              SUM(CASE WHEN h.product_id IS NULL THEN COALESCE(s.updated_at>=b.proof_start,0)
                       WHEN h.latest_quantity <> COALESCE(s.quantity,0) THEN 1
                       ELSE h.gaps END) AS history_gaps
       FROM dimensions d
       LEFT JOIN scoped_stock s ON s.product_id=d.product_id AND s.warehouse_id=d.warehouse_id
       LEFT JOIN warehouse_history h ON h.product_id=d.product_id AND h.warehouse_id=d.warehouse_id
       CROSS JOIN bounds b GROUP BY d.product_id
     )
     SELECT p.code,p.name,p.unit,p.article_number,p.spec,p.color,
            rp.inbound_qty,rp.outbound_qty,rp.log_count,
            COALESCE(t.current_qty,0) AS current_qty,t.period_end_qty,t.period_change,t.history_gaps
     FROM ranked_products rp JOIN product_items p ON p.id=rp.product_id
     LEFT JOIN product_totals t ON t.product_id=rp.product_id
     ORDER BY rp.outbound_qty DESC, rp.product_id`,
    [period.days == null ? null : startDate, period.days == null ? null : endDate, ...dateParams, ...lWh.params, ...ipWh.params, ...lWh.params],
  )

  const byWarehouse = await fetchMany(
    `SELECT w.name AS warehouse_name,
            SUM(ip.quantity) AS total_qty,
            SUM(ip.quantity * (${effectiveCostSql('p')})) AS total_value
     FROM ${inventoryDisplayProjectionSql} ip
     JOIN inventory_warehouses w ON ip.warehouse_id = w.id
     JOIN product_items p ON ip.product_id = p.id
     WHERE w.deleted_at IS NULL AND p.deleted_at IS NULL${ipWh.sql}
     GROUP BY ip.warehouse_id, w.name ORDER BY total_value DESC`,
    ipWh.params,
  )

  return {
    unavailableReason: period.unavailableReason,
    turnover: turnover.map(r => {
      const inboundQty = Number(r.inbound_qty)
      const outboundQty = Number(r.outbound_qty)
      const currentQty = Number(r.current_qty)
      const ending = Number(r.period_end_qty)
      const opening = ending - Number(r.period_change)
      const historyVerified = r.period_end_qty != null && Number(r.history_gaps) === 0 && ending >= 0 && opening >= 0
      const unavailableReason = period.unavailableReason || (Number(r.log_count) < 2 ? 'insufficient_movements'
        : !historyVerified ? 'stock_history_unavailable' : null)
      const avgStock = unavailableReason ? null : (opening + ending) / 2
      const rawRate = avgStock > 0 ? outboundQty / avgStock : 0
      return {
        code: r.code,
        name: r.name,
        unit: r.unit,
        articleNumber: r.article_number || null,
        spec: r.spec || null,
        color: r.color || null,
        inboundQty,
        outboundQty,
        currentQty,
        periodEndQty: unavailableReason ? null : ending,
        avgStock: avgStock == null ? null : Math.round(avgStock * 1000) / 1000,
        turnRate: unavailableReason ? null : Math.round(rawRate * 100) / 100,
        turnDays: rawRate > 0 ? Math.round(period.days / rawRate * 10) / 10 : null,
        unavailableReason,
      }
    }),
    byWarehouse: byWarehouse.map(r => ({ warehouseName: r.warehouse_name, totalQty: +r.total_qty, totalValue: +r.total_value })),
  }
}

async function fetchPdaPerformanceRows(scopeWarehouseIds = null) {
  const today = beijingTodayYmd()
  if (Array.isArray(scopeWarehouseIds) && !scopeWarehouseIds.length) {
    return { today, todaySummary: { scan_count: 0, pick_qty: 0 }, byOperator: [], daily: [] }
  }
  // scan_logs 通过 task_id → warehouse_tasks 关联仓库；带 scope 时按任务仓库过滤
  const join = scopeWarehouseIds && Array.isArray(scopeWarehouseIds)
    ? `INNER JOIN warehouse_tasks wt ON wt.id = sl.task_id AND wt.warehouse_id IN (${scopeWarehouseIds.map(() => '?').join(',')})`
    : ''
  const scopeParams = scopeWarehouseIds && Array.isArray(scopeWarehouseIds) ? scopeWarehouseIds : []
  const todaySummary = await fetchOne(
    `SELECT COUNT(*) AS scan_count, COALESCE(SUM(qty), 0) AS pick_qty
     FROM scan_logs sl
     ${join}
     WHERE sl.scanned_at >= ? AND sl.scanned_at < DATE_ADD(?, INTERVAL 1 DAY)`,
    [...scopeParams, today, today],
  )
  const byOperator = await fetchMany(
    `SELECT
       sl.operator_id,
       sl.operator_name,
       COUNT(*) AS scan_count,
       COALESCE(SUM(sl.qty), 0) AS pick_qty,
       MIN(sl.scanned_at) AS first_scan,
       MAX(sl.scanned_at) AS last_scan
     FROM scan_logs sl
     ${join}
     WHERE sl.scanned_at >= ? AND sl.scanned_at < DATE_ADD(?, INTERVAL 1 DAY)
       AND sl.operator_id IS NOT NULL
     GROUP BY sl.operator_id, sl.operator_name
     ORDER BY scan_count DESC`,
    [...scopeParams, today, today],
  )
  const daily = await fetchMany(
    `SELECT
       DATE(sl.scanned_at) AS date,
       COUNT(*) AS scan_count,
       COALESCE(SUM(sl.qty), 0) AS pick_qty
     FROM scan_logs sl
     ${join}
     WHERE sl.scanned_at >= DATE_SUB(CURDATE(), INTERVAL 6 DAY)
     GROUP BY DATE(sl.scanned_at)
     ORDER BY date ASC`,
    scopeParams,
  )
  return { today, todaySummary, byOperator, daily }
}

async function fetchWavePerformanceRows({ startDate = null, endDate = null, scopeWarehouseIds = null } = {}) {
  const { sql: dateCond, params: dateParams } = buildTimestampDateFilter('pw.created_at', startDate, endDate)
  const wh = scopeFilter(scopeWarehouseIds, 'pw.warehouse_id')

  const summary = await fetchOne(
    `SELECT
       COUNT(*) AS total_waves,
       SUM(pw.status = 4) AS completed_waves,
       AVG(
         TIMESTAMPDIFF(MINUTE, pw.created_at,
           (SELECT MAX(r.completed_at)
            FROM picking_wave_routes r WHERE r.wave_id = pw.id))
       ) AS avg_duration_minutes,
       AVG(skus.sku_count) AS avg_sku_count,
       SUM(skus.total_picked) AS total_picked_qty
     FROM picking_waves pw
     LEFT JOIN (
       SELECT wave_id,
              COUNT(DISTINCT product_id) AS sku_count,
              SUM(picked_qty) AS total_picked
       FROM picking_wave_items
       GROUP BY wave_id
     ) skus ON skus.wave_id = pw.id
     WHERE pw.status != 5
       AND pw.created_at >= DATE_SUB(CURDATE(), INTERVAL 30 DAY)${wh.sql}`,
    wh.params,
  )

  const rows = await fetchMany(
    `SELECT
       pw.id,
       pw.wave_no,
       pw.status,
       pw.task_count,
       pw.operator_name,
       pw.created_at,
       pw.updated_at,
       COALESCE(items.sku_count, 0) AS sku_count,
       COALESCE(items.total_required_qty, 0) AS total_required_qty,
       COALESCE(items.total_picked_qty, 0) AS total_picked_qty,
       COALESCE(route.total_steps, 0) AS total_steps,
       COALESCE(route.completed_steps, 0) AS completed_steps,
       route.last_pick_at,
       TIMESTAMPDIFF(MINUTE, pw.created_at, route.last_pick_at) AS duration_minutes
     FROM picking_waves pw
     LEFT JOIN (
       SELECT wave_id, COUNT(DISTINCT product_id) AS sku_count,
              SUM(total_qty) AS total_required_qty, SUM(picked_qty) AS total_picked_qty
       FROM picking_wave_items GROUP BY wave_id
     ) items ON items.wave_id=pw.id
     LEFT JOIN (
       SELECT wave_id, COUNT(*) AS total_steps, SUM(status='completed') AS completed_steps,
              MAX(completed_at) AS last_pick_at
       FROM picking_wave_routes GROUP BY wave_id
     ) route ON route.wave_id=pw.id
     WHERE pw.status != 5 ${dateCond}${wh.sql}
     ORDER BY pw.created_at DESC
     LIMIT 100`,
    [...dateParams, ...wh.params],
  )

  return { summary, rows }
}

async function fetchWarehouseOpsRows(scopeWarehouseIds = null) {
  const today = beijingTodayYmd()
  // scope：warehouse_tasks / inbound_tasks 自带 warehouse_id；scan_logs 经 task_id 关联。
  const wtWh = scopeFilter(scopeWarehouseIds, 'wt.warehouse_id')
  const itWh = scopeFilter(scopeWarehouseIds, 'it.warehouse_id')
  // 受限用户只看能解析到授权仓任务的日志；无任务归属仅不限仓用户可见。
  const logJoin = alias => {
    assertSqlIdentifier(alias, '仓库作业日志别名')
    return Array.isArray(scopeWarehouseIds)
      ? `INNER JOIN warehouse_tasks wt ON wt.id = ${alias}.task_id${wtWh.sql}`
      : ''
  }
  const slJoin = logJoin('sl')
  const slParams = wtWh.params
  // 当前出库入口写 shipped_at；旧记录缺失时保留 updated_at 兼容口径。
  const todayShipped = await fetchOptional('warehouseOps.todayShipped', fetchOne(
    `SELECT COUNT(*) AS shipped_count
     FROM warehouse_tasks wt
     WHERE wt.deleted_at IS NULL AND wt.status = ?
       AND COALESCE(wt.shipped_at, wt.updated_at) >= ?
       AND COALESCE(wt.shipped_at, wt.updated_at) < DATE_ADD(?, INTERVAL 1 DAY)${wtWh.sql}`,
    [WT_STATUS.SHIPPED, today, today, ...wtWh.params],
  ))
  const todayPicking = await fetchOptional('warehouseOps.todayPicking', fetchOne(
    `SELECT COUNT(*) AS picking_count
     FROM warehouse_tasks wt WHERE wt.deleted_at IS NULL AND wt.status = ?${wtWh.sql}`,
    [WT_STATUS.PICKING, ...wtWh.params],
  ))
  const todayInbound = await fetchOptional('warehouseOps.todayInbound', fetchOne(
    `SELECT COUNT(*) AS inbound_count
     FROM inbound_tasks it
     WHERE it.deleted_at IS NULL AND it.status = ? AND it.updated_at >= ? AND it.updated_at < DATE_ADD(?, INTERVAL 1 DAY)${itWh.sql}`,
    [getStatusRule('inboundTask', 'finish').to, today, today, ...itWh.params],
  ))
  const scanSummary = await fetchOptional('warehouseOps.scanSummary', fetchOne(
    `SELECT COUNT(*) AS scan_count, COALESCE(SUM(qty),0) AS pick_qty
     FROM scan_logs sl
     ${slJoin}
     WHERE sl.scanned_at >= ? AND sl.scanned_at < DATE_ADD(?, INTERVAL 1 DAY)`,
    [...slParams, today, today],
  ))
  const errSummary = await fetchOptional('warehouseOps.errSummary', fetchOne(
    `SELECT COUNT(*) AS error_count
     FROM pda_error_logs el ${logJoin('el')}
     WHERE el.created_at >= ? AND el.created_at < DATE_ADD(?, INTERVAL 1 DAY)`,
    [...slParams, today, today],
  ))
  const undoSummary = await fetchOptional('warehouseOps.undoSummary', fetchOne(
    `SELECT COUNT(*) AS undo_count
     FROM pda_undo_logs ul ${logJoin('ul')}
     WHERE ul.created_at >= ? AND ul.created_at < DATE_ADD(?, INTERVAL 1 DAY)`,
    [...slParams, today, today],
  ))
  const byOperator = await fetchOptional('warehouseOps.byOperator', fetchMany(
    `SELECT
       sl.operator_id AS operatorId,
       sl.operator_name AS operatorName,
       COUNT(*) AS scanCount,
       COALESCE(SUM(sl.qty), 0) AS pickQty,
       MIN(sl.scanned_at) AS firstScan,
       MAX(sl.scanned_at) AS lastScan
     FROM scan_logs sl
     ${slJoin}
     WHERE sl.scanned_at >= ? AND sl.scanned_at < DATE_ADD(?, INTERVAL 1 DAY) AND sl.operator_id IS NOT NULL
     GROUP BY sl.operator_id, sl.operator_name
     ORDER BY scanCount DESC LIMIT 20`,
    [...slParams, today, today],
  ))
  const errByOp = await fetchOptional('warehouseOps.errByOp', fetchMany(
    `SELECT el.operator_id AS operatorId, COUNT(*) AS errCount
     FROM pda_error_logs el ${logJoin('el')}
     WHERE el.created_at >= ? AND el.created_at < DATE_ADD(?, INTERVAL 1 DAY)
     GROUP BY el.operator_id`,
    [...slParams, today, today],
  ))
  const flowRows = await fetchOptional('warehouseOps.flowRows', fetchMany(
    `SELECT status, COUNT(*) AS cnt
     FROM warehouse_tasks wt
     WHERE wt.deleted_at IS NULL AND wt.status IN (?)${wtWh.sql}
     GROUP BY status`,
    [WT_STATUS_ACTIVE, ...wtWh.params],
  ))
  const hourlyRows = await fetchOptional('warehouseOps.hourlyRows', fetchMany(
    `SELECT HOUR(sl.scanned_at) AS hr, COUNT(*) AS cnt
     FROM scan_logs sl
     ${slJoin}
     WHERE sl.scanned_at >= ? AND sl.scanned_at < DATE_ADD(?, INTERVAL 1 DAY)
     GROUP BY HOUR(sl.scanned_at) ORDER BY hr ASC`,
    [...slParams, today, today],
  ))
  const recentErrors = await fetchOptional('warehouseOps.recentErrors', fetchMany(
    `SELECT el.id, el.task_id AS taskId, el.barcode, el.reason, el.operator_name AS operatorName, el.created_at AS createdAt
     FROM pda_error_logs el ${logJoin('el')}
     WHERE el.created_at >= ? AND el.created_at < DATE_ADD(?, INTERVAL 1 DAY)
     ORDER BY el.created_at DESC, el.id DESC LIMIT 10`,
    [...slParams, today, today],
  ))
  return {
    today,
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
  }
}

async function fetchRoleWorkbenchRows({ thresholds, scopeWarehouseIds = null, batchPage = 1, batchSize = 5 }) {
  const take = Math.min(200, Math.max(1, Math.floor(Number(batchSize) || 5)))
  const offset = Math.max(0, Math.floor(Number(batchPage) || 1) - 1) * take
  const tWh = scopeFilter(scopeWarehouseIds, 't.warehouse_id')
  const oWh = saleDocumentScopeFilter(scopeWarehouseIds, 'o.id')
  // print_failure / waiting_putaway 经容器关联收货任务，用任务仓库过滤
  const cWh = scopeFilter(scopeWarehouseIds, 't.warehouse_id')
  const [
    pendingReceiveCount,
    pendingReceiveRows,
    waitingPutawayCount,
    waitingPutawayRows,
    printFailureCount,
    printFailureRows,
    pendingShipCount,
    pendingShipRows,
    belowCostCount,
    belowCostRows,
  ] = await Promise.all([
    fetchOne(
      `SELECT COUNT(*) AS count
       FROM inbound_tasks t
       WHERE t.deleted_at IS NULL AND t.status IN (1, 2)${tWh.sql}`,
      tWh.params,
    ),
    fetchMany(
      `SELECT t.id,
              t.task_no AS title,
              t.supplier_name, t.purchase_order_id, t.purchase_order_no,
              CONCAT('/inbound-tasks/', t.id) AS path,
              CASE WHEN t.status = 1 THEN '待收货' ELSE '收货中' END AS badge,
              CONCAT('创建于 ', DATE_FORMAT(t.created_at, '%m-%d %H:%i')) AS hint,
              t.created_at AS createdAt
       FROM inbound_tasks t
       WHERE t.deleted_at IS NULL AND t.status IN (1, 2)${tWh.sql}
       ORDER BY t.created_at ASC,t.id ASC
       LIMIT ${take} OFFSET ${offset}`,
      tWh.params,
    ),
    // 待上架容器是 status=4（CONTAINER_STATUS.PENDING_PUTAWAY），此前这里写成 `status = 0`，
    // 容器根本没有 0 状态，条件恒不成立——岗位工作台/待办的「待上架」卡片一直是空的（2026-09-16 修复）。
    fetchOne(
      `SELECT COUNT(*) AS count
       FROM inventory_containers c
       INNER JOIN inbound_tasks t ON t.id = c.inbound_task_id AND c.warehouse_id = t.warehouse_id
       WHERE c.deleted_at IS NULL
         AND c.status = ?
         AND c.transfer_order_id IS NULL${cWh.sql}`,
      [CONTAINER_STATUS.PENDING_PUTAWAY, ...cWh.params],
    ),
    fetchMany(
      `SELECT c.id,
              c.barcode AS title,
              CONCAT(COALESCE(t.task_no, '收货任务'), ' · ', COALESCE(c.source_ref_no, '待上架')) AS subtitle,
              CONCAT('/inbound-tasks/', c.inbound_task_id) AS path,
              CASE
                WHEN c.putaway_deadline_at IS NOT NULL AND c.putaway_deadline_at < NOW() THEN '超时'
                ELSE '待上架'
              END AS badge,
              CONCAT('库存条码 · ', DATE_FORMAT(c.created_at, '%m-%d %H:%i')) AS hint,
              c.created_at AS createdAt
       FROM inventory_containers c
       INNER JOIN inbound_tasks t ON t.id = c.inbound_task_id AND c.warehouse_id = t.warehouse_id
       WHERE c.deleted_at IS NULL
         AND c.status = ?
         AND c.transfer_order_id IS NULL${cWh.sql}
       ORDER BY COALESCE(c.putaway_deadline_at, c.created_at) ASC,c.id ASC
       LIMIT ${take} OFFSET ${offset}`,
      [CONTAINER_STATUS.PENDING_PUTAWAY, ...cWh.params],
    ),
    fetchOne(
      `SELECT COUNT(*) AS count
       FROM print_jobs j
       INNER JOIN inventory_containers c ON c.id = j.ref_id AND j.ref_type = 'inventory_container'
       INNER JOIN inbound_tasks t ON t.id = c.inbound_task_id
       WHERE c.inbound_task_id IS NOT NULL
         AND (
           j.status = 3
           OR (j.status IN (0, 1) AND j.updated_at <= DATE_SUB(NOW(), INTERVAL ? MINUTE))
         )${cWh.sql}`,
      [Number(thresholds.printTimeoutMinutes), ...cWh.params],
    ),
    fetchMany(
      `SELECT j.id AS id,
              COALESCE(t.task_no, '收货任务') AS title,
              CONCAT(COALESCE(c.barcode, '库存条码'), ' · ', COALESCE(j.status, 'queued')) AS subtitle,
              CONCAT('/inbound-tasks/', c.inbound_task_id) AS path,
              CASE
                WHEN j.status = 3 THEN '失败'
                WHEN j.status IN (0, 1) THEN '超时待确认'
                ELSE '打印中'
              END AS badge,
              CONCAT('补打入口 · ', DATE_FORMAT(j.updated_at, '%m-%d %H:%i')) AS hint,
              j.updated_at AS createdAt
       FROM print_jobs j
       INNER JOIN inventory_containers c ON c.id = j.ref_id AND j.ref_type = 'inventory_container'
       LEFT JOIN inbound_tasks t ON t.id = c.inbound_task_id
       WHERE c.inbound_task_id IS NOT NULL
         AND (
           j.status = 3
           OR (j.status IN (0, 1) AND j.updated_at <= DATE_SUB(NOW(), INTERVAL ? MINUTE))
         )${cWh.sql}
       ORDER BY j.updated_at DESC,j.id DESC
       LIMIT ${take} OFFSET ${offset}`,
      [Number(thresholds.printTimeoutMinutes), ...cWh.params],
    ),
    fetchOne(
      `SELECT COUNT(*) AS count
       FROM sale_orders o
       WHERE o.deleted_at IS NULL AND o.status IN (2, 3, 6)${oWh.sql}`,
      oWh.params,
    ),
    fetchMany(
      `SELECT o.id,
              o.order_no AS title,
              CONCAT(COALESCE(o.customer_name, '未知客户'), ' · ', COALESCE(o.warehouse_name, '未知仓库')) AS subtitle,
              CONCAT('/sale/', o.id) AS path,
              CASE WHEN o.status = 2 THEN '待出库' WHEN o.status = 6 THEN '待补占/可分批发货' ELSE '出库中' END AS badge,
              CONCAT('创建于 ', DATE_FORMAT(o.created_at, '%m-%d %H:%i')) AS hint,
              o.created_at AS createdAt
       FROM sale_orders o
       WHERE o.deleted_at IS NULL AND o.status IN (2, 3, 6)${oWh.sql}
       ORDER BY o.created_at ASC,o.id ASC
       LIMIT ${take} OFFSET ${offset}`,
      oWh.params,
    ),
    fetchOne(
      `SELECT COUNT(DISTINCT o.id) AS count
       FROM sale_orders o
       INNER JOIN sale_order_items soi ON soi.order_id = o.id
       INNER JOIN product_items p ON p.id = soi.product_id
       WHERE o.deleted_at IS NULL
         AND o.status != 5
         AND o.created_at >= DATE_SUB(NOW(), INTERVAL 90 DAY)
         AND (${effectiveCostSql('p')}) > 0
         AND soi.unit_price < (${effectiveCostSql('p')})${oWh.sql}`,
      oWh.params,
    ),
    fetchMany(
      `SELECT o.id,
              o.order_no AS title,
              CONCAT(COALESCE(o.customer_name, '未知客户'), ' · 低于成本 ', COUNT(*) , ' 行') AS subtitle,
              CONCAT('/sale/', o.id) AS path,
              '低于成本' AS badge,
              CONCAT('潜在损失 ¥', FORMAT(SUM(((${effectiveCostSql('p')}) - soi.unit_price) * soi.quantity), 2)) AS hint,
              o.created_at AS createdAt
       FROM sale_orders o
       INNER JOIN sale_order_items soi ON soi.order_id = o.id
       INNER JOIN product_items p ON p.id = soi.product_id
       WHERE o.deleted_at IS NULL
         AND o.status != 5
         AND o.created_at >= DATE_SUB(NOW(), INTERVAL 90 DAY)
         AND (${effectiveCostSql('p')}) > 0
         AND soi.unit_price < (${effectiveCostSql('p')})${oWh.sql}
       GROUP BY o.id, o.order_no, o.customer_name, o.created_at
       ORDER BY SUM(((${effectiveCostSql('p')}) - soi.unit_price) * soi.quantity) DESC,o.id DESC
       LIMIT ${take} OFFSET ${offset}`,
      oWh.params,
    ),
  ])
  const pending = await filterInboundPurchaseRows(pool, scopeWarehouseIds, pendingReceiveRows)
  return {
    pendingReceiveCount,
    pendingReceiveRows: pending.map(({ supplier_name, purchase_order_no, ...row }, index) => {
      const source = pendingReceiveRows[index]
      const label = purchase_order_no ?? (source.purchase_order_id == null && source.purchase_order_no == null ? '混合采购' : null)
      const supplier = supplier_name ?? '未知供应商'
      return { ...row, subtitle: label ? `${supplier} · ${label}` : supplier }
    }),
    waitingPutawayCount,
    waitingPutawayRows,
    printFailureCount,
    printFailureRows,
    pendingShipCount,
    pendingShipRows,
    belowCostCount,
    belowCostRows,
  }
}

async function fetchReconciliationRows({ type = 1, startDate = null, endDate = null, keyword = '', orderNo = '', partyName = '', status = null, settlementTypes = null, minAmount = '', maxAmount = '', dueStart = '', dueEnd = '', page = 1, pageSize = 20, scopeWarehouseIds = null } = {}, conn = pool, businessDate) {
  if (![page, pageSize].every(v => Number.isSafeInteger(Number(v)) && Number(v) > 0)) throw new AppError('分页参数无效', 400)
  const { page: pageNum, pageSize: pageSizeNum, offset } = normalizePagination({ page, pageSize: Math.min(200, Number(pageSize)) })
  if (!Number.isSafeInteger(offset)) throw new AppError('分页参数无效', 400)
  const typeNum = Number(type) === 2 ? 2 : 1
  const dateFilter = buildDateFilter('pr.created_at', startDate, endDate)
  const conds = ['pr.type = ?']
  const params = [typeNum]
  // 账款没有仓库列，必须沿真实来源单授权；手工账款/缺失来源不对限仓账号放行。
  if (Array.isArray(scopeWarehouseIds)) {
    if (!scopeWarehouseIds.length) conds.push('1=0')
    else {
      conds.push(`((pr.type=1 AND EXISTS (SELECT 1 FROM purchase_orders scope_purchase WHERE scope_purchase.id=pr.order_id AND scope_purchase.warehouse_id IN (?)))
        OR (pr.type=2 AND EXISTS (SELECT 1 FROM sale_orders scope_sale WHERE scope_sale.id=pr.order_id AND scope_sale.warehouse_id IN (?)
          AND NOT EXISTS (SELECT 1 FROM sale_order_items scope_item WHERE scope_item.order_id=scope_sale.id AND COALESCE(scope_item.warehouse_id,scope_sale.warehouse_id) NOT IN (?)))))`)
      params.push(scopeWarehouseIds, scopeWarehouseIds, scopeWarehouseIds)
    }
  }
  // 对账页只看月结账款。读的是账款自带的结算方式快照（迁移 136），不回溯往来方主数据——
  // 改客户类型只影响他之后新产生的账款，历史账款不搬家。
  const scopeList = (() => {
    if (settlementTypes == null || settlementTypes === '') return null
    const raw = Array.isArray(settlementTypes) ? settlementTypes : String(settlementTypes).split(',')
    const list = raw.map(Number).filter(isValidSettlementType)
    return list.length ? list : null
  })()
  if (status) {
    conds.push('pr.status = ?')
    params.push(Number(status))
  }
  if (keyword && String(keyword).trim()) {
    conds.push('(pr.order_no LIKE ? OR pr.party_name LIKE ?)')
    const like = `%${String(keyword).trim()}%`
    params.push(like, like)
  }
  if (orderNo && String(orderNo).trim()) { conds.push('pr.order_no LIKE ?'); params.push(`%${String(orderNo).trim()}%`) }
  if (partyName && String(partyName).trim()) { conds.push('pr.party_name LIKE ?'); params.push(`%${String(partyName).trim()}%`) }
  if (dateFilter.sql) {
    conds.push(dateFilter.sql.replace(/^ AND /, '').trim())
    params.push(...dateFilter.params)
  }
  if (scopeList) {
    conds.push(`${SETTLEMENT_SCOPE_COLUMN} IN (${scopeList.map(() => '?').join(',')})`)
    params.push(...scopeList)
  }
  if (minAmount !== '' && minAmount != null) { conds.push('pr.total_amount >= ?'); params.push(Number(minAmount)) }
  if (maxAmount !== '' && maxAmount != null) { conds.push('pr.total_amount <= ?'); params.push(Number(maxAmount)) }
  // 到期日筛选只对月结有意义：现结的到期日恒等于下单当天，与创建日重复
  if (dueStart) { conds.push('pr.due_date >= ?'); params.push(dueStart) }
  if (dueEnd)   { conds.push('pr.due_date <= ?'); params.push(dueEnd) }
  const where = `WHERE ${conds.join(' AND ')}`
  // An export can cross midnight. Freeze its overdue sort key with the same business day on every page.
  const todaySql = businessDate ? '?' : 'CURDATE()'
  const todayParams = businessDate ? [businessDate] : []

  const summaryRow = await fetchOne(
    `SELECT
       COUNT(*) AS totalRecords,
       COALESCE(SUM(pr.total_amount), 0) AS totalAmount,
       COALESCE(SUM(pr.paid_amount), 0) AS paidAmount,
       COALESCE(SUM(pr.balance), 0) AS balance,
       COALESCE(SUM(CASE WHEN pr.status IN (1,2) AND pr.due_date IS NOT NULL AND pr.due_date < ${todaySql} THEN 1 ELSE 0 END), 0) AS overdueCount,
       COALESCE(SUM(CASE WHEN pr.status IN (1,2) THEN 1 ELSE 0 END), 0) AS pendingCount
     FROM payment_records pr
     ${where}`,
    [...todayParams, ...params], conn,
  )

  const countRow = { total: Number(summaryRow?.totalRecords || 0) }
  const includeInboundJoin = typeNum === 1
  const receiptColsSql = includeInboundJoin
    ? `lt.id AS receipt_task_id,
       lt.task_no AS receipt_task_no,
       CASE WHEN pr.type = 1 AND lt.id IS NOT NULL THEN CONCAT('/inbound-tasks/', lt.id) ELSE NULL END AS receipt_path`
    : `NULL AS receipt_task_id,
       NULL AS receipt_task_no,
       NULL AS receipt_path`
  const inboundJoinSql = includeInboundJoin
    ? `LEFT JOIN (
       SELECT purchase_order_id, MAX(id) AS task_id
       FROM inbound_tasks
       WHERE deleted_at IS NULL AND purchase_order_id IS NOT NULL
       GROUP BY purchase_order_id
     ) task_map ON pr.type = 1 AND task_map.purchase_order_id = pr.order_id
     LEFT JOIN inbound_tasks lt ON lt.id = task_map.task_id`
    : ''

  const rows = await fetchMany(
    `SELECT
       pr.id,
       pr.type,
       pr.order_id,
       pr.order_no,
       pr.party_name,
       pr.total_amount,
       pr.paid_amount,
       pr.balance,
       pr.status,
       -- 对账页也能登记收付款，需要 confirm_status 判断应付是否还卡在财务确认闸门上
       pr.confirm_status,
       pr.due_date,
       pr.remark,
       pr.created_at,
       CASE pr.type WHEN 1 THEN '供应商对账单' ELSE '客户对账单' END AS statement_name,
       -- status_name 不在 SQL 里拼：应付说「付」、应收说「收」，统一由
       -- reports.helpers.js 的 paymentStatusName(status, type) 产出，避免两处文案漂移
       CASE
         WHEN pr.type = 1 AND po.id IS NOT NULL THEN po.id
         WHEN pr.type = 2 AND so.id IS NOT NULL THEN so.id
         ELSE NULL
       END AS source_order_id,
       CASE
         WHEN pr.type = 1 AND po.id IS NOT NULL THEN po.order_no
         WHEN pr.type = 2 AND so.id IS NOT NULL THEN so.order_no
         ELSE pr.order_no
       END AS source_order_no,
       CASE
         WHEN pr.type = 1 AND po.id IS NOT NULL THEN CONCAT('/purchase/', po.id)
         WHEN pr.type = 2 AND so.id IS NOT NULL THEN CONCAT('/sale/', so.id)
         ELSE NULL
       END AS source_path,
       ${receiptColsSql}
     FROM payment_records pr
     LEFT JOIN purchase_orders po
       ON pr.type = 1
      AND po.id = pr.order_id
      AND po.deleted_at IS NULL
     LEFT JOIN sale_orders so
       ON pr.type = 2
      AND so.id = pr.order_id
      AND so.deleted_at IS NULL
     ${inboundJoinSql}
     ${where}
     ORDER BY
       CASE WHEN pr.status IN (1, 2) THEN 0 ELSE 1 END ASC,
       CASE WHEN pr.status IN (1, 2) AND pr.due_date IS NOT NULL AND pr.due_date < ${todaySql} THEN 0 ELSE 1 END ASC,
       CASE WHEN pr.due_date IS NULL THEN 1 ELSE 0 END ASC,
       pr.due_date ASC,
       pr.created_at DESC,
       pr.id DESC
     LIMIT ? OFFSET ?`,
    [...params, ...todayParams, pageSizeNum, offset], conn,
  )

  return { typeNum, pageNum, pageSizeNum, summaryRow, countRow, rows }
}

const lazyKpiProfit = (fnName) => (...args) => require("./reports.kpi-profit.query")[fnName](...args)

/**
 * 采购价格趋势（P2 报表增强）：按商品返回采购单明细行的逐单均价时间序列。
 * 口径：purchase_orders.status=3（已收齐）+ 非删除；按月分组取 AVG(unit_price) 均价。
 * 均价为简单平均（各采购单明细行 unit_price 的均值，不按数量加权）——单行价格就是
 * 该次采购的成交价，适合观察进价波动；若后续要看「加权成本」请改口径并同步前端图例。
 * 无筛选条件时保留最近 12 个月（当前代码路径总是带 startDate/endDate，这里是兜底）。
 */
async function fetchPurchasePriceTrend({ productId, startDate = null, endDate = null, scopeWarehouseIds = null }) {
  const { sql: dateCond, params: dateParams } = buildTimestampDateFilter('o.created_at', startDate, endDate)
  const wh = scopeFilter(scopeWarehouseIds, 'o.warehouse_id')
  const fallback = (!startDate && !endDate) ? 'AND o.created_at >= DATE_SUB(CURDATE(), INTERVAL 12 MONTH)' : ''

  return fetchMany(
    `SELECT DATE_FORMAT(o.created_at, '%Y-%m') AS month,
            ROUND(AVG(i.unit_price), 4) AS avg_price,
            COUNT(*) AS order_count
     FROM purchase_order_items i
     INNER JOIN purchase_orders o ON o.id = i.order_id
     WHERE o.deleted_at IS NULL AND o.status = 3
       AND i.product_id = ? ${dateCond}${fallback}${wh.sql}
     GROUP BY month ORDER BY month ASC`,
    [Number(productId), ...dateParams, ...wh.params],
  )
}

module.exports = {
  fetchOne,
  fetchPurchaseStatsRows,
  fetchSaleStatsRows,
  fetchInventoryStatsRows,
  fetchPdaPerformanceRows,
  fetchWavePerformanceRows,
  fetchWarehouseOpsRows,
  fetchRoleWorkbenchRows,
  fetchReconciliationRows,
  fetchProfitAnalysisRows: lazyKpiProfit("fetchProfitAnalysisRows"),
  normalizeKpiParams: lazyKpiProfit("normalizeKpiParams"),
  fetchKpiReportRows: lazyKpiProfit("fetchKpiReportRows"),
  fetchKpiRows: lazyKpiProfit("fetchKpiRows"),
  fetchKpiTrendRows: lazyKpiProfit("fetchKpiTrendRows"),
  fetchKpiByWarehouseRows: lazyKpiProfit("fetchKpiByWarehouseRows"),
  fetchPurchasePriceTrend,
}
