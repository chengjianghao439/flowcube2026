import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import type { PdaScanOutcome } from '@/components/pda/PdaScanner'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { formatPdaInventoryError } from '@/utils/displayFormatters'
import { describeInventory, readInventory, readInventoryPage, type InventoryLookup, type InventoryPageTurn, type QueryMode } from './inventoryLookup'

export interface InventoryPagination {
  busy: boolean
  turn: (page: number, productId?: number) => void
  pending: (InventoryPageTurn & { failed?: boolean }) | null
}

function canRetry(error: unknown) {
  const e = error as { status?: number; code?: string } | null
  if (e?.status) return e.status >= 500 || e.status === 429 || e.status === 408
  return e?.code === 'NETWORK_ERROR' || e?.code === 'REQUEST_TIMEOUT'
}

export function useInventoryLookup(warehouseId: number, canRead: boolean) {
  const { flash, err, ok, clear } = usePdaFeedback()
  const [input, setInput] = useState<{ mode: QueryMode; keyword: string; revision: number }>({ mode: 'scan', keyword: '', revision: 0 })
  const [result, setResult] = useState<InventoryLookup | null>(null)
  const [querying, setQuerying] = useState(false)
  const [pending, setPending] = useState<InventoryPagination['pending']>(null)
  const showing = useRef<InventoryLookup | null>(null)
  useLayoutEffect(() => {
    showing.current = result
    return () => { showing.current = null }
  }, [result])
  const active = useRef<AbortController | null>(null)
  const visible = useRef<typeof input | null>(null)
  useLayoutEffect(() => {
    visible.current = input
    return () => { visible.current = null }
  }, [input])
  useLayoutEffect(() => () => {
    active.current?.abort()
    active.current = null
  }, [])

  const reset = (next: Pick<typeof input, 'mode' | 'keyword'>) => {
    visible.current = null
    active.current?.abort()
    active.current = null
    clear()
    setInput({ ...next, revision: input.revision + 1 })
    setResult(null)
    setPending(null)
    setQuerying(false)
  }

  // 广播和手工输入共用同步占用标记。取消后，旧回包及其 finally 不能影响下一次查找。
  const doScanQuery = useCallback(async (raw: string): Promise<PdaScanOutcome> => {
    const query = raw.trim()
    if (!canRead || !query || visible.current !== input || active.current) return 'ignored'
    const controller = new AbortController()
    active.current = controller
    clear()
    setQuerying(true)
    setPending(null)
    setResult(null)
    if (input.mode === 'product' && query !== input.keyword) setInput({ ...input, keyword: query })
    try {
      const value = await readInventory(query, input.mode, warehouseId, controller.signal)
      if (active.current !== controller) return 'ignored'
      const message = describeInventory(value)
      setResult(value)
      if (!message.ok) {
        err(message.text)
        return 'rejected'
      }
      ok(message.text)
      return 'accepted'
    } catch (error) {
      if (active.current !== controller) return 'ignored'
      err(formatPdaInventoryError(error))
      return 'rejected'
    } finally {
      if (active.current === controller) {
        active.current = null
        setQuerying(false)
      }
    }
  }, [canRead, clear, err, input, ok, warehouseId])

  async function turn(page: number, productId?: number) {
    if (!canRead || !result || active.current || visible.current !== input || showing.current !== result) return
    const controller = new AbortController()
    active.current = controller
    clear()
    setQuerying(true)
    setPending({ page, productId })
    try {
      const value = await readInventoryPage(result, { page, productId }, warehouseId, controller.signal)
      if (active.current !== controller) return
      setResult(value)
      setPending(null)
    } catch (error) {
      if (active.current !== controller) return
      if (canRetry(error)) {
        setPending({ page, productId, failed: true })
      } else {
        setResult(null)
        setPending(null)
      }
      err(formatPdaInventoryError(error, '无法读取箱码明细，请重新扫码'))
    } finally {
      if (active.current === controller) {
        active.current = null
        setQuerying(false)
      }
    }
  }

  return {
    ...input, flash, querying, result, doScanQuery, pagination: { busy: querying, pending, turn },
    clearAllResults: () => reset(input),
    setMode: (mode: QueryMode) => reset({ mode, keyword: '' }),
    setKeyword: (keyword: string) => reset({ ...input, keyword }),
  }
}
