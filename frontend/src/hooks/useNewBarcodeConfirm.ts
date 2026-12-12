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
  /** 默认 true：单次拆合回执页严格限制只确认本批新码；全仓入口传 false，交由后端复核清单外有效新码 */
  restrictToLoadedItems?: boolean
  /** 服务端总数（分页场景下大于 items.length） */
  totalCount?: number
  onConfirmedItem?: (barcode: string) => void
  onAllConfirmed?: () => void
}

export interface NewBarcodeConfirmState {
  items: NewBarcodeConfirmItem[]
  totalCount: number
  restrictToLoadedItems: boolean
  confirmedSet: Set<string>
  confirmedCount: number
  sessionConfirmedCount: number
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
  restrictToLoadedItems = true,
  totalCount,
  onConfirmedItem,
  onAllConfirmed,
}: UseNewBarcodeConfirmOptions): NewBarcodeConfirmState {
  const qc = useQueryClient()
  const itemKey = useMemo(() => items.map(i => `${i.containerId}:${i.barcode}`).join(','), [items])
  const [confirmedSet, setConfirmedSet] = useState<Set<string>>(() => new Set())
  const [sessionConfirmedSet, setSessionConfirmedSet] = useState<Set<string>>(() => new Set())
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err' | 'warn'; text: string } | null>(null)
  const prevIdsRef = useRef<Set<string>>(new Set())
  const prevActiveRef = useRef<boolean>(active)

  useEffect(() => {
    const wasActive = prevActiveRef.current
    prevActiveRef.current = active
    if (!restrictToLoadedItems && !wasActive && active) {
      // 全仓待确认入口每次重新进入时开启新会话计数
      setConfirmedSet(new Set())
      setSessionConfirmedSet(new Set())
      setNotice(null)
    }
  }, [active, restrictToLoadedItems])

  useEffect(() => {
    const nextIds = new Set(items.map(i => `${i.containerId}:${i.barcode}`))
    const prevIds = prevIdsRef.current
    prevIdsRef.current = nextIds
    if (!restrictToLoadedItems) {
      // 全仓分页列表扫码后可能因首页补位使新旧列表互不为子集，
      // 不得据此清空本次已确认计数与提示；仅裁剪当前页已消失条码的 confirmedSet
      const allowedUpper = new Set(items.map(i => i.barcode.trim().toUpperCase()))
      setConfirmedSet(prev => {
        if (prev.size === 0) return prev
        const filtered = new Set([...prev].filter(bc => allowedUpper.has(bc)))
        return filtered.size === prev.size ? prev : filtered
      })
      return
    }
    const isShrinkingSameBatch = nextIds.size > 0 && prevIds.size > 0
      && [...nextIds].every(id => prevIds.has(id))
    const isGrowingSameBatch = nextIds.size > 0 && prevIds.size > 0
      && [...prevIds].every(id => nextIds.has(id))
    if (isShrinkingSameBatch || isGrowingSameBatch) {
      // 单码确认导致待确认列表缩短、或翻页加载更多时，保留绿色成功提示不闪退
      const allowedUpper = new Set(items.map(i => i.barcode.trim().toUpperCase()))
      setConfirmedSet(prev => new Set([...prev].filter(bc => allowedUpper.has(bc))))
      return
    }
    setConfirmedSet(new Set())
    setSessionConfirmedSet(new Set())
    setNotice(null)
  }, [itemKey, items, restrictToLoadedItems])

  const oldSet = useMemo(
    () => new Set(oldBarcodes.map(b => b.trim().toUpperCase()).filter(Boolean)),
    [oldBarcodes],
  )
  const expectedMap = useMemo(
    () => new Map(items.map(i => [i.barcode.trim().toUpperCase(), i])),
    [items],
  )
  const effectiveTotal = Math.max(items.length, typeof totalCount === 'number' && Number.isFinite(totalCount) ? totalCount : 0)
  const confirmedCount = useMemo(
    () => items.filter(i => confirmedSet.has(i.barcode.trim().toUpperCase())).length,
    [items, confirmedSet],
  )
  const sessionConfirmedCount = sessionConfirmedSet.size
  const allConfirmed = restrictToLoadedItems
    ? (effectiveTotal > 0 && items.length >= effectiveTotal && confirmedCount === effectiveTotal)
    : (effectiveTotal === 0 && sessionConfirmedCount > 0)
  const pct = restrictToLoadedItems
    ? (effectiveTotal > 0 ? Math.min(100, Math.round((confirmedCount / effectiveTotal) * 100)) : 0)
    : (sessionConfirmedCount + effectiveTotal > 0
      ? Math.min(100, Math.round((sessionConfirmedCount / (sessionConfirmedCount + effectiveTotal)) * 100))
      : 0)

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

    if (restrictToLoadedItems && expectedMap.size > 0 && !expectedMap.has(upper)) {
      setNotice({
        tone: 'err',
        text: `条码 ${code} 不在本次待确认的新条码清单中，请核对贴标`,
      })
      return 'rejected'
    }

    if (confirmedSet.has(upper) || sessionConfirmedSet.has(upper)) {
      setNotice({
        tone: 'warn',
        text: `条码 ${code} 此前已确认，本次未新增，请扫下一个待确认新条码`,
      })
      return 'ignored'
    }

    setBusy(true)
    try {
      const res = await confirmSplitBarcodeApi({ barcode: code })
      const normalizedBarcode = res.barcode.trim().toUpperCase()
      void qc.invalidateQueries({ queryKey: ['pda-pending-confirm-containers'] })
      void qc.invalidateQueries({ queryKey: ['pda-todo-counts'] })

      if (res.alreadyConfirmed) {
        if (restrictToLoadedItems && (expectedMap.size === 0 || expectedMap.has(normalizedBarcode))) {
          // 单笔回执页若因网络丢包重扫、后端返回 alreadyConfirmed=true，
          // 该码在库中已生效：计入本批 confirmedSet 以避免卡在 2/3，但不增加本次新增计数
          const next = new Set(confirmedSet)
          next.add(normalizedBarcode)
          setConfirmedSet(next)
          onConfirmedItem?.(res.barcode)
          const doneNow = effectiveTotal > 0
            && items.length >= effectiveTotal
            && items.every(i => next.has(i.barcode.trim().toUpperCase()))
          setNotice(doneNow
            ? {
                tone: 'ok',
                text: `条码 ${res.barcode} 此前已确认，全部新条码均已生效在库`,
              }
            : {
                tone: 'warn',
                text: `条码 ${res.barcode} 此前已确认并已生效，请扫下一个待确认新条码`,
              })
          if (doneNow) onAllConfirmed?.()
          return doneNow ? 'accepted' : 'ignored'
        }
        setNotice({
          tone: 'warn',
          text: `条码 ${res.barcode} 此前已确认，本次未新增，请扫下一个待确认新条码`,
        })
        return 'ignored'
      }

      const next = new Set(confirmedSet)
      next.add(normalizedBarcode)
      setConfirmedSet(next)
      setSessionConfirmedSet(prev => {
        const updated = new Set(prev)
        updated.add(normalizedBarcode)
        return updated
      })
      onConfirmedItem?.(res.barcode)
      const doneNow = restrictToLoadedItems
        ? (effectiveTotal > 0 && items.length >= effectiveTotal && items.every(i => next.has(i.barcode.trim().toUpperCase())))
        : effectiveTotal <= 1
      setNotice({
        tone: 'ok',
        text: doneNow
          ? `已确认 ${res.barcode}，全部新条码均已生效在库`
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
  }, [active, busy, confirmedSet, effectiveTotal, expectedMap, items, oldSet, onAllConfirmed, onConfirmedItem, qc, restrictToLoadedItems, sessionConfirmedSet])

  return {
    items,
    totalCount: effectiveTotal,
    restrictToLoadedItems,
    confirmedSet,
    confirmedCount,
    sessionConfirmedCount,
    allConfirmed,
    pct,
    busy,
    active,
    notice,
    handleScan,
  }
}
