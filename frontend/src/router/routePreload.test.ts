import { describe, expect, it, vi } from 'vitest'
import { createRouteComponentPreloader, resolveRouteComponentKey } from './routeRegistry'

describe('route chunk preloading', () => {
  it('resolves exact, query-suffixed, and pattern routes to their component keys', () => {
    expect(resolveRouteComponentKey('/sale')).toBe('SalePage')
    expect(resolveRouteComponentKey('/sale?status=2#top')).toBe('SalePage')
    expect(resolveRouteComponentKey('/sale/42')).toBe('SaleFormPage')
    expect(resolveRouteComponentKey('/inbound-tasks/42/edit')).toBe('InboundTaskEditPage')
    expect(resolveRouteComponentKey('/unknown-route-xyz')).toBeUndefined()
  })

  it('deduplicates repeated preloads for the same component key', async () => {
    const loader = vi.fn().mockResolvedValue({ default: () => null })
    const preload = createRouteComponentPreloader(
      { SalePage: loader },
      (path) => (path.startsWith('/sale') ? 'SalePage' : undefined),
    )

    await Promise.all([preload('/sale'), preload('/sale'), preload('/sale?tab=1')])
    await preload('/sale')

    expect(loader).toHaveBeenCalledTimes(1)
  })

  it('swallows transient load failures and allows subsequent retries', async () => {
    const loader = vi.fn()
      .mockRejectedValueOnce(new Error('network blip'))
      .mockResolvedValueOnce({ default: () => null })
    const preload = createRouteComponentPreloader(
      { InventoryPage: loader },
      (path) => (path === '/inventory' ? 'InventoryPage' : undefined),
    )

    await expect(preload('/inventory')).resolves.toBeUndefined()
    await expect(preload('/inventory')).resolves.toBeUndefined()
    expect(loader).toHaveBeenCalledTimes(2)
  })
})
