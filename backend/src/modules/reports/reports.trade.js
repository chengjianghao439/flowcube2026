'use strict'
const { pool } = require('../../config/db')
const { scopeFilter } = require('../../utils/warehouseScope')
const { saleDocumentScopeFilter } = require('../../utils/saleDocumentScope')
const { assertExportLimit, EXPORT_MAX_ROWS, withExportSnapshot } = require('../../utils/exportRows')
const AppError = require('../../utils/AppError')
const { beijingTodayYmd } = require('../../utils/backendTime')

function positiveInt(v) {
  const n = Number(v)
  return Number.isSafeInteger(n) && n > 0 ? n : null
}

function normalizeYmd(v) {
  if (v == null || (typeof v === 'string' && !v.trim())) return null
  const s = typeof v === 'string' ? v.trim() : ''
  const [year, month, day] = s.split('-').map(Number)
  if (!/^[1-9]\d{3}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/.test(s)
    || day > new Date(Date.UTC(year, month, 0)).getUTCDate()) {
    throw new AppError('请使用有效的日期，格式为 YYYY-MM-DD', 400, 'INVALID_TRADE_DATE_RANGE')
  }
  return s
}

function addTradeDates(clauses, params, query) {
  const start = normalizeYmd(query.startDate)
  const end = normalizeYmd(query.endDate)
  if (start && end && start > end) {
    throw new AppError('开始日期不能晚于结束日期', 400, 'INVALID_TRADE_DATE_RANGE')
  }
  if (start) {
    clauses.push('o.created_at >= ?')
    params.push(`${start} 00:00:00`)
  }
  // MySQL 日期上界不能再加一天。
  if (end === '9999-12-31') {
    clauses.push('o.created_at <= ?')
    params.push('9999-12-31 23:59:59.999999')
  } else if (end) {
    clauses.push('o.created_at < DATE_ADD(?, INTERVAL 1 DAY)')
    params.push(end)
  }
}

function roundQty(v) {
  const n = Number(v || 0)
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0
}

function roundMoney(v) {
  const n = Number(v || 0)
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0
}

function formatDateYmd(value) {
  if (!value) return ''
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value) && !value.includes('T')) {
    return value.slice(0, 10)
  }
  const d = value instanceof Date ? value : new Date(value)
  return Number.isNaN(d.getTime()) ? String(value).slice(0, 10) : beijingTodayYmd(d)
}

function buildSaleTradeWhere(query = {}) {
  const clauses = ['o.deleted_at IS NULL']
  const params = []

  const sc = saleDocumentScopeFilter(query.scopeWarehouseIds ?? null, 'o.id')
  if (sc.sql) {
    clauses.push(sc.sql.replace(/^\s*AND\s+/i, ''))
    params.push(...sc.params)
  }

  const status = positiveInt(query.status)
  if (status) {
    clauses.push('o.status = ?')
    params.push(status)
  } else {
    // 默认排除已取消（status=5），避免作废单据污染销量与客户分布
    clauses.push('o.status != 5')
  }

  const productId = positiveInt(query.productId)
  if (productId) {
    clauses.push('soi.product_id = ?')
    params.push(productId)
  }

  const customerId = positiveInt(query.customerId)
  if (customerId) {
    clauses.push('o.customer_id = ?')
    params.push(customerId)
  }

  const warehouseId = positiveInt(query.warehouseId)
  if (warehouseId) {
    clauses.push('COALESCE(soi.warehouse_id, o.warehouse_id) = ?')
    params.push(warehouseId)
  }

  addTradeDates(clauses, params, query)

  const keyword = String(query.keyword || '').trim()
  if (keyword) {
    clauses.push('(o.order_no LIKE ? OR o.customer_name LIKE ? OR soi.product_code LIKE ? OR soi.product_name LIKE ?)')
    const like = `%${keyword}%`
    params.push(like, like, like, like)
  }

  return { whereSql: clauses.join(' AND '), params }
}

function buildPurchaseTradeWhere(query = {}) {
  const clauses = ['o.deleted_at IS NULL']
  const params = []

  const sc = scopeFilter(query.scopeWarehouseIds ?? null, 'o.warehouse_id')
  if (sc.sql) {
    clauses.push(sc.sql.replace(/^\s*AND\s+/i, ''))
    params.push(...sc.params)
  }

  const status = positiveInt(query.status)
  if (status) {
    clauses.push('o.status = ?')
    params.push(status)
  } else {
    // 默认排除已取消（status=4）
    clauses.push('o.status != 4')
  }

  const productId = positiveInt(query.productId)
  if (productId) {
    clauses.push('poi.product_id = ?')
    params.push(productId)
  }

  const supplierId = positiveInt(query.supplierId)
  if (supplierId) {
    clauses.push('o.supplier_id = ?')
    params.push(supplierId)
  }

  const warehouseId = positiveInt(query.warehouseId)
  if (warehouseId) {
    clauses.push('o.warehouse_id = ?')
    params.push(warehouseId)
  }

  addTradeDates(clauses, params, query)

  const keyword = String(query.keyword || '').trim()
  if (keyword) {
    clauses.push('(o.order_no LIKE ? OR o.supplier_name LIKE ? OR poi.product_code LIKE ? OR poi.product_name LIKE ?)')
    const like = `%${keyword}%`
    params.push(like, like, like, like)
  }

  return { whereSql: clauses.join(' AND '), params }
}

function runTradeQuery(read, filter, limit, forExport) {
  if (forExport) return withExportSnapshot(pool, conn => read(conn, filter, EXPORT_MAX_ROWS + 1, true))
  return read(pool, filter, Math.min(Math.max(Number(limit) || 50, 1), 200), false)
}

function assertTradeRows(summaryRow, detailRows) {
  const count = Number(summaryRow?.line_count)
  assertExportLimit(count)
  if (detailRows) assertExportLimit(detailRows.length)
  if (!Number.isSafeInteger(count) || count < 0 || (detailRows && count !== detailRows.length)) {
    throw new AppError('导出期间数据发生变化，请重新导出', 409, 'EXPORT_DATA_CHANGED')
  }
}

async function querySaleTrade(query = {}, { forExport = false } = {}) {
  return runTradeQuery(readSaleTrade, buildSaleTradeWhere(query), query.limit, forExport)
}

async function readSaleTrade(conn, { whereSql, params }, detailLimit, forExport) {
  const [[summaryRow]] = await conn.query(
    `SELECT
       COUNT(DISTINCT o.id) AS order_count,
       COUNT(*) AS line_count,
       COUNT(DISTINCT o.customer_id) AS party_count,
       COUNT(DISTINCT soi.product_id) AS product_count,
       COALESCE(SUM(soi.quantity), 0) AS total_qty,
       COALESCE(SUM(soi.amount), 0) AS total_amount,
       COALESCE(SUM(CASE WHEN o.status = 4 THEN soi.quantity ELSE COALESCE(soi.shipped_qty, 0) END), 0) AS completed_qty,
       COALESCE(SUM(CASE WHEN o.status = 4 THEN soi.amount ELSE 0 END), 0) AS completed_amount
     FROM sale_order_items soi
     JOIN sale_orders o ON soi.order_id = o.id
     WHERE ${whereSql}`,
    params,
  )

  if (forExport) assertTradeRows(summaryRow)
  const [byPartyRows] = await conn.query(
    `SELECT
       o.customer_id AS party_id,
       o.customer_name AS party_name,
       COUNT(DISTINCT o.id) AS order_count,
       COALESCE(SUM(soi.quantity), 0) AS total_qty,
       COALESCE(SUM(CASE WHEN o.status = 4 THEN soi.quantity ELSE COALESCE(soi.shipped_qty, 0) END), 0) AS completed_qty,
       COALESCE(SUM(soi.amount), 0) AS total_amount,
       MAX(COALESCE(o.sale_date, DATE(o.created_at))) AS last_date
     FROM sale_order_items soi
     JOIN sale_orders o ON soi.order_id = o.id
     WHERE ${whereSql}
     GROUP BY o.customer_id, o.customer_name
     ORDER BY total_qty DESC, total_amount DESC
     LIMIT ?`,
    [...params, forExport ? EXPORT_MAX_ROWS : 30],
  )

  const [byProductRows] = await conn.query(
    `SELECT
       soi.product_id,
       soi.product_code,
       soi.product_name,
       COALESCE(soi.spec, '') AS spec,
       COALESCE(soi.unit, '') AS unit,
       COUNT(DISTINCT o.id) AS order_count,
       COALESCE(SUM(soi.quantity), 0) AS total_qty,
       COALESCE(SUM(CASE WHEN o.status = 4 THEN soi.quantity ELSE COALESCE(soi.shipped_qty, 0) END), 0) AS completed_qty,
       COALESCE(SUM(soi.amount), 0) AS total_amount
     FROM sale_order_items soi
     JOIN sale_orders o ON soi.order_id = o.id
     WHERE ${whereSql}
     GROUP BY soi.product_id, soi.product_code, soi.product_name, soi.spec, soi.unit
     ORDER BY total_qty DESC, total_amount DESC
     LIMIT ?`,
    [...params, forExport ? EXPORT_MAX_ROWS : 30],
  )

  const [byDayRows] = await conn.query(
    `SELECT
       DATE_FORMAT(COALESCE(o.sale_date, DATE(o.created_at)), '%Y-%m-%d') AS day,
       COUNT(DISTINCT o.id) AS order_count,
       COALESCE(SUM(soi.quantity), 0) AS total_qty,
       COALESCE(SUM(CASE WHEN o.status = 4 THEN soi.quantity ELSE COALESCE(soi.shipped_qty, 0) END), 0) AS completed_qty,
       COALESCE(SUM(soi.amount), 0) AS total_amount
     FROM sale_order_items soi
     JOIN sale_orders o ON soi.order_id = o.id
     WHERE ${whereSql}
     GROUP BY day
     ORDER BY day DESC
     LIMIT ?`,
    [...params, forExport ? EXPORT_MAX_ROWS : 90],
  )

  const [byMonthRows] = await conn.query(
    `SELECT
       DATE_FORMAT(COALESCE(o.sale_date, DATE(o.created_at)), '%Y-%m') AS month,
       COUNT(DISTINCT o.id) AS order_count,
       COALESCE(SUM(soi.quantity), 0) AS total_qty,
       COALESCE(SUM(CASE WHEN o.status = 4 THEN soi.quantity ELSE COALESCE(soi.shipped_qty, 0) END), 0) AS completed_qty,
       COALESCE(SUM(soi.amount), 0) AS total_amount
     FROM sale_order_items soi
     JOIN sale_orders o ON soi.order_id = o.id
     WHERE ${whereSql}
     GROUP BY month
     ORDER BY month DESC
     LIMIT ?`,
    [...params, forExport ? EXPORT_MAX_ROWS : 36],
  )

  const [detailRows] = await conn.query(
    `SELECT
       o.id AS order_id,
       o.order_no,
       o.customer_name,
       COALESCE(soi.warehouse_name, o.warehouse_name) AS warehouse_name,
       o.status,
       CASE o.status WHEN 1 THEN '草稿' WHEN 2 THEN '已占库' WHEN 3 THEN '执行中' WHEN 4 THEN '已出库' WHEN 5 THEN '已取消' WHEN 6 THEN '部分占库' ELSE CAST(o.status AS CHAR) END AS status_name,
       soi.product_id,
       soi.product_code,
       soi.product_name,
       COALESCE(soi.spec, '') AS spec,
       COALESCE(soi.unit, '') AS unit,
       soi.quantity,
       CASE WHEN o.status = 4 THEN soi.quantity ELSE COALESCE(soi.shipped_qty, 0) END AS completed_qty,
       soi.unit_price,
       soi.amount,
       o.sale_date,
       o.operator_name,
       DATE_FORMAT(o.created_at, '%Y-%m-%d %H:%i') AS created_at,
       COALESCE(NULLIF(soi.remark, ''), o.remark, '') AS remark
     FROM sale_order_items soi
     JOIN sale_orders o ON soi.order_id = o.id
     WHERE ${whereSql}
     ORDER BY o.created_at DESC, soi.id DESC
     LIMIT ?`,
    [...params, detailLimit],
  )

  if (forExport) assertTradeRows(summaryRow, detailRows)

  return {
    direction: 'sale',
    summary: {
      orderCount: Number(summaryRow?.order_count || 0),
      lineCount: Number(summaryRow?.line_count || 0),
      partyCount: Number(summaryRow?.party_count || 0),
      productCount: Number(summaryRow?.product_count || 0),
      totalQty: roundQty(summaryRow?.total_qty),
      completedQty: roundQty(summaryRow?.completed_qty),
      totalAmount: roundMoney(summaryRow?.total_amount),
      completedAmount: roundMoney(summaryRow?.completed_amount),
    },
    byParty: byPartyRows.map(r => ({
      partyId: Number(r.party_id || 0),
      partyName: r.party_name || '',
      orderCount: Number(r.order_count || 0),
      totalQty: roundQty(r.total_qty),
      completedQty: roundQty(r.completed_qty),
      totalAmount: roundMoney(r.total_amount),
      lastDate: formatDateYmd(r.last_date),
    })),
    byProduct: byProductRows.map(r => ({
      productId: Number(r.product_id || 0),
      productCode: r.product_code || '',
      productName: r.product_name || '',
      spec: r.spec || '',
      unit: r.unit || '',
      orderCount: Number(r.order_count || 0),
      totalQty: roundQty(r.total_qty),
      completedQty: roundQty(r.completed_qty),
      totalAmount: roundMoney(r.total_amount),
    })),
    byDay: byDayRows.map(r => ({
      day: r.day || '',
      orderCount: Number(r.order_count || 0),
      totalQty: roundQty(r.total_qty),
      completedQty: roundQty(r.completed_qty),
      totalAmount: roundMoney(r.total_amount),
    })),
    byMonth: byMonthRows.map(r => ({
      month: r.month || '',
      orderCount: Number(r.order_count || 0),
      totalQty: roundQty(r.total_qty),
      completedQty: roundQty(r.completed_qty),
      totalAmount: roundMoney(r.total_amount),
    })),
    details: detailRows.map(r => ({
      orderId: Number(r.order_id),
      orderNo: r.order_no,
      partyName: r.customer_name || '',
      warehouseName: r.warehouse_name || '',
      status: Number(r.status),
      statusName: r.status_name || '',
      productId: Number(r.product_id),
      productCode: r.product_code || '',
      productName: r.product_name || '',
      spec: r.spec || '',
      unit: r.unit || '',
      quantity: roundQty(r.quantity),
      completedQty: roundQty(r.completed_qty),
      unitPrice: Number(r.unit_price || 0),
      amount: roundMoney(r.amount),
      bizDate: formatDateYmd(r.sale_date),
      operatorName: r.operator_name || '',
      createdAt: r.created_at || '',
      remark: r.remark || '',
    })),
  }
}

async function queryPurchaseTrade(query = {}, { forExport = false } = {}) {
  return runTradeQuery(readPurchaseTrade, buildPurchaseTradeWhere(query), query.limit, forExport)
}

async function readPurchaseTrade(conn, { whereSql, params }, detailLimit, forExport) {
  const [[summaryRow]] = await conn.query(
    `SELECT
       COUNT(DISTINCT o.id) AS order_count,
       COUNT(*) AS line_count,
       COUNT(DISTINCT o.supplier_id) AS party_count,
       COUNT(DISTINCT poi.product_id) AS product_count,
       COALESCE(SUM(poi.quantity), 0) AS total_qty,
       COALESCE(SUM(poi.amount), 0) AS total_amount,
       COALESCE(SUM(CASE WHEN o.status = 3 THEN poi.quantity ELSE 0 END), 0) AS completed_qty,
       COALESCE(SUM(CASE WHEN o.status = 3 THEN poi.amount ELSE 0 END), 0) AS completed_amount
     FROM purchase_order_items poi
     JOIN purchase_orders o ON poi.order_id = o.id
     WHERE ${whereSql}`,
    params,
  )

  if (forExport) assertTradeRows(summaryRow)
  const [byPartyRows] = await conn.query(
    `SELECT
       o.supplier_id AS party_id,
       o.supplier_name AS party_name,
       COUNT(DISTINCT o.id) AS order_count,
       COALESCE(SUM(poi.quantity), 0) AS total_qty,
       COALESCE(SUM(CASE WHEN o.status = 3 THEN poi.quantity ELSE 0 END), 0) AS completed_qty,
       COALESCE(SUM(poi.amount), 0) AS total_amount,
       MAX(DATE(o.created_at)) AS last_date
     FROM purchase_order_items poi
     JOIN purchase_orders o ON poi.order_id = o.id
     WHERE ${whereSql}
     GROUP BY o.supplier_id, o.supplier_name
     ORDER BY total_qty DESC, total_amount DESC
     LIMIT ?`,
    [...params, forExport ? EXPORT_MAX_ROWS : 30],
  )

  const [byProductRows] = await conn.query(
    `SELECT
       poi.product_id,
       poi.product_code,
       poi.product_name,
       COALESCE(poi.spec, '') AS spec,
       COALESCE(poi.unit, '') AS unit,
       COUNT(DISTINCT o.id) AS order_count,
       COALESCE(SUM(poi.quantity), 0) AS total_qty,
       COALESCE(SUM(CASE WHEN o.status = 3 THEN poi.quantity ELSE 0 END), 0) AS completed_qty,
       COALESCE(SUM(poi.amount), 0) AS total_amount
     FROM purchase_order_items poi
     JOIN purchase_orders o ON poi.order_id = o.id
     WHERE ${whereSql}
     GROUP BY poi.product_id, poi.product_code, poi.product_name, poi.spec, poi.unit
     ORDER BY total_qty DESC, total_amount DESC
     LIMIT ?`,
    [...params, forExport ? EXPORT_MAX_ROWS : 30],
  )

  const [byDayRows] = await conn.query(
    `SELECT
       DATE_FORMAT(o.created_at, '%Y-%m-%d') AS day,
       COUNT(DISTINCT o.id) AS order_count,
       COALESCE(SUM(poi.quantity), 0) AS total_qty,
       COALESCE(SUM(CASE WHEN o.status = 3 THEN poi.quantity ELSE 0 END), 0) AS completed_qty,
       COALESCE(SUM(poi.amount), 0) AS total_amount
     FROM purchase_order_items poi
     JOIN purchase_orders o ON poi.order_id = o.id
     WHERE ${whereSql}
     GROUP BY day
     ORDER BY day DESC
     LIMIT ?`,
    [...params, forExport ? EXPORT_MAX_ROWS : 90],
  )

  const [byMonthRows] = await conn.query(
    `SELECT
       DATE_FORMAT(o.created_at, '%Y-%m') AS month,
       COUNT(DISTINCT o.id) AS order_count,
       COALESCE(SUM(poi.quantity), 0) AS total_qty,
       COALESCE(SUM(CASE WHEN o.status = 3 THEN poi.quantity ELSE 0 END), 0) AS completed_qty,
       COALESCE(SUM(poi.amount), 0) AS total_amount
     FROM purchase_order_items poi
     JOIN purchase_orders o ON poi.order_id = o.id
     WHERE ${whereSql}
     GROUP BY month
     ORDER BY month DESC
     LIMIT ?`,
    [...params, forExport ? EXPORT_MAX_ROWS : 36],
  )

  const [detailRows] = await conn.query(
    `SELECT
       o.id AS order_id,
       o.order_no,
       o.supplier_name,
       o.warehouse_name,
       o.status,
       CASE o.status WHEN 1 THEN '草稿' WHEN 2 THEN '已确认' WHEN 3 THEN '已收货' WHEN 4 THEN '已取消' WHEN 5 THEN '待审批' ELSE CAST(o.status AS CHAR) END AS status_name,
       poi.product_id,
       poi.product_code,
       poi.product_name,
       COALESCE(poi.spec, '') AS spec,
       COALESCE(poi.unit, '') AS unit,
       poi.quantity,
       CASE WHEN o.status = 3 THEN poi.quantity ELSE 0 END AS completed_qty,
       poi.unit_price,
       poi.amount,
       o.expected_date,
       o.operator_name,
       DATE_FORMAT(o.created_at, '%Y-%m-%d %H:%i') AS created_at,
       COALESCE(NULLIF(poi.remark, ''), o.remark, '') AS remark
     FROM purchase_order_items poi
     JOIN purchase_orders o ON poi.order_id = o.id
     WHERE ${whereSql}
     ORDER BY o.created_at DESC, poi.id DESC
     LIMIT ?`,
    [...params, detailLimit],
  )

  if (forExport) assertTradeRows(summaryRow, detailRows)

  return {
    direction: 'purchase',
    summary: {
      orderCount: Number(summaryRow?.order_count || 0),
      lineCount: Number(summaryRow?.line_count || 0),
      partyCount: Number(summaryRow?.party_count || 0),
      productCount: Number(summaryRow?.product_count || 0),
      totalQty: roundQty(summaryRow?.total_qty),
      completedQty: roundQty(summaryRow?.completed_qty),
      totalAmount: roundMoney(summaryRow?.total_amount),
      completedAmount: roundMoney(summaryRow?.completed_amount),
    },
    byParty: byPartyRows.map(r => ({
      partyId: Number(r.party_id || 0),
      partyName: r.party_name || '',
      orderCount: Number(r.order_count || 0),
      totalQty: roundQty(r.total_qty),
      completedQty: roundQty(r.completed_qty),
      totalAmount: roundMoney(r.total_amount),
      lastDate: formatDateYmd(r.last_date),
    })),
    byProduct: byProductRows.map(r => ({
      productId: Number(r.product_id || 0),
      productCode: r.product_code || '',
      productName: r.product_name || '',
      spec: r.spec || '',
      unit: r.unit || '',
      orderCount: Number(r.order_count || 0),
      totalQty: roundQty(r.total_qty),
      completedQty: roundQty(r.completed_qty),
      totalAmount: roundMoney(r.total_amount),
    })),
    byDay: byDayRows.map(r => ({
      day: r.day || '',
      orderCount: Number(r.order_count || 0),
      totalQty: roundQty(r.total_qty),
      completedQty: roundQty(r.completed_qty),
      totalAmount: roundMoney(r.total_amount),
    })),
    byMonth: byMonthRows.map(r => ({
      month: r.month || '',
      orderCount: Number(r.order_count || 0),
      totalQty: roundQty(r.total_qty),
      completedQty: roundQty(r.completed_qty),
      totalAmount: roundMoney(r.total_amount),
    })),
    details: detailRows.map(r => ({
      orderId: Number(r.order_id),
      orderNo: r.order_no,
      partyName: r.supplier_name || '',
      warehouseName: r.warehouse_name || '',
      status: Number(r.status),
      statusName: r.status_name || '',
      productId: Number(r.product_id),
      productCode: r.product_code || '',
      productName: r.product_name || '',
      spec: r.spec || '',
      unit: r.unit || '',
      quantity: roundQty(r.quantity),
      completedQty: roundQty(r.completed_qty),
      unitPrice: Number(r.unit_price || 0),
      amount: roundMoney(r.amount),
      bizDate: formatDateYmd(r.expected_date),
      operatorName: r.operator_name || '',
      createdAt: r.created_at || '',
      remark: r.remark || '',
    })),
  }
}

module.exports = {
  querySaleTrade,
  queryPurchaseTrade,
}
