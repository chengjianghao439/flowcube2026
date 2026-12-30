import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import type { PdaScanOutcome } from '@/components/pda/PdaScanner'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { formatPdaInventoryError } from '@/utils/displayFormatters'
import { describeInventory, readInventory, type InventoryLookup, type QueryMode } from './inventoryLookup'

export function useInventoryLookup(warehouseId: number, canRead: boolean) {
  const { flash, err, ok, clear } = usePdaFeedback()
  const [input, setInput] = useState<{ mode: QueryMode; keyword: string; revision: number }>({ mode: 'scan', keyword: '', revision: 0 })
  const [result, setResult] = useState<InventoryLookup | null>(null)
  const [querying, setQuerying] = useState(false)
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

  return {
    ...input, flash, querying, result, doScanQuery,
    clearAllResults: () => reset(input),
    setMode: (mode: QueryMode) => reset({ mode, keyword: '' }),
    setKeyword: (keyword: string) => reset({ ...input, keyword }),
  }
}
