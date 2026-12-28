'use strict'

/**
 * 客户与供应商（采购商）实时交易事实画像聚合服务。
 * 严格遵循仓库范围与业务权限：
 * - 客户画像按 saleDocumentScopeFilter(scopeWarehouseIds, 'o.id') 过滤且排除已取消销售单（status=5）；
 * - 供应商画像按 scopeFilter(scopeWarehouseIds, 'o.warehouse_id') 过滤且排除已取消采购单（status=4）；
 * - 同步附带全公司共享的 ai_entity_notes 有效习惯备注。
 */

const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { scopeFilter } = require('../../utils/warehouseScope')
const { saleDocumentScopeFilter } = require('../../utils/saleDocumentScope')
const { beijingTodayYmd } = require('../../utils/backendTime')
const { safeJsonParse } = require('../../utils/safeJsonParse')

function positiveInt(v) {
  const n = Number(v)
  return Number.isSafeInteger(n) && n > 0 ? n : null
}

function roundQty(v) {
  const n = Number(v || 0)
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0
}

function roundMoney(v) {
  const n = Number(v || 0)
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0
}

function formatYmd(val) {
  if (!val) return ''
  if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2}/.test(val) && !val.includes('T')) return val.slice(0, 10)
  const d = val instanceof Date ? val : new Date(val)
  return Number.isNaN(d.getTime()) ? String(val).slice(0, 10) : beijingTodayYmd(d)
}

function daysBetweenYmd(fromYmd, toYmd) {
  if (!fromYmd || !toYmd) return null
  const a = Date.parse(`${fromYmd}T00:00:00Z`)
  const b = Date.parse(`${toYmd}T00:00:00Z`)
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null
  return Math.max(0, Math.round((b - a) / 86400000))
}

async function loadActiveEntityNotes(entityType, entityId) {
  try {
    const [rows] = await pool.query(
      `SELECT id, entity_type, entity_id, entity_name, category, content,
              structured_value_json, source, created_by_name, updated_at
         FROM ai_entity_notes
        WHERE entity_type = ? AND entity_id = ? AND is_active = 1 AND deleted_at IS NULL
        ORDER BY updated_at DESC, id DESC
        LIMIT 30`,
      [entityType, entityId],
    )
    return rows.map(r => ({
      id: Number(r.id),
      entityType: r.entity_type,
      entityId: Number(r.entity_id),
      entityName: r.entity_name || '',
      category: r.category,
      content: r.content,
      structuredValue: typeof r.structured_value_json === 'object'
        ? r.structured_value_json
        : safeJsonParse(r.structured_value_json, 'ai_entity_notes'),
      source: r.source,
      createdByName: r.created_by_name || '',
      updatedAt: r.updated_at,
    }))
  } catch (err) {
    // 兼容未跑迁移 308 的测试库
    if (err?.code === 'ER_NO_SUCH_TABLE') return []
    throw err
  }
}

function buildSaleScopeWhere(customerId, scopeWarehouseIds) {
  const clauses = ['o.deleted_at IS NULL', 'o.status != 5', 'o.customer_id = ?']
  const params = [customerId]
  const sc = saleDocumentScopeFilter(scopeWarehouseIds ?? null, 'o.id')
  if (sc.sql) {
    clauses.push(sc.sql.replace(/^\s*AND\s+/i, ''))
    params.push(...sc.params)
  }
  return { whereSql: clauses.join(' AND '), params }
}

function buildPurchaseScopeWhere(supplierId, scopeWarehouseIds) {
  const clauses = ['o.deleted_at IS NULL', 'o.status != 4', 'o.supplier_id = ?']
  const params = [supplierId]
  const sc = scopeFilter(scopeWarehouseIds ?? null, 'o.warehouse_id')
  if (sc.sql) {
    clauses.push(sc.sql.replace(/^\s*AND\s+/i, ''))
    params.push(...sc.params)
  }
  return { whereSql: clauses.join(' AND '), params }
}

async function getCustomerProfile(customerIdRaw, { scopeWarehouseIds = null, permissions = [], isSuper = false, skipLastOrder = false, skipReturnSummary = false } = {}) {
  const customerId = positiveInt(customerIdRaw)
  if (!customerId) throw new AppError('客户编号无效', 400, 'INVALID_CUSTOMER_ID')

  const [[customer]] = await pool.query(
    `SELECT id, code, name, contact, settlement_type, payment_terms_days, credit_limit, price_level, remark
       FROM sale_customers
      WHERE id = ? AND deleted_at IS NULL
      LIMIT 1`,
    [customerId],
  )
  if (!customer) throw new AppError('未找到该客户', 404, 'CUSTOMER_NOT_FOUND')

  const { whereSql, params } = buildSaleScopeWhere(customerId, scopeWarehouseIds)
  const today = beijingTodayYmd()
  const permSet = new Set(Array.isArray(permissions) ? permissions : [])
  const shouldLoadReturn = !skipReturnSummary && (isSuper || permSet.has('return.order.view'))

  const [
    [[summaryRow]],
    [topProductRows],
    [warehouseRows],
    [carrierRows],
    [pairRows],
    lastOrderQueryRes,
    returnQueryRes,
  ] = await Promise.all([
    pool.query(
      `SELECT
         COUNT(DISTINCT o.id) AS order_count,
         COUNT(DISTINCT CASE WHEN o.created_at >= DATE_SUB(NOW(), INTERVAL 90 DAY) THEN o.id END) AS order_count_90d,
         COALESCE(SUM(o.total_amount), 0) AS total_amount,
         COALESCE(AVG(o.total_amount), 0) AS avg_order_amount,
         MIN(o.created_at) AS first_order_at,
         MAX(o.created_at) AS last_order_at
       FROM sale_orders o
       WHERE ${whereSql}`,
      params,
    ),
    pool.query(
      `SELECT
         soi.product_id,
         MAX(soi.product_code) AS product_code,
         MAX(soi.product_name) AS product_name,
         MAX(soi.spec) AS spec,
         MAX(soi.unit) AS unit,
         MAX(p.category_id) AS category_id,
         COUNT(DISTINCT o.id) AS order_count,
         COALESCE(SUM(soi.quantity), 0) AS total_qty,
         COALESCE(AVG(soi.quantity), 0) AS avg_qty,
         COALESCE(MIN(soi.quantity), 0) AS min_qty,
         COALESCE(MAX(soi.quantity), 0) AS max_qty,
         COALESCE(SUM(soi.amount), 0) AS total_amount,
         CASE WHEN COALESCE(SUM(soi.quantity), 0) > 0
              THEN COALESCE(SUM(soi.amount), 0) / SUM(soi.quantity)
              ELSE COALESCE(AVG(soi.unit_price), 0) END AS avg_unit_price,
         SUBSTRING_INDEX(GROUP_CONCAT(soi.quantity ORDER BY o.created_at DESC, soi.id DESC), ',', 1) AS last_qty,
         SUBSTRING_INDEX(GROUP_CONCAT(soi.unit_price ORDER BY o.created_at DESC, soi.id DESC), ',', 1) AS last_unit_price,
         MAX(o.created_at) AS last_order_at
       FROM sale_order_items soi
       JOIN sale_orders o ON soi.order_id = o.id
       LEFT JOIN product_items p ON p.id = soi.product_id
       WHERE ${whereSql}
       GROUP BY soi.product_id
       ORDER BY order_count DESC, total_qty DESC
       LIMIT 15`,
      params,
    ),
    pool.query(
      `SELECT
         COALESCE(soi.warehouse_id, o.warehouse_id) AS warehouse_id,
         MAX(COALESCE(soi.warehouse_name, o.warehouse_name)) AS warehouse_name,
         COUNT(DISTINCT o.id) AS order_count
       FROM sale_order_items soi
       JOIN sale_orders o ON soi.order_id = o.id
       WHERE ${whereSql} AND COALESCE(soi.warehouse_id, o.warehouse_id) IS NOT NULL
       GROUP BY COALESCE(soi.warehouse_id, o.warehouse_id)
       ORDER BY order_count DESC
       LIMIT 8`,
      params,
    ),
    pool.query(
      `SELECT
         o.carrier AS carrier,
         COUNT(*) AS order_count
       FROM sale_orders o
       WHERE ${whereSql} AND o.carrier IS NOT NULL AND TRIM(o.carrier) <> ''
       GROUP BY o.carrier
       ORDER BY order_count DESC
       LIMIT 5`,
      params,
    ),
    pool.query(
      `SELECT
         a.product_id AS product_a_id,
         MAX(a.product_name) AS product_a_name,
         b.product_id AS product_b_id,
         MAX(b.product_name) AS product_b_name,
         COUNT(DISTINCT a.order_id) AS co_count
       FROM sale_order_items a
       JOIN sale_order_items b ON a.order_id = b.order_id AND a.product_id < b.product_id
       JOIN sale_orders o ON o.id = a.order_id
       WHERE ${whereSql}
       GROUP BY a.product_id, b.product_id
       HAVING co_count >= 2
       ORDER BY co_count DESC
       LIMIT 10`,
      params,
    ),
    skipLastOrder
      ? Promise.resolve([[null]])
      : pool.query(
          `SELECT o.id, o.order_no, o.warehouse_id, o.warehouse_name, o.carrier, o.created_at
             FROM sale_orders o
            WHERE ${whereSql}
            ORDER BY o.created_at DESC, o.id DESC
            LIMIT 1`,
          params,
        ),
    shouldLoadReturn
      ? (() => {
          const retClauses = ['deleted_at IS NULL', 'status != 4', 'customer_id = ?']
          const retParams = [customerId]
          const retSc = scopeFilter(scopeWarehouseIds ?? null, 'warehouse_id')
          if (retSc.sql) {
            retClauses.push(retSc.sql.replace(/^\s*AND\s+/i, ''))
            retParams.push(...retSc.params)
          }
          return pool.query(
            `SELECT COUNT(*) AS cnt, COALESCE(SUM(total_amount), 0) AS total_amount
               FROM sale_returns
              WHERE ${retClauses.join(' AND ')}`,
            retParams,
          )
        })()
      : Promise.resolve(null),
  ])

  const orderCount = Number(summaryRow?.order_count || 0)
  const firstOrderDate = formatYmd(summaryRow?.first_order_at)
  const lastOrderDate = formatYmd(summaryRow?.last_order_at)
  const daysSinceLastOrder = lastOrderDate ? daysBetweenYmd(lastOrderDate, today) : null
  const avgIntervalDays = orderCount >= 2 && firstOrderDate && lastOrderDate
    ? Math.max(1, Math.round((daysBetweenYmd(firstOrderDate, lastOrderDate) || 0) / (orderCount - 1)))
    : null

  const [[lastOrderRow]] = lastOrderQueryRes
  let lastOrder = null
  if (lastOrderRow) {
    const [lastItems] = await pool.query(
      `SELECT product_id, product_code, product_name, unit, quantity, unit_price, amount
         FROM sale_order_items
        WHERE order_id = ?
        ORDER BY id ASC
        LIMIT 20`,
      [lastOrderRow.id],
    )
    lastOrder = {
      orderId: Number(lastOrderRow.id),
      orderNo: lastOrderRow.order_no,
      warehouseId: lastOrderRow.warehouse_id ? Number(lastOrderRow.warehouse_id) : null,
      warehouseName: lastOrderRow.warehouse_name || '',
      carrier: lastOrderRow.carrier || '',
      orderDate: formatYmd(lastOrderRow.created_at),
      items: lastItems.map(it => ({
        productId: Number(it.product_id),
        productCode: it.product_code || '',
        productName: it.product_name || '',
        unit: it.unit || '',
        qty: roundQty(it.quantity),
        unitPrice: Number(it.unit_price || 0),
        amount: roundMoney(it.amount),
      })),
    }
  }

  let returnSummary = null
  if (returnQueryRes) {
    const [[retRow]] = returnQueryRes
    returnSummary = {
      count: Number(retRow?.cnt || 0),
      totalAmount: roundMoney(retRow?.total_amount),
    }
  }

  const productOrderMap = new Map(topProductRows.map(r => [Number(r.product_id), Number(r.order_count || 0)]))
  const totalWhOrders = warehouseRows.reduce((s, r) => s + Number(r.order_count || 0), 0)
  const totalCarrierOrders = carrierRows.reduce((s, r) => s + Number(r.order_count || 0), 0)
  const notes = await loadActiveEntityNotes('customer', customerId)

  return {
    entityType: 'customer',
    customer: {
      id: Number(customer.id),
      code: customer.code || '',
      name: customer.name,
      contact: customer.contact || '',
      settlementType: customer.settlement_type || '',
      paymentTermsDays: customer.payment_terms_days != null ? Number(customer.payment_terms_days) : null,
      priceLevel: customer.price_level || '',
      remark: customer.remark || '',
    },
    summary: {
      orderCount,
      orderCount90d: Number(summaryRow?.order_count_90d || 0),
      totalAmount: roundMoney(summaryRow?.total_amount),
      avgOrderAmount: roundMoney(summaryRow?.avg_order_amount),
      firstOrderDate,
      lastOrderDate,
      daysSinceLastOrder,
      avgIntervalDays,
    },
    topProducts: topProductRows.map(r => ({
      productId: Number(r.product_id),
      productCode: r.product_code || '',
      productName: r.product_name || '',
      spec: r.spec || '',
      unit: r.unit || '',
      categoryId: r.category_id != null ? Number(r.category_id) : null,
      orderCount: Number(r.order_count || 0),
      totalQty: roundQty(r.total_qty),
      avgQtyPerOrder: roundQty(r.avg_qty),
      minQty: roundQty(r.min_qty),
      maxQty: roundQty(r.max_qty),
      lastQty: roundQty(r.last_qty),
      lastUnitPrice: Number(r.last_unit_price || 0),
      avgUnitPrice: Number(r.avg_unit_price || 0),
      totalAmount: roundMoney(r.total_amount),
      lastOrderDate: formatYmd(r.last_order_at),
    })),
    warehouses: warehouseRows.map(r => ({
      warehouseId: Number(r.warehouse_id),
      warehouseName: r.warehouse_name || `仓库#${r.warehouse_id}`,
      orderCount: Number(r.order_count || 0),
      ratio: totalWhOrders > 0 ? Math.round((Number(r.order_count || 0) / totalWhOrders) * 100) / 100 : 0,
    })),
    carriers: carrierRows.map(r => ({
      carrier: r.carrier,
      orderCount: Number(r.order_count || 0),
      ratio: totalCarrierOrders > 0 ? Math.round((Number(r.order_count || 0) / totalCarrierOrders) * 100) / 100 : 0,
    })),
    pairedProducts: pairRows.map(r => {
      const aId = Number(r.product_a_id)
      const bId = Number(r.product_b_id)
      const coCount = Number(r.co_count || 0)
      const aCount = productOrderMap.get(aId) || coCount
      const bCount = productOrderMap.get(bId) || coCount
      return {
        productAId: aId,
        productAName: r.product_a_name || '',
        productBId: bId,
        productBName: r.product_b_name || '',
        coCount,
        ratioFromA: aCount > 0 ? Math.round((coCount / aCount) * 100) / 100 : 0,
        ratioFromB: bCount > 0 ? Math.round((coCount / bCount) * 100) / 100 : 0,
      }
    }),
    lastOrder,
    returnSummary,
    notes,
    asOf: new Date().toISOString(),
  }
}

async function getSupplierProfile(supplierIdRaw, { scopeWarehouseIds = null, permissions = [], isSuper = false, skipLastOrder = false, skipReturnSummary = false } = {}) {
  const supplierId = positiveInt(supplierIdRaw)
  if (!supplierId) throw new AppError('供应商编号无效', 400, 'INVALID_SUPPLIER_ID')

  const [[supplier]] = await pool.query(
    `SELECT id, code, name, contact, settlement_type, payment_terms_days, lead_time_days, remark
       FROM supply_suppliers
      WHERE id = ? AND deleted_at IS NULL
      LIMIT 1`,
    [supplierId],
  )
  if (!supplier) throw new AppError('未找到该供应商', 404, 'SUPPLIER_NOT_FOUND')

  const { whereSql, params } = buildPurchaseScopeWhere(supplierId, scopeWarehouseIds)
  const today = beijingTodayYmd()
  const permSet = new Set(Array.isArray(permissions) ? permissions : [])
  const shouldLoadReturn = !skipReturnSummary && (isSuper || permSet.has('return.order.view'))

  const [
    [[summaryRow]],
    [topProductRows],
    [warehouseRows],
    lastOrderQueryRes,
    returnQueryRes,
  ] = await Promise.all([
    pool.query(
      `SELECT
         COUNT(DISTINCT o.id) AS order_count,
         COUNT(DISTINCT CASE WHEN o.created_at >= DATE_SUB(NOW(), INTERVAL 90 DAY) THEN o.id END) AS order_count_90d,
         COUNT(DISTINCT CASE WHEN o.status = 3 THEN o.id END) AS completed_count,
         COUNT(DISTINCT CASE WHEN o.status IN (1, 2, 5) AND o.expected_date IS NOT NULL AND o.expected_date < ? THEN o.id END) AS overdue_count,
         COALESCE(AVG(CASE WHEN o.status = 3 THEN GREATEST(0, DATEDIFF(o.updated_at, o.created_at)) END), NULL) AS avg_lead_days,
         COALESCE(SUM(o.total_amount), 0) AS total_amount,
         COALESCE(AVG(o.total_amount), 0) AS avg_order_amount,
         MAX(o.created_at) AS last_order_at
       FROM purchase_orders o
       WHERE ${whereSql}`,
      [today, ...params],
    ),
    pool.query(
      `SELECT
         poi.product_id,
         MAX(poi.product_code) AS product_code,
         MAX(poi.product_name) AS product_name,
         MAX(poi.spec) AS spec,
         MAX(poi.unit) AS unit,
         MAX(p.category_id) AS category_id,
         COUNT(DISTINCT o.id) AS order_count,
         COALESCE(SUM(poi.quantity), 0) AS total_qty,
         COALESCE(AVG(poi.quantity), 0) AS avg_qty,
         COALESCE(MIN(poi.quantity), 0) AS min_qty,
         COALESCE(MAX(poi.quantity), 0) AS max_qty,
         COALESCE(SUM(poi.amount), 0) AS total_amount,
         CASE WHEN COALESCE(SUM(poi.quantity), 0) > 0
              THEN COALESCE(SUM(poi.amount), 0) / SUM(poi.quantity)
              ELSE COALESCE(AVG(poi.unit_price), 0) END AS avg_unit_price,
         SUBSTRING_INDEX(GROUP_CONCAT(poi.quantity ORDER BY o.created_at DESC, poi.id DESC), ',', 1) AS last_qty,
         SUBSTRING_INDEX(GROUP_CONCAT(poi.unit_price ORDER BY o.created_at DESC, poi.id DESC), ',', 1) AS last_unit_price,
         MAX(o.created_at) AS last_order_at
       FROM purchase_order_items poi
       JOIN purchase_orders o ON poi.order_id = o.id
       LEFT JOIN product_items p ON p.id = poi.product_id
       WHERE ${whereSql}
       GROUP BY poi.product_id
       ORDER BY order_count DESC, total_qty DESC
       LIMIT 15`,
      params,
    ),
    pool.query(
      `SELECT
         o.warehouse_id AS warehouse_id,
         MAX(o.warehouse_name) AS warehouse_name,
         COUNT(DISTINCT o.id) AS order_count
       FROM purchase_orders o
       WHERE ${whereSql} AND o.warehouse_id IS NOT NULL
       GROUP BY o.warehouse_id
       ORDER BY order_count DESC
       LIMIT 8`,
      params,
    ),
    skipLastOrder
      ? Promise.resolve([[null]])
      : pool.query(
          `SELECT o.id, o.order_no, o.warehouse_id, o.warehouse_name, o.created_at
             FROM purchase_orders o
            WHERE ${whereSql}
            ORDER BY o.created_at DESC, o.id DESC
            LIMIT 1`,
          params,
        ),
    shouldLoadReturn
      ? (() => {
          const retClauses = ['deleted_at IS NULL', 'status != 4', 'supplier_id = ?']
          const retParams = [supplierId]
          const retSc = scopeFilter(scopeWarehouseIds ?? null, 'warehouse_id')
          if (retSc.sql) {
            retClauses.push(retSc.sql.replace(/^\s*AND\s+/i, ''))
            retParams.push(...retSc.params)
          }
          return pool.query(
            `SELECT COUNT(*) AS cnt, COALESCE(SUM(total_amount), 0) AS total_amount
               FROM purchase_returns
              WHERE ${retClauses.join(' AND ')}`,
            retParams,
          )
        })()
      : Promise.resolve(null),
  ])

  const orderCount = Number(summaryRow?.order_count || 0)
  const completedCount = Number(summaryRow?.completed_count || 0)

  const [[lastOrderRow]] = lastOrderQueryRes
  let lastOrder = null
  if (lastOrderRow) {
    const [lastItems] = await pool.query(
      `SELECT product_id, product_code, product_name, unit, quantity, unit_price, amount
         FROM purchase_order_items
        WHERE order_id = ?
        ORDER BY id ASC
        LIMIT 20`,
      [lastOrderRow.id],
    )
    lastOrder = {
      orderId: Number(lastOrderRow.id),
      orderNo: lastOrderRow.order_no,
      warehouseId: lastOrderRow.warehouse_id ? Number(lastOrderRow.warehouse_id) : null,
      warehouseName: lastOrderRow.warehouse_name || '',
      orderDate: formatYmd(lastOrderRow.created_at),
      items: lastItems.map(it => ({
        productId: Number(it.product_id),
        productCode: it.product_code || '',
        productName: it.product_name || '',
        unit: it.unit || '',
        qty: roundQty(it.quantity),
        unitPrice: Number(it.unit_price || 0),
        amount: roundMoney(it.amount),
      })),
    }
  }

  let returnSummary = null
  if (returnQueryRes) {
    const [[retRow]] = returnQueryRes
    returnSummary = {
      count: Number(retRow?.cnt || 0),
      totalAmount: roundMoney(retRow?.total_amount),
    }
  }

  const totalWhOrders = warehouseRows.reduce((s, r) => s + Number(r.order_count || 0), 0)
  const notes = await loadActiveEntityNotes('supplier', supplierId)

  return {
    entityType: 'supplier',
    supplier: {
      id: Number(supplier.id),
      code: supplier.code || '',
      name: supplier.name,
      contact: supplier.contact || '',
      settlementType: supplier.settlement_type || '',
      paymentTermsDays: supplier.payment_terms_days != null ? Number(supplier.payment_terms_days) : null,
      leadTimeDays: supplier.lead_time_days != null ? Number(supplier.lead_time_days) : null,
      remark: supplier.remark || '',
    },
    summary: {
      orderCount,
      orderCount90d: Number(summaryRow?.order_count_90d || 0),
      completedCount,
      completionRate: orderCount > 0 ? Math.round((completedCount / orderCount) * 1000) / 10 : 0,
      overdueCount: Number(summaryRow?.overdue_count || 0),
      avgLeadDays: summaryRow?.avg_lead_days != null ? Math.round(Number(summaryRow.avg_lead_days) * 10) / 10 : null,
      totalAmount: roundMoney(summaryRow?.total_amount),
      avgOrderAmount: roundMoney(summaryRow?.avg_order_amount),
      lastOrderDate: formatYmd(summaryRow?.last_order_at),
    },
    topProducts: topProductRows.map(r => ({
      productId: Number(r.product_id),
      productCode: r.product_code || '',
      productName: r.product_name || '',
      spec: r.spec || '',
      unit: r.unit || '',
      categoryId: r.category_id != null ? Number(r.category_id) : null,
      orderCount: Number(r.order_count || 0),
      totalQty: roundQty(r.total_qty),
      avgQtyPerOrder: roundQty(r.avg_qty),
      minQty: roundQty(r.min_qty),
      maxQty: roundQty(r.max_qty),
      lastQty: roundQty(r.last_qty),
      lastUnitPrice: Number(r.last_unit_price || 0),
      avgUnitPrice: Number(r.avg_unit_price || 0),
      totalAmount: roundMoney(r.total_amount),
      lastOrderDate: formatYmd(r.last_order_at),
    })),
    warehouses: warehouseRows.map(r => ({
      warehouseId: Number(r.warehouse_id),
      warehouseName: r.warehouse_name || `仓库#${r.warehouse_id}`,
      orderCount: Number(r.order_count || 0),
      ratio: totalWhOrders > 0 ? Math.round((Number(r.order_count || 0) / totalWhOrders) * 100) / 100 : 0,
    })),
    lastOrder,
    returnSummary,
    notes,
    asOf: new Date().toISOString(),
  }
}

module.exports = {
  getCustomerProfile,
  getSupplierProfile,
  loadActiveEntityNotes,
}
