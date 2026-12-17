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

  const [
    [[stockSummary]],
    [[{ purchaseOrders }]],
    [saleRows],
  ] = await Promise.all([
    pool.query(
      `SELECT
         COUNT(DISTINCT CASE WHEN ip.quantity > 0 THEN ip.product_id END) AS totalSkus,
         COALESCE(SUM(ip.quantity), 0) AS totalQty,
         COALESCE(SUM(CASE WHEN p.id IS NOT NULL THEN ip.quantity * (${effectiveCostSql('p')}) ELSE 0 END), 0) AS totalValue
       FROM ${inventoryDisplayProjectionSql} ip
       LEFT JOIN product_items p ON ip.product_id = p.id AND p.deleted_at IS NULL
       WHERE 1=1${wh.sql}`,
      wh.params,
    ),
    pool.query(
      `SELECT COUNT(*) AS purchaseOrders FROM purchase_orders WHERE deleted_at IS NULL AND status IN (1,2)${poScope.sql}`,
      poScope.params,
    ),
    pool.query(
      `SELECT status, COUNT(*) AS count FROM sale_orders WHERE deleted_at IS NULL${soScope.sql}${itemScope} GROUP BY status`,
      [...soScope.params, ...(itemScope ? [scopeWarehouseIds] : [])],
    ),
  ])
  const { totalSkus, totalQty, totalValue } = stockSummary || { totalSkus: 0, totalQty: 0, totalValue: 0 }
  const saleStatusCounts = Object.fromEntries(saleRows.map(r => [String(r.status), Number(r.count)]))
  return {
    totalSkus: Number(totalSkus),
    totalQty: Number(totalQty),
    totalValue: Number(totalValue),
    pendingPurchaseOrders: Number(purchaseOrders),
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
  const [rows] = await pool.query(`${base} ORDER BY quantity ASC,id,warehouse_id LIMIT ? OFFSET ?`, [...params,pageSize,offset])
  const list = rows.map(r=>({id:r.id,code:r.code,name:r.name,unit:r.unit,spec:r.spec,color:r.color,warehouseId:r.warehouse_id,warehouseName:r.warehouse_name,quantity:Number(r.quantity)}))
  if (!pagination) return list
  const [[{total}]] = await pool.query(`SELECT COUNT(*) AS total FROM (${base}) risk`,params)
  return {list,pagination:{page,pageSize,total:Number(total)}}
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
 * 口径与 creditExposure 一致：已用 = 未清应收(A) + 在途敞口(B)；占用率 = used/credit_limit。
 * 超限客户 = 占用率 > 1；高风险 = 占用率 >= 0.9。
 */
async function getCreditWarning(pagination = null) {
  // 与 creditExposure.js 严格同口径：已用 = 未清应收(含手工应收) + 未发在途净额 − 客户未核销预收余额
  const [rows] = await pool.query(
    `SELECT c.id, c.name, c.credit_limit,
            GREATEST(0, COALESCE(a.used_receivable, 0) + COALESCE(b.open_exposure, 0) - COALESCE(adv.advance_credit, 0)) AS used
     FROM sale_customers c
     LEFT JOIN (
        SELECT COALESCE(so.customer_id, pr.party_id) AS customer_id, SUM(pr.balance) AS used_receivable
        FROM payment_records pr LEFT JOIN sale_orders so ON so.id=pr.order_id
        WHERE pr.type=2 AND pr.status IN (1,2) AND COALESCE(so.customer_id, pr.party_id) IS NOT NULL
        GROUP BY COALESCE(so.customer_id, pr.party_id)
     ) a ON a.customer_id = c.id
     LEFT JOIN (
        SELECT so.customer_id, SUM(
          CASE WHEN so.total_amount > 0 THEN GREATEST(0,
            (so.total_amount - COALESCE(so.discount_amount,0))
            * COALESCE((SELECT SUM(GREATEST(0, soi.quantity - soi.shipped_qty) * soi.unit_price)
                          FROM sale_order_items soi WHERE soi.order_id = so.id), 0)
            / so.total_amount) ELSE 0 END
        ) AS open_exposure
        FROM sale_orders so
        WHERE so.status IN (2,3,6) AND so.deleted_at IS NULL
        GROUP BY so.customer_id
     ) b ON b.customer_id = c.id
     LEFT JOIN (
        SELECT party_id AS customer_id, SUM(balance) AS advance_credit
        FROM payment_receipts
        WHERE type=2 AND deleted_at IS NULL AND balance > 0 AND party_id IS NOT NULL
        GROUP BY party_id
     ) adv ON adv.customer_id = c.id
     WHERE c.deleted_at IS NULL AND c.credit_limit IS NOT NULL AND c.credit_limit > 0
     HAVING used > 0`,
  )
  const list = rows.map(r => {
    const limit = Number(r.credit_limit)
    const used = Math.round(Number(r.used) * 10000) / 10000
    return {
      customerId: Number(r.id),
      customerName: r.name,
      creditLimit: limit,
      used,
      usageRate: Math.round((used / limit) * 10000) / 10000,
      over: used > limit,
    }
  }).sort((a, b) => b.usageRate - a.usageRate || a.customerId - b.customerId)

  if (pagination) {
    const { page, pageSize, offset } = normalizePagination(pagination)
    const filtered = list.filter(x=>x.over)
    return {list:filtered.slice(offset,offset+pageSize).map(x=>({...x,usageRatePct:Math.round(x.usageRate*100)})), pagination:{page,pageSize,total:filtered.length}}
  }
  const overCount = list.filter(x => x.over).length
  const highRiskCount = list.filter(x => !x.over && x.usageRate >= 0.9).length
  const top = list.slice(0, 5).map(x => ({ ...x, usageRatePct: Math.round(x.usageRate * 100) }))
  return {
    totalCustomers: list.length,
    overCount,
    highRiskCount,
    top,
  }
}

module.exports = { getSummary, getLowStock, getRecentTrend, getTopStockByValue, getIncomingPurchases, getLayout, saveLayout, getCreditWarning }
