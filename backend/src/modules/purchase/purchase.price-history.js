'use strict'
const AppError = require('../../utils/AppError')

const { decimalUnits, halfUp } = require('../accounting/voucher-sale-money')

// 2=已下单，3=已完成。待审批单未形成可采用的采购报价。
const QUOTED_PURCHASE_STATUSES = [2, 3]

// 基本单价 8 位，换算率 6 位，折算后只在最终的 4 位录入价上舍入一次。
function purchaseEntryQuote(basePrice, rate) {
  const raw = decimalUnits(basePrice, 8) * decimalUnits(rate, 6)
  return Number(halfUp(raw, 10000000000n)) / 10000
}

// 旧基本单位行可无录入快照。辅助单位必须能从快照复核原基本数量。
// 这里只验证基本价与换算，不宣称高换算率下可以唯一恢复原始四位录入价。
function quoteEvidence(row) {
  const base = String(row.unit ?? '')
  const entry = String(row.entry_unit ?? '')
  const basic = !entry || entry === base
  const rate = basic && row.conversion_rate == null ? 1 : Number(row.conversion_rate)
  const validRate = basic ? rate === 1 : Number.isSafeInteger(rate) && rate > 1
  const readable = base.length > 0 && base.trim() === base && entry.trim() === entry
  const conversionRate = validRate && readable ? rate : 0
  const invalid = { conversionRate, conversionVerified: false, unitPrice: 0 }
  if (!conversionRate || !(Number(row.unit_price) > 0) || !(Number(row.quantity) > 0)) return invalid
  if (!basic && !(Number(row.entry_qty) > 0)) return invalid
  try {
    const quantity = decimalUnits(row.quantity, 2)
    const entryQty = row.entry_qty == null ? quantity : decimalUnits(row.entry_qty, 2)
    if (entryQty * BigInt(rate) !== quantity) return invalid
    if (decimalUnits(Number(row.unit_price), 8) !== decimalUnits(row.unit_price, 8)) return invalid
    return { conversionRate, conversionVerified: true, unitPrice: purchaseEntryQuote(row.unit_price, rate) }
  } catch (err) {
    if (err.code === 'ACCT_SALE_DECIMAL_INVALID') return invalid
    throw err
  }
}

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
 * 查询某供应商对某商品的最近历史采购价（仅已下单、已完成）。
 * 严格遵守仓库范围：空数组范围直接返回空数组，不查库。
 */
async function findSupplierPriceHistory({ supplierId, productId, limit = 1, scopeWarehouseIds = null }, db = null) {
  const sid = parsePositiveInt(supplierId, '供应商编号')
  const pid = parsePositiveInt(productId, '商品编号')
  const rawLimit = Number(limit)
  const safeLimit = Number.isInteger(rawLimit) && rawLimit >= 1 ? Math.min(rawLimit, 10) : 1

  if (Array.isArray(scopeWarehouseIds) && scopeWarehouseIds.length === 0) return []
  const executor = db || require('../../config/db').pool

  const where = [
    'po.deleted_at IS NULL',
    'po.supplier_id = ?',
    'poi.product_id = ?',
    'po.status IN (?, ?)',
  ]
  const params = [sid, pid, ...QUOTED_PURCHASE_STATUSES]

  if (Array.isArray(scopeWarehouseIds) && scopeWarehouseIds.length > 0) {
    where.push(`po.warehouse_id IN (${scopeWarehouseIds.map(() => '?').join(',')})`)
    params.push(...scopeWarehouseIds)
  }

  params.push(safeLimit)
  const [rows] = await executor.query(
    `SELECT po.id AS order_id, po.order_no, po.created_at,
            poi.unit_price, poi.quantity, poi.unit,
            poi.entry_qty, poi.entry_unit, poi.conversion_rate
       FROM purchase_order_items poi
       JOIN purchase_orders po ON po.id = poi.order_id
      WHERE ${where.join(' AND ')}
      ORDER BY po.created_at DESC, po.id DESC, poi.id DESC
      LIMIT ?`,
    params,
  )

  return rows.map((row) => {
    const entryQty = Number(row.entry_qty)
    const baseUnitPrice = Number(row.unit_price || 0)
    const { conversionRate, conversionVerified, unitPrice } = quoteEvidence(row)
    return {
      orderId: Number(row.order_id),
      orderNo: String(row.order_no || ''),
      orderDate: formatBeijingDate(row.created_at),
      unitPrice,
      baseUnitPrice: Number.isFinite(baseUnitPrice) ? baseUnitPrice : 0,
      baseUnit: String(row.unit || ''),
      conversionRate,
      conversionVerified,
      quantity: Number.isFinite(entryQty) && entryQty > 0 ? entryQty
        : row.entry_unit && row.entry_unit !== row.unit ? 0 : Number(row.quantity || 0),
      unit: String(row.entry_unit || row.unit || ''),
    }
  })
}

module.exports = { findSupplierPriceHistory, purchaseEntryQuote }
