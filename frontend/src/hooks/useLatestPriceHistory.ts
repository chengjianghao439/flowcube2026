import { useEffect, useMemo, useState } from 'react'

type FetchPrice<T> = (partyId: number, productId: number, signal: AbortSignal) => Promise<T[]>

/** 每次改变往来单位、可见性或商品集合，都只展示本次查询的结果。 */
export function useLatestPriceHistory<T>(partyId: number, productIds: number[], enabled: boolean, fetchPrice: FetchPrice<T>) {
  const productKey = [...new Set(productIds.filter(id => Number.isInteger(id) && id > 0))].sort((a, b) => a - b).join(',')
  // 切回原客户时参数可能与上次完全相同，用本轮对象区分，避免在请求完成前可点旧价格。
  const query = useMemo(() => ({ partyId, productKey, enabled, fetchPrice }), [partyId, productKey, enabled, fetchPrice])
  const [result, setResult] = useState<{ query: typeof query; prices: Map<number, T[]> }>()
  const empty = useMemo(() => new Map<number, T[]>(), [])

  useEffect(() => {
    if (!query.enabled || !(query.partyId > 0) || !query.productKey) return
    const controller = new AbortController()
    const { signal } = controller
    const ids = query.productKey.split(',').map(Number)
    void Promise.all(ids.map(async id => {
      try {
        const rows = await query.fetchPrice(query.partyId, id, signal)
        return Array.isArray(rows) ? rows.slice(0, 1) : []
      } catch {
        return []
      }
    })).then(entries => {
      if (signal.aborted) return
      const prices = new Map<number, T[]>()
      entries.forEach((rows, index) => {
        if (rows.length) prices.set(ids[index], rows)
      })
      setResult({ query, prices })
    })
    return () => controller.abort()
  }, [query])

  return result?.query === query ? result.prices : empty
}
