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

async function checkOrderAgainstHabits({ orderType, partyId, warehouseId, carrier, items = [] } = {}, actor) {
  const isPurchase = orderType === 'purchase'
  const perms = new Set(Array.isArray(actor?.permissions) ? actor.permissions : [])
  const canRead = actor?.isSuper || (isPurchase
    ? (perms.has('purchase.order.view') && perms.has('supplier.view'))
    : (perms.has('sale.order.view') && perms.has('customer.view')))

  const cleanPartyId = positiveInt(partyId)
  const productIds = (Array.isArray(items) ? items : []).map(it => it?.productId).filter(Boolean)
  const productsMeta = await loadProductsMeta(productIds)

  let profile = null
  if (canRead && cleanPartyId) {
    try {
      profile = isPurchase
        ? await getSupplierProfile(cleanPartyId, {
            scopeWarehouseIds: actor?.warehouseIds ?? null,
            permissions: actor?.permissions || [],
            isSuper: Boolean(actor?.isSuper),
          })
        : await getCustomerProfile(cleanPartyId, {
            scopeWarehouseIds: actor?.warehouseIds ?? null,
            permissions: actor?.permissions || [],
            isSuper: Boolean(actor?.isSuper),
          })
    } catch (err) {
      if (err?.statusCode !== 404) throw err
    }
  }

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
}
