import { describe, expect, it } from 'vitest'
import { PERMISSIONS } from './permission-codes'
import { resolveXiaomanCapabilities } from './xiaomanPermissions'

describe('xiaomanPermissions linkage', () => {
  it('disables all capabilities when assistant.use master switch is off', () => {
    const res = resolveXiaomanCapabilities([PERMISSIONS.SALE_ORDER_VIEW, PERMISSIONS.REPORT_VIEW])
    expect(res.entryEnabled).toBe(false)
    expect(res.items.every(item => !item.enabled)).toBe(true)
    expect(res.items[0].missingLabels).toContain('使用小满（总开关）')
  })

  it('links specific business capabilities dynamically when assistant.use is enabled', () => {
    const buyer = resolveXiaomanCapabilities([
      PERMISSIONS.ASSISTANT_USE,
      PERMISSIONS.PURCHASE_ORDER_VIEW,
      PERMISSIONS.RETURN_ORDER_VIEW,
    ])
    expect(buyer.entryEnabled).toBe(true)
    const byId = Object.fromEntries(buyer.items.map(i => [i.id, i.enabled]))
    expect(byId.purchase_query).toBe(true)
    expect(byId.price_trend).toBe(false)
    expect(byId.returns_purchase).toBe(true)
    expect(byId.returns_sale).toBe(false)
    expect(byId.profit).toBe(false)
    expect(byId.sale_query).toBe(false)

    const analyst = resolveXiaomanCapabilities([
      PERMISSIONS.ASSISTANT_USE,
      PERMISSIONS.REPORT_VIEW,
    ])
    const analystById = Object.fromEntries(analyst.items.map(i => [i.id, i.enabled]))
    expect(analystById.price_trend).toBe(true)
    expect(analystById.profit).toBe(true)
  })

  it('enables all capabilities for super admin role', () => {
    const res = resolveXiaomanCapabilities([], { isSuperAdmin: true })
    expect(res.entryEnabled).toBe(true)
    expect(res.items.every(item => item.enabled)).toBe(true)
  })
})
