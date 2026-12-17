import { describe, expect, it } from 'vitest'
import { INVENTORY_STALE_TIME, queryKeys } from './queryKeys'

describe('queryKeys factory', () => {
  it('uses 0ms staleTime for real-time inventory and ATP queries', () => {
    expect(INVENTORY_STALE_TIME).toBe(0)
  })

  it('preserves canonical root prefixes expected by useInvalidate', () => {
    expect(queryKeys.inventory.overview({ page: 1 })).toEqual(['inventory-overview', { page: 1 }])
    expect(queryKeys.inventory.containers(12, 3)).toEqual(['inventory-containers', 12, 3])
    expect(queryKeys.inventory.logs({ page: 2 })).toEqual(['inventory-logs', { page: 2 }])
    expect(queryKeys.sale.list({ status: 2 }, false)).toEqual(['sale', { status: 2 }, false])
    expect(queryKeys.sale.detail(99)).toEqual(['sale', 99])
    expect(queryKeys.sale.scopedDetail(99, 7, true)).toEqual(['sale', 99, 'company', 7, true])
    expect(queryKeys.sale.scopedDetail(99, 7, false)).toEqual(queryKeys.sale.detail(99))
    expect(queryKeys.sale.scopedDetail(99, 7, false)).not.toEqual(queryKeys.sale.scopedDetail(99, 7, true))
    expect(queryKeys.sale.reservePreview(99)).toEqual(['sale-reserve-preview', 99])
    expect(queryKeys.payments.all).toEqual(['payments'])
    expect(queryKeys.payments.receipts).toEqual(['payment-receipts'])
    expect(queryKeys.payments.entries(7)).toEqual(['payment-entries', 7])
  })
})
