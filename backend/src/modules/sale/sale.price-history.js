'use strict'
const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { SALE_STATUS } = require('../../constants/saleOrderStatus')

function parsePositiveInt(raw, label) {
  const s = String(raw ?? '').trim()
  if (!/^[1-9]\d*$/.test(s)) throw new AppError(`${label}无效`, 400, 'INVALID_PARAM')
  const n = Number(s)
  if (!Number.isSafeInteger(n)) throw new AppError(`${label}无效`, 400, 'INVALID_PARAM')
  return n
}

function formatBeijingDate(value) {
  if (!value) return ''
  const d = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(d.getTime())) return String(value).slice(0, 10)
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(d)
  const y = parts.find(p => p.type === 'year')?.value || ''
  const m = parts.find(p => p.type === 'month')?.value || ''
  const day = parts.find(p => p.type === 'day')?.value || ''
  return `${y}-${m}-${day}`
}

/**
 * 只提供当前单位可直接填入的普通销售原价，排除草稿与已取消销售单。
 * 严格遵守仓库范围：空数组范围直接返回空数组，不查库。
 */
async function findCustomerPriceHistory({ customerId, productId, limit = 3, scopeWarehouseIds = null }, db = pool) {
  const cid = parsePositiveInt(customerId, '客户编号')
  const pid = parsePositiveInt(productId, '商品编号')
  const rawLimit = Number(limit)
  const safeLimit = Number.isInteger(rawLimit) && rawLimit >= 1 ? Math.min(rawLimit, 10) : 3

  if (Array.isArray(scopeWarehouseIds) && scopeWarehouseIds.length === 0) return []

  const where = [
    'so.deleted_at IS NULL',
    'so.customer_id = ?',
    'soi.product_id = ?',
    'so.status NOT IN (?, ?)',
  ]
  const params = [cid, pid, SALE_STATUS.DRAFT, SALE_STATUS.CANCELLED]

  if (Array.isArray(scopeWarehouseIds) && scopeWarehouseIds.length > 0) {
    where.push(`COALESCE(soi.warehouse_id, so.warehouse_id) IN (${scopeWarehouseIds.map(() => '?').join(',')})`)
    params.push(...scopeWarehouseIds)
  }

  params.push(safeLimit)
  // 商业单的物理行可能同时包含普通销售和套装分摊。先筛选原普通行再取最近几笔，
  // 避免单纯的套装挤掉旧报价。行金额已按分舍入，不能拿来反推四位单价。
  const [rows] = await db.query(
    `SELECT so.id AS order_id, so.order_no, so.created_at,
            ROUND(COALESCE(g.unit_price, soi.unit_price), 4) AS unit_price,
            COALESCE(g.target_qty, soi.quantity) AS quantity, TRIM(p.unit) AS unit
       FROM sale_order_items soi
       JOIN sale_orders so ON so.id = soi.order_id
       JOIN product_items p ON p.id = soi.product_id AND p.deleted_at IS NULL
       LEFT JOIN (
         sale_commercial_components c
         JOIN sale_commercial_groups g ON g.id = c.group_id
           AND g.kind = 'ordinary' AND g.superseded = 0 AND g.target_qty > 0
       ) ON so.commercial_model = 'kit-v1'
         AND c.sale_item_id = soi.id AND c.product_id = soi.product_id
         AND g.order_id = so.id AND g.warehouse_id = COALESCE(soi.warehouse_id, so.warehouse_id)
      WHERE ${where.join(' AND ')}
        AND soi.quantity > 0 AND TRIM(p.unit) <> ''
        AND CAST(TRIM(soi.unit) AS BINARY) = CAST(TRIM(p.unit) AS BINARY)
        AND (
          (so.commercial_model IS NULL
            AND soi.split_price_origin IS NULL
            AND COALESCE(soi.conversion_rate, 1) = 1
            AND COALESCE(soi.entry_qty, soi.quantity) = soi.quantity
            AND CAST(TRIM(COALESCE(soi.entry_unit, soi.unit)) AS BINARY) = CAST(TRIM(p.unit) AS BINARY))
          OR (g.id IS NOT NULL AND c.base_qty = 1
            AND g.metadata_json->'$.splitPriceConverted' IS NULL
            AND CAST(TRIM(c.unit) AS BINARY) = CAST(TRIM(p.unit) AS BINARY)
            AND CAST(TRIM(g.metadata_json->>'$.entry.entryUnit') AS BINARY) = CAST(TRIM(p.unit) AS BINARY)
            AND g.metadata_json->'$.entry.conversionRate' = 1)
        )
      ORDER BY so.created_at DESC, so.id DESC, soi.id DESC, g.id DESC
      LIMIT ?`,
    params,
  )

  return rows.map(row => ({
    orderId: Number(row.order_id),
    orderNo: String(row.order_no || ''),
    orderDate: formatBeijingDate(row.created_at),
    unitPrice: Number(row.unit_price),
    quantity: Number(row.quantity),
    unit: String(row.unit || ''),
  }))
}

module.exports = { findCustomerPriceHistory }
