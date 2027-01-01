'use strict'

/**
 * 小满人工做单 & 草稿实时巡检服务（DB 壳层，核心规则见 order-habit-rules.js）。
 */

const { pool } = require('../../config/db')
const { sharedNote } = require('./shared-text')
const { cachedRead } = require('../../utils/cachedRead')
const { getCustomerProfile, getSupplierProfile } = require('../reports/reports.profile')
const { evaluateOrderHabits } = require('./order-habit-rules')
const { loadComparableHistory } = require('./order-check-history')

function positiveInt(v) {
  const n = Number(v)
  return Number.isSafeInteger(n) && n > 0 ? n : null
}

function canViewCost(actor) {
  if (actor?.isSuper) return true
  const perms = new Set(Array.isArray(actor?.permissions) ? actor.permissions : [])
  return perms.has('report.view') || perms.has('purchase.order.view')
}

async function loadProductsMeta(productIds) {
  const ids = [...new Set(productIds.map(positiveInt).filter(Boolean))]
  if (!ids.length) return new Map()
  const [rows] = await pool.query(
    `SELECT p.id, p.code, p.name, p.category_id, p.cost_price, p.avg_cost, p.unit,
            u.unit_name, u.conversion_rate, u.is_active, u.is_base
       FROM product_items p LEFT JOIN product_units u ON u.product_id = p.id
      WHERE p.id IN (${ids.map(() => '?').join(',')}) AND p.deleted_at IS NULL`,
    ids,
  )
  const products = new Map()
  for (const row of rows) {
    const id = Number(row.id)
    if (!products.has(id)) products.set(id, {
      id, code: row.code || '', name: row.name || '', unit: row.unit || '', units: [],
      categoryId: row.category_id == null ? null : Number(row.category_id),
      costPrice: row.cost_price, avgCost: row.avg_cost,
    })
    if (row.unit_name != null) products.get(id).units.push({
      name: row.unit_name, rate: Number(row.conversion_rate),
      base: Number(row.is_base) === 1, active: Number(row.is_active) === 1,
    })
  }
  return products
}

const PROFILE_CACHE_TTL_MS = 60_000
const profileCache = new Map()

function profileCacheKey(orderType, partyId, scopeWarehouseIds) {
  const scopeKey = Array.isArray(scopeWarehouseIds)
    ? [...scopeWarehouseIds].map(Number).sort((a, b) => a - b).join(',')
    : 'all'
  return `${orderType}:${partyId}:${scopeKey}`
}

function invalidateOrderCheckCache(entityType, entityId) {
  if (!entityType) { profileCache.clear(); return }
  const orderType = entityType === 'supplier' ? 'purchase' : entityType === 'customer' ? 'sale' : null
  if (!orderType) return
  const prefix = entityId ? `${orderType}:${Number(entityId)}:` : `${orderType}:`
  for (const key of profileCache.keys()) {
    if (key.startsWith(prefix)) profileCache.delete(key)
  }
}

async function checkOrderAgainstHabits({ orderType, partyId, warehouseId, carrier, items = [] } = {}, actor) {
  const isPurchase = orderType === 'purchase'
  const perms = new Set(Array.isArray(actor?.permissions) ? actor.permissions : [])
  const canRead = actor?.isSuper || (isPurchase
    ? (perms.has('purchase.order.view') && perms.has('supplier.view'))
    : (perms.has('sale.order.view') && perms.has('customer.view')))

  const cleanPartyId = positiveInt(partyId)
  const productIds = (Array.isArray(items) ? items : []).map(it => it?.productId).filter(Boolean)

  const useCache = process.env.NODE_ENV !== 'test'
  const scope = Array.isArray(actor?.warehouseIds) ? [...actor.warehouseIds] : actor?.warehouseIds ?? null
  const loadProfile = async () => {
    if (!canRead || !cleanPartyId) return null
    const key = profileCacheKey(isPurchase ? 'purchase' : 'sale', cleanPartyId, scope)
    const fetchProfile = isPurchase ? getSupplierProfile : getCustomerProfile
    const options = {
      scopeWarehouseIds: scope,
      permissions: [...perms],
      isSuper: Boolean(actor?.isSuper),
      skipLastOrder: true,
      skipReturnSummary: true,
    }
    const load = () => fetchProfile(cleanPartyId, options)
    try {
      // 权限先于缓存。停用或修改备注时，失效操作也会移除正在读取的档案。
      return await (useCache ? cachedRead(profileCache, key, PROFILE_CACHE_TTL_MS, 300, load) : load())
    } catch (err) {
      if (err?.statusCode !== 404) throw err
      return null
    }
  }

  const [productsMeta, profile] = await Promise.all([
    loadProductsMeta(productIds),
    loadProfile(),
  ])

  // 不把本次商品的价格和换算放入往来单位画像缓存。权限不足、档案不存在时不查成交明细。
  const comparableById = profile && productsMeta.size
    ? await loadComparableHistory(pool, isPurchase, cleanPartyId, [...productsMeta.keys()], scope)
    : new Map()
  const { alerts, notes } = evaluateOrderHabits({
    comparableById,
    orderType: isPurchase ? 'purchase' : 'sale',
    profile: profile ? { ...profile, notes: (profile.notes || []).map(sharedNote) } : null,
    warehouseId,
    carrier,
    items,
    productsMeta,
    allowCostAlert: canViewCost(actor),
  })

  return {
    inspectionStatus: cleanPartyId && (!canRead || !profile) ? 'limited' : 'checked',
    orderType: isPurchase ? 'purchase' : 'sale',
    partyId: cleanPartyId,
    partyName: isPurchase ? (profile?.supplier?.name || '') : (profile?.customer?.name || ''),
    orderCount: Number(profile?.summary?.orderCount || 0),
    primaryWarehouse: profile?.warehouses?.[0] || null,
    // 桌宠和制单预检均为主动提醒，保留风险、商品与行号，不主动播报成本或可反推进价的偏差。
    alerts: alerts.map(alert => {
      if (alert.code === 'BELOW_COST') return { ...alert, detail: '请核对是否为特价或录错单价。' }
      if (isPurchase && alert.code === 'FREE_SHIPPING_GAP') return { ...alert, title: '尚未达到免运费门槛', detail: '请核对供应商运费约定。' }
      if (isPurchase && alert.code === 'PRICE_DEVIATION') return {
        ...alert,
        title: alert.title.replace(/单价较历史.*$/u, '采购单价与历史有偏差'),
        detail: '请核对本次采购单价和计价单位。',
      }
      return alert
    }),
    notes,
  }
}

module.exports = {
  evaluateOrderHabits,
  checkOrderAgainstHabits,
  invalidateOrderCheckCache,
}
