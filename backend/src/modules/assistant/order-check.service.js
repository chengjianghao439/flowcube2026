'use strict'

/**
 * 小满人工做单 & 草稿实时巡检服务（DB 壳层，核心规则见 order-habit-rules.js）。
 */

const { pool } = require('../../config/db')
const { cachedRead } = require('../../utils/cachedRead')
const { getCustomerProfile, getSupplierProfile } = require('../reports/reports.profile')
const { evaluateOrderHabits } = require('./order-habit-rules')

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
    `SELECT id, code, name, category_id, cost_price, avg_cost, unit
       FROM product_items
      WHERE id IN (${ids.map(() => '?').join(',')}) AND deleted_at IS NULL`,
    ids,
  )
  return new Map(rows.map(r => [Number(r.id), {
    id: Number(r.id),
    code: r.code || '',
    name: r.name || '',
    categoryId: r.category_id != null ? Number(r.category_id) : null,
    costPrice: r.cost_price != null ? Number(r.cost_price) : null,
    avgCost: r.avg_cost != null ? Number(r.avg_cost) : null,
    unit: r.unit || '',
  }]))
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
  const loadProfile = async () => {
    if (!canRead || !cleanPartyId) return null
    const scope = Array.isArray(actor?.warehouseIds) ? [...actor.warehouseIds] : actor?.warehouseIds ?? null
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

  const { alerts, notes } = evaluateOrderHabits({
    orderType: isPurchase ? 'purchase' : 'sale',
    profile,
    warehouseId,
    carrier,
    items,
    productsMeta,
    allowCostAlert: canViewCost(actor),
  })

  return {
    orderType: isPurchase ? 'purchase' : 'sale',
    partyId: cleanPartyId,
    partyName: isPurchase ? (profile?.supplier?.name || '') : (profile?.customer?.name || ''),
    orderCount: Number(profile?.summary?.orderCount || 0),
    primaryWarehouse: profile?.warehouses?.[0] || null,
    alerts,
    notes,
  }
}

module.exports = {
  evaluateOrderHabits,
  checkOrderAgainstHabits,
  invalidateOrderCheckCache,
}
