'use strict'

/**
 * 小满人工做单 & 草稿实时巡检服务（DB 壳层，核心规则见 order-habit-rules.js）。
 */

const { pool } = require('../../config/db')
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
    const key = profileCacheKey(isPurchase ? 'purchase' : 'sale', cleanPartyId, actor?.warehouseIds ?? null)
    if (useCache) {
      const hit = profileCache.get(key)
      if (hit && Date.now() - hit.at < PROFILE_CACHE_TTL_MS) return hit.value
    }
    try {
      const value = isPurchase
        ? await getSupplierProfile(cleanPartyId, {
            scopeWarehouseIds: actor?.warehouseIds ?? null,
            permissions: actor?.permissions || [],
            isSuper: Boolean(actor?.isSuper),
            skipLastOrder: true,
            skipReturnSummary: true,
          })
        : await getCustomerProfile(cleanPartyId, {
            scopeWarehouseIds: actor?.warehouseIds ?? null,
            permissions: actor?.permissions || [],
            isSuper: Boolean(actor?.isSuper),
            skipLastOrder: true,
            skipReturnSummary: true,
          })
      if (useCache) {
        if (profileCache.size > 300) profileCache.clear()
        profileCache.set(key, { value, at: Date.now() })
      }
      return value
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
