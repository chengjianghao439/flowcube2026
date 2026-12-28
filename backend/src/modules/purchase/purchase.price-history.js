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

// 每个历史明细只还原一次，同单同商品多行不可合并。旧页可选列表包含已停用的旧单位。
function collectLegacyLines(rows) {
  const lines = new Map()
  for (const row of rows) {
    if (!lines.has(row.history_line)) lines.set(row.history_line, { ...row, choices: [] })
    if (row.choice_id != null) lines.get(row.history_line).choices.push(row)
  }
  return [...lines.values()]
}

function legacyUnitRates(row) {
  if (row.current_unit !== row.unit || row.choices.length > 11) return null
  const rates = new Map([[row.unit, 1]])
  let hasBase = false
  for (const choice of row.choices) {
    const name = choice.current_entry_unit
    const rate = Number(choice.current_entry_rate)
    if (!name || name !== name.trim() || ![1, '1'].includes(choice.current_entry_active)) return null
    if (name === row.unit) {
      if (hasBase || ![1, '1'].includes(choice.current_entry_base) || rate !== 1) return null
      hasBase = true
    } else {
      if (rates.has(name) || ![0, '0'].includes(choice.current_entry_base) || !Number.isSafeInteger(rate) || rate <= 1) return null
      rates.set(name, rate)
    }
  }
  // 无多单位明细的老商品只用商品档案的基本单位。已有辅助行时需能核对基本行。
  return hasBase || !row.choices.length ? rates : null
}

function uniqueLegacyPrice(base, basePrice, conversionRate) {
  const rate = BigInt(conversionRate)
  const ticks = halfUp(base * rate, 10000n)
  if (ticks <= 0n || ticks > BigInt(Number.MAX_SAFE_INTEGER)) return null
  const price = Number(ticks) / 10000
  if (decimalUnits(price, 4) !== ticks) return null
  // 同时检查十进制半入和原单实际浮点落库。相邻报价有任一种能落成相同基本价即无法唯一还原。
  const exact = n => n > 0n && halfUp(n * 10000n, rate) === base
  const stored = n => n > 0n && Math.round(Number(n) / 10000 / conversionRate * 1e8) / 1e8 === basePrice
  if (!exact(ticks) || !stored(ticks) || [ticks - 1n, ticks + 1n].some(n => exact(n) || stored(n))) return null
  return price
}

function legacyQuoteUsable(row, { conversionVerified, conversionRate, unitPrice }) {
  if (!conversionVerified || !(unitPrice > 0)) return false
  const rates = legacyUnitRates(row)
  const original = row.entry_unit || row.unit
  if (!rates || rates.get(original) !== conversionRate) return false
  const base = decimalUnits(row.unit_price, 8)
  const basePrice = Number(row.unit_price)
  const prices = []
  for (const [name, rate] of rates) {
    const price = uniqueLegacyPrice(base, basePrice, rate)
    // 复现 v0.18 至 v0.20 直接点选的运算顺序。原单位直接填价，其他单位用基本价折算。
    const direct = name === original ? unitPrice : Math.round(basePrice * rate * 10000) / 10000
    if (price !== direct) return false
    prices.push({ price, rate })
  }
  // 每一步切换都与目标价一致，才可保证任意点选顺序一致。最多 11 个单位，只在内存核对。
  for (const from of prices) {
    for (const to of prices) {
      const switched = from.rate === to.rate ? from.price : Math.round(from.price * (to.rate / from.rate) * 10000) / 10000
      if (switched !== to.price) return false
    }
  }
  return true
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
async function findSupplierPriceHistory({ supplierId, productId, limit = 1, scopeWarehouseIds = null, legacyOnly = false }, db = null) {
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
  const recent = `SELECT po.id AS order_id, po.order_no, po.created_at, poi.id AS item_id, poi.product_id,
            poi.unit_price, poi.quantity, poi.unit,
            poi.entry_qty, poi.entry_unit, poi.conversion_rate
       FROM purchase_order_items poi
       JOIN purchase_orders po ON po.id = poi.order_id
      WHERE ${where.join(' AND ')}
      ORDER BY po.created_at DESC, po.id DESC, poi.id DESC
      LIMIT ?`
  // 先确定可见的最近 N 行。商品最多 1 个基本单位和 10 个辅助单位，第 12 行只用于识别异常档案。
  // 旧页面只请求最新一笔；若这笔不适用，不自动替换成更早的报价。
  const sql = legacyOnly ? `SELECT recent.*, CAST(recent.item_id AS CHAR) AS history_line, p.unit AS current_unit,
              u.id AS choice_id, u.unit_name AS current_entry_unit, u.conversion_rate AS current_entry_rate,
              u.is_base AS current_entry_base, u.is_active AS current_entry_active
         FROM (${recent}) recent
         LEFT JOIN product_items p ON p.id = recent.product_id AND p.deleted_at IS NULL AND p.is_active = 1
         LEFT JOIN (SELECT id, product_id, unit_name, conversion_rate, is_base, is_active
                      FROM product_units WHERE product_id = ? ORDER BY id LIMIT 12) u ON u.product_id = p.id
        ORDER BY recent.created_at DESC, recent.order_id DESC, recent.item_id DESC, u.id ASC` : recent
  if (legacyOnly) params.push(pid)
  const [result] = await executor.query(sql, params)
  const rows = legacyOnly ? collectLegacyLines(result) : result

  return rows.map((row) => {
    const entryQty = Number(row.entry_qty)
    const baseUnitPrice = Number(row.unit_price || 0)
    const evidence = quoteEvidence(row)
    if (legacyOnly && !legacyQuoteUsable(row, evidence)) return null
    const { conversionRate, conversionVerified, unitPrice } = evidence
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
  }).filter(Boolean)
}

module.exports = { findSupplierPriceHistory, purchaseEntryQuote }
