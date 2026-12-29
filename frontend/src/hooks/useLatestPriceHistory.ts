import { useEffect, useMemo, useState } from 'react'

type FetchPrice<T> = (partyId: number, productId: number, signal: AbortSignal) => Promise<T[]>
export type PriceLookup = 'loading' | 'empty' | { retry: () => void }
type Entry<T> = { rows: T[] } | { retry: () => void }

/** 每次改变往来单位、可见性或商品集合，都只展示本次查询的结果。 */
export function useLatestPriceHistory<T>(partyId: number, productIds: number[], enabled: boolean, fetchPrice: FetchPrice<T>) {
  const productKey = [...new Set(productIds.filter(id => Number.isInteger(id) && id > 0))].sort((a, b) => a - b).join(',')
  // 切回原客户时参数可能与上次完全相同，用本轮对象区分，避免在请求完成前可点旧价格。
  const query = useMemo(() => ({
    partyId, fetchPrice, ids: new Set(enabled && partyId > 0 && productKey ? productKey.split(',').map(Number) : []),
  }), [partyId, productKey, enabled, fetchPrice])
  const [result, setResult] = useState<{ query: typeof query; entries: Map<number, Entry<T>> }>()

  useEffect(() => {
    if (!query.ids.size) return
    const controller = new AbortController()
    const { signal } = controller
    const entries = new Map<number, Entry<T>>()
    // 同轮返回多行只复制一次快照，未完成的商品继续独立等待。
    let scheduled = false
    function publish() {
      if (scheduled) return
      scheduled = true
      queueMicrotask(() => {
        scheduled = false
        if (!signal.aborted) setResult({ query, entries: new Map(entries) })
      })
    }

    async function read(id: number) {
      try {
        const rows = await query.fetchPrice(query.partyId, id, signal)
        if (signal.aborted) return
        if (!Array.isArray(rows)) throw new Error('历史价响应格式异常')
        entries.set(id, { rows: rows.slice(0, 1) })
      } catch {
        if (signal.aborted) return
        // 同一商品的多行共享一次重试。旧按钮即使仍在本轮事件队列中也不能重复发起。
        const failure = { retry: () => {
          if (signal.aborted || entries.get(id) !== failure) return
          entries.delete(id)
          publish()
          void read(id)
        } }
        entries.set(id, failure)
      }
      publish()
    }
    for (const id of query.ids) void read(id)
    return () => controller.abort()
  }, [query])

  const entries = result?.query === query ? result.entries : undefined
  return {
    get(id: number) {
      const entry = entries?.get(id)
      return entry && 'rows' in entry && entry.rows.length ? entry.rows : undefined
    },
    lookup(id: number): PriceLookup | undefined {
      if (!query.ids.has(id)) return undefined
      const entry = entries?.get(id)
      if (!entry) return 'loading'
      if ('retry' in entry) return entry
      return entry.rows.length ? undefined : 'empty'
    },
  }
}
