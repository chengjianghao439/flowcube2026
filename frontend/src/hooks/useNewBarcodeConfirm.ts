import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { confirmSplitBarcodeApi } from '@/api/inventory'
import type { PdaScanOutcome } from '@/components/pda/PdaScanner'
import { qty as formatQty } from '@/lib/format'
import { formatPdaActionError } from '@/utils/displayFormatters'

export interface NewBarcodeConfirmItem {
  containerId: number
  barcode: string
  qty: number
  unit?: string | null
  label?: string
  productName?: string | null
  locationCode?: string | null
  isRemainder?: boolean
}

export interface UseNewBarcodeConfirmOptions {
  items: NewBarcodeConfirmItem[]
  oldBarcodes?: string[]
  active?: boolean
  onConfirmedItem?: (barcode: string) => void
  onAllConfirmed?: () => void
}

export interface NewBarcodeConfirmState {
  items: NewBarcodeConfirmItem[]
  confirmedSet: Set<string>
  confirmedCount: number
  allConfirmed: boolean
  pct: number
  busy: boolean
  active: boolean
  notice: { tone: 'ok' | 'err' | 'warn'; text: string } | null
  handleScan: (raw: string) => Promise<PdaScanOutcome>
}

export function useNewBarcodeConfirm({
  items,
  oldBarcodes = [],
  active = true,
  onConfirmedItem,
  onAllConfirmed,
}: UseNewBarcodeConfirmOptions): NewBarcodeConfirmState {
  const qc = useQueryClient()
  const itemKey = useMemo(() => items.map(i => `${i.containerId}:${i.barcode}`).join(','), [items])
  const [confirmedSet, setConfirmedSet] = useState<Set<string>>(() => new Set())
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err' | 'warn'; text: string } | null>(null)
  const prevIdsRef = useRef<Set<string>>(new Set())

  useEffect(() => {
    const nextIds = new Set(items.map(i => `${i.containerId}:${i.barcode}`))
    const prevIds = prevIdsRef.current
    const isShrinkingSameBatch = nextIds.size > 0 && prevIds.size > 0
      && [...nextIds].every(id => prevIds.has(id))
    prevIdsRef.current = nextIds
    if (isShrinkingSameBatch) {
      // 单码确认导致待确认列表缩短时，保留绿色成功提示不闪退
      const allowedUpper = new Set(items.map(i => i.barcode.trim().toUpperCase()))
      setConfirmedSet(prev => new Set([...prev].filter(bc => allowedUpper.has(bc))))
      return
    }
    setConfirmedSet(new Set())
    setNotice(null)
  }, [itemKey, items])

  const oldSet = useMemo(
    () => new Set(oldBarcodes.map(b => b.trim().toUpperCase()).filter(Boolean)),
    [oldBarcodes],
  )
  const expectedMap = useMemo(
    () => new Map(items.map(i => [i.barcode.trim().toUpperCase(), i])),
    [items],
  )
  const confirmedCount = useMemo(
    () => items.filter(i => confirmedSet.has(i.barcode.trim().toUpperCase())).length,
    [items, confirmedSet],
  )
  const allConfirmed = items.length > 0 && confirmedCount === items.length
  const pct = items.length > 0 ? Math.round((confirmedCount / items.length) * 100) : 0

  const handleScan = useCallback(async (raw: string): Promise<PdaScanOutcome> => {
    if (!active) return 'ignored'
    const code = raw.trim()
    const upper = code.toUpperCase()
    if (!code || busy) return 'rejected'

    if (oldSet.has(upper)) {
      setNotice({
        tone: 'err',
        text: `旧条码 ${code} 已失效无法识别，请撕掉旧标签并扫描刚贴好的新条码`,
      })
      return 'rejected'
    }

    if (expectedMap.size > 0 && !expectedMap.has(upper)) {
      setNotice({
        tone: 'err',
        text: `条码 ${code} 不在本次待确认的新条码清单中，请核对贴标`,
      })
      return 'rejected'
    }

    if (confirmedSet.has(upper)) {
      setNotice({ tone: 'warn', text: `条码 ${code} 已扫码确认，请扫下一个新条码` })
      return 'ignored'
    }

    setBusy(true)
    try {
      const res = await confirmSplitBarcodeApi({ barcode: code })
      const next = new Set(confirmedSet)
      next.add(res.barcode.trim().toUpperCase())
      setConfirmedSet(next)
      void qc.invalidateQueries({ queryKey: ['pda-pending-confirm-containers'] })
      onConfirmedItem?.(res.barcode)
      const doneNow = items.length > 0 && items.every(i => next.has(i.barcode.trim().toUpperCase()))
      setNotice({
        tone: 'ok',
        text: doneNow
          ? `已确认 ${res.barcode}，全部 ${items.length} 个新条码均已生效在库`
          : `已确认 ${res.barcode}（${formatQty(res.qty)}${res.unit ? ` ${res.unit}` : ''}），请继续扫描下一个`,
      })
      if (doneNow) onAllConfirmed?.()
      return 'accepted'
    } catch (e: unknown) {
      setNotice({ tone: 'err', text: formatPdaActionError(e, '扫码确认失败，请核对条码后重试') })
      return 'rejected'
    } finally {
      setBusy(false)
    }
  }, [active, busy, confirmedSet, expectedMap, items, oldSet, onAllConfirmed, onConfirmedItem, qc])

  return {
    items,
    confirmedSet,
    confirmedCount,
    allConfirmed,
    pct,
    busy,
    active,
    notice,
    handleScan,
  }
}
