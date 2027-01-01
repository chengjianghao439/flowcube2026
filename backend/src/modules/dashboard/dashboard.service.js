const { creditRisk } = require('../../utils/creditAmounts')
const { getCreditWarningRows } = require('../../utils/creditExposure')
const { normalizePagination } = require('../../utils/pagination')
const { pool } = require('../../config/db')
const { getInventoryDisplayProjectionSql } = require('../inventory/inventoryProjection')
const { scopeFilter } = require('../../utils/warehouseScope')
const { saleDocumentScopeFilter } = require('../../utils/saleDocumentScope')
const { effectiveCostSql } = require('../../utils/costBasis')
const { beijingTodayYmd, beijingYmdAddDays } = require('../../utils/backendTime')

async function getSummary(scopeWarehouseIds = null) {
  const inventoryDisplayProjectionSql = getInventoryDisplayProjectionSql()
  const wh = scopeFilter(scopeWarehouseIds, 'ip.warehouse_id')
  const poScope = scopeFilter(scopeWarehouseIds, 'warehouse_id')
  const soScope = scopeFilter(scopeWarehouseIds, 'warehouse_id')
  const itemScope = Array.isArray(scopeWarehouseIds) && scopeWarehouseIds.length
    ? ' AND NOT EXISTS (SELECT 1 FROM sale_order_items si WHERE si.order_id=sale_orders.id AND si.warehouse_id NOT IN (?))' : ''

  // 三块数据共享一个 InnoDB 语句快照。先按基本单位汇总，避免明细互相相乘；
  // 同一商品在所有仓使用同一基本单位，各组去重后的 SKU 数可以相加。
  const [[row]] = await pool.query(
    `WITH stock AS (
       SELECT MIN(p.unit) unit,COUNT(DISTINCT IF(ip.quantity>0,ip.product_id,NULL)) skus,
              SUM(ip.quantity) qty,MIN(ip.quantity) min_qty,
              SUM(CASE WHEN p.id IS NOT NULL THEN ip.quantity * (${effectiveCostSql('p')}) ELSE 0 END) valuation
       FROM ${inventoryDisplayProjectionSql} ip
       LEFT JOIN product_items p ON ip.product_id=p.id AND p.deleted_at IS NULL
       WHERE ip.quantity<>0${wh.sql} GROUP BY CAST(p.unit AS BINARY)
     ), sales AS (
       SELECT status,COUNT(*) n FROM sale_orders WHERE deleted_at IS NULL${soScope.sql}${itemScope} GROUP BY status
     )
     SELECT COALESCE(SUM(skus),0) totalSkus,COALESCE(SUM(qty),0) totalQty,COALESCE(SUM(valuation),0) totalValue,
       JSON_ARRAYAGG(JSON_OBJECT('unit',unit,'qty',IF(min_qty<0,NULL,CAST(qty AS CHAR)))) unitTotals,
       (SELECT JSON_OBJECTAGG(status,n) FROM sales) saleCounts,
       (SELECT COUNT(*) FROM purchase_orders WHERE deleted_at IS NULL AND status IN (1,2)${poScope.sql}) purchaseOrders
     FROM stock`,
    [...wh.params, ...soScope.params, ...(itemScope ? [scopeWarehouseIds] : []), ...poScope.params],
  )
  const saleStatusCounts = row.saleCounts ?? {}
  const unitTotals = (row.unitTotals ?? []).map(({ unit, qty }) => ({ unit, qty: qty == null ? null : Number(qty) }))
    .sort((a, b) => String(a.unit).localeCompare(String(b.unit), 'zh-CN'))
  return {
    totalSkus: Number(row.totalSkus),
    totalQty: Number(row.totalQty),
    unitTotals,
    totalValue: Number(row.totalValue),
    pendingPurchaseOrders: Number(row.purchaseOrders),
    pendingSaleOrders: [1,2,6].reduce((total, status) => total + (saleStatusCounts[status] || 0), 0),
    saleStatusCounts
  }
}

async function getLowStock(threshold = 10, scopeWarehouseIds = null, pagination = null) {
  const sc = scopeFilter(scopeWarehouseIds, 'ip.warehouse_id')
  const base = `SELECT p.id, p.code, p.name, p.unit, p.spec, p.color, ip.warehouse_id, w.name AS warehouse_name, SUM(ip.quantity) AS quantity
    FROM ${getInventoryDisplayProjectionSql()} ip
    JOIN product_items p ON ip.product_id=p.id JOIN inventory_warehouses w ON ip.warehouse_id=w.id
    WHERE p.deleted_at IS NULL AND w.deleted_at IS NULL${sc.sql}
    GROUP BY p.id,p.code,p.name,p.unit,p.spec,p.color,ip.warehouse_id,w.name HAVING SUM(ip.quantity)<=?`
  const params = [...sc.params, threshold]
  const { page, pageSize, offset } = normalizePagination(pagination || {pageSize:20})
  const order = 'ORDER BY quantity ASC,id,warehouse_id'
  // 对同一范围只汇总一次。结果越界时由计数行带回总数，不混用后续时点的库存。
  const sql = pagination
    ? `WITH risk AS (${base})
       SELECT items.*,counts.total FROM (SELECT COUNT(*) total FROM risk) counts
       LEFT JOIN (SELECT * FROM risk ${order} LIMIT ? OFFSET ?) items ON 1=1
       ${order}`
    : `${base} ${order} LIMIT ? OFFSET ?`
  const [rows] = await pool.query(sql, [...params, pageSize, offset])
  const list = rows.filter(r => r.id != null).map(r => ({
    id: r.id, code: r.code, name: r.name, unit: r.unit, spec: r.spec, color: r.color,
    warehouseId: r.warehouse_id, warehouseName: r.warehouse_name, quantity: Number(r.quantity),
  }))
  if (!pagination) return list
  return { list, pagination: { page, pageSize, total: Number(rows[0].total) } }
}

async function getRecentTrend(days = 7, scopeWarehouseIds = null) {
  const sc = scopeFilter(scopeWarehouseIds, 'warehouse_id')
  const [rows] = await pool.query(
    `SELECT DATE(created_at) AS date,
            SUM(CASE WHEN type=1 THEN quantity ELSE 0 END) AS inbound,
            SUM(CASE WHEN type=2 THEN quantity ELSE 0 END) AS outbound
     FROM inventory_logs
     WHERE created_at >= DATE_SUB(CURDATE(), INTERVAL ? DAY)${sc.sql}
     GROUP BY DATE(created_at)
     ORDER BY date ASC`,
    [days, ...sc.params]
  )
  return rows.map(r=>({ date:r.date, inbound:Number(r.inbound), outbound:Number(r.outbound) }))
}

async function getTopStockByValue(limit = 10, scopeWarehouseIds = null) {
  const inventoryDisplayProjectionSql = getInventoryDisplayProjectionSql()
  const sc = scopeFilter(scopeWarehouseIds, 'ip.warehouse_id')
  const [rows] = await pool.query(
    `SELECT ip.product_id AS product_id, p.code, p.name, p.unit,
            SUM(ip.quantity) AS qty,
            SUM(ip.quantity) * (${effectiveCostSql('p')}) AS value
     FROM ${inventoryDisplayProjectionSql} ip
     JOIN product_items p ON ip.product_id=p.id
     WHERE p.deleted_at IS NULL${sc.sql}
     GROUP BY ip.product_id, p.code, p.name, p.unit, p.avg_cost, p.cost_price
     ORDER BY value DESC LIMIT ?`,
    [...sc.params, limit]
  )
  return rows.map(r=>({ code:r.code, name:r.name, unit:r.unit, qty:Number(r.qty), value:Number(r.value) }))
}

/**
 * 到货看板：按采购单 expected_date 聚合"今日待到货"、"本周待到货"、"已逾期未到货"。
 * 只统计仍有未收清明细的采购单（status IN 1,2 且非已取消/已完成），
 * 用 total_ordered_qty - total_received_qty 判断是否还有余量（同 purchase.service 口径）。
 */
async function getIncomingPurchases(scopeWarehouseIds = null, { canSale = false } = {}) {
  const sc = scopeFilter(scopeWarehouseIds, 'po.warehouse_id')
  const [rows] = await pool.query(
    `SELECT po.id, po.order_no, po.supplier_name, DATE_FORMAT(po.expected_date, '%Y-%m-%d') AS expected_date,
            po.total_amount,
            COALESCE(recv.received, 0) AS received_qty,
            ordered.ordered AS ordered_qty
     FROM purchase_orders po
     JOIN (
       SELECT order_id, SUM(quantity) AS ordered
       FROM purchase_order_items GROUP BY order_id
     ) ordered ON ordered.order_id = po.id
     LEFT JOIN (
       SELECT iti.purchase_order_id AS order_id, SUM(iti.received_qty) AS received
       FROM inbound_task_items iti
       JOIN inbound_tasks it ON it.id = iti.task_id
       WHERE it.deleted_at IS NULL AND it.status <> 5
       GROUP BY iti.purchase_order_id
     ) recv ON recv.order_id = po.id
     WHERE po.deleted_at IS NULL AND po.status IN (1,2)
       AND po.expected_date IS NOT NULL
       AND COALESCE(recv.received, 0) < ordered.ordered${sc.sql}
     ORDER BY po.expected_date ASC`,
    sc.params,
  )
  const poIds = rows.map(r => Number(r.id)).filter(Boolean)
  const waitingMap = new Map()
  if (canSale && poIds.length) {
    const soScope = saleDocumentScopeFilter(scopeWarehouseIds, 'so.id')
    const [wRows] = await pool.query(
      `SELECT b.purchase_order_id AS order_id, COUNT(DISTINCT b.sale_order_id) AS waiting_sale_count, COALESCE(SUM(b.qty), 0) AS waiting_sale_qty
         FROM sale_order_expected_bindings b
         JOIN sale_orders so ON so.id = b.sale_order_id AND so.deleted_at IS NULL AND so.status NOT IN (4, 5)
        WHERE b.purchase_order_id IN (?) AND b.released_at IS NULL AND b.qty > 0${soScope.sql}
        GROUP BY b.purchase_order_id`,
      [poIds, ...soScope.params],
    )
    for (const w of wRows) waitingMap.set(Number(w.order_id), { count: Number(w.waiting_sale_count || 0), qty: Number(w.waiting_sale_qty || 0) })
  }
  const today = beijingTodayYmd()
  const weekLater = beijingYmdAddDays(7)
  const mapRow = r => {
    const w = waitingMap.get(Number(r.id))
    return {
      id: Number(r.id), orderNo: r.order_no, supplierName: r.supplier_name,
      expectedDate: r.expected_date, totalAmount: Number(r.total_amount),
      waitingSaleCount: w?.count ?? 0, waitingSaleQty: w?.qty ?? 0,
    }
  }
  return {
    dueToday: rows.filter(r => r.expected_date === today).map(mapRow),
    dueThisWeek: rows.filter(r => r.expected_date > today && r.expected_date <= weekLater).map(mapRow),
    overdue: rows.filter(r => r.expected_date < today).map(mapRow),
  }
}

/**
 * 读取用户仪表盘个性化布局。缺行（从未个性化）返回 null，由前端回落到默认布局。
 * MySQL JSON 列经 mysql2 返回时已是解析好的 JS 对象，无需再 JSON.parse。
 */
async function getLayout(userId) {
  const [[row]] = await pool.query('SELECT layout FROM dashboard_layouts WHERE user_id=?', [userId])
  return row ? row.layout : null
}

/**
 * 保存（upsert）用户仪表盘布局。layout 已由路由层 zod 校验过结构。
 * JSON 列写入必须 JSON.stringify，否则 mysql2 会把对象当成参数列表报错。
 */
async function saveLayout(userId, layout) {
  await pool.query(
    `INSERT INTO dashboard_layouts (user_id, layout) VALUES (?, ?)
     ON DUPLICATE KEY UPDATE layout=VALUES(layout), updated_at=CURRENT_TIMESTAMP`,
    [userId, JSON.stringify(layout)]
  )
  return layout
}

/**
 * 授信预警（文档05 Phase2）：统计超限客户与占用率，供 dashboard 看板磁贴。
 * 口径与 creditExposure 一致：已用 = 未清应收(A) + 在途敞口(B) − 未核销预收(C)；占用率 = used/credit_limit。
 * 零额度且有用信排在最前，其余按四位占用率、客户编号稳定排序。
 */
async function getCreditWarning(pagination = null) {
  const rows = await getCreditWarningRows(pool)
  let overCount = 0, highRiskCount = 0
  const list = []
  for (const row of rows) {
    const { high, ...risk } = creditRisk(row.used, row.credit_limit)
    if (risk.over) overCount++
    if (high) highRiskCount++
    if (!pagination || risk.over) list.push({
      customerId: Number(row.id),
      customerName: row.name,
      creditLimit: Number(row.credit_limit),
      used: row.used,
      ...risk,
    })
  }
  list.sort((a, b) => {
    if (a.usageRate == null || b.usageRate == null) {
      if (a.usageRate != null) return 1
      if (b.usageRate != null) return -1
      return b.used - a.used || a.customerId - b.customerId
    }
    return b.usageRate - a.usageRate || a.customerId - b.customerId
  })
  if (pagination) {
    const { page, pageSize, offset } = normalizePagination(pagination)
    return { list: list.slice(offset, offset + pageSize), pagination: { page, pageSize, total: overCount } }
  }
  return { totalCustomers: rows.length, overCount, highRiskCount, top: list.slice(0, 5) }
}

module.exports = { getSummary, getLowStock, getRecentTrend, getTopStockByValue, getIncomingPurchases, getLayout, saveLayout, getCreditWarning }
