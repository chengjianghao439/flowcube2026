import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { confirmSplitBarcodeApi } from '@/api/inventory'
import type { PdaScanOutcome } from '@/components/pda/PdaScanner'
import { labelCode, matchesNewBarcodeReceipt } from './newBarcodeReceipt'
import { plasticReadContext, plasticRequestConfig, plasticWarehouseId, usePlasticReadContext } from './usePdaPlasticReadGuard'
import { qty as formatQty } from '@/lib/format'
import { formatPdaActionError } from '@/utils/displayFormatters'

export interface NewBarcodeConfirmItem {
  containerId: number
  productId?: number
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
  const context = usePlasticReadContext()
  const itemKey = restrictToLoadedItems
    ? JSON.stringify(items.map(i => [i.containerId, i.barcode, i.productId, i.qty])) : null
  const view = useMemo(() => ({ context, active, itemKey }), [context, active, itemKey])
  const visible = useRef<typeof view | null>(null)
  const submitting = useRef<typeof view | null>(null)
  const confirmed = useRef(new Set<string>())
  const added = useRef(new Set<string>())
  const [confirmedSet, setConfirmedSet] = useState<Set<string>>(() => new Set())
  const [sessionConfirmedCount, setSessionConfirmedCount] = useState(0)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<NewBarcodeConfirmState['notice']>(null)

  useLayoutEffect(() => {
    visible.current = view
    setBusy(false)
    return () => {
      visible.current = null
      submitting.current = null
    }
  }, [view])

  // 补位与翻页保留全仓计数。单笔回执的批次由实物、商品与数量共同标识。
  const globalActive = !restrictToLoadedItems && active
  useLayoutEffect(() => {
    confirmed.current = new Set()
    added.current = new Set()
    setConfirmedSet(confirmed.current)
    setSessionConfirmedCount(0)
    setNotice(null)
  }, [context, itemKey, globalActive])

  const oldSet = useMemo(
    () => new Set(oldBarcodes.map(labelCode).filter(Boolean)),
    [oldBarcodes],
  )
  const expectedMap = useMemo(
    () => new Map(items.map(i => [labelCode(i.barcode), i])),
    [items],
  )
  const effectiveTotal = Math.max(items.length, typeof totalCount === 'number' && Number.isFinite(totalCount) ? totalCount : 0)
  const confirmedCount = useMemo(
    () => items.filter(i => confirmedSet.has(labelCode(i.barcode))).length,
    [items, confirmedSet],
  )
  const allConfirmed = restrictToLoadedItems
    ? (effectiveTotal > 0 && items.length >= effectiveTotal && confirmedCount === effectiveTotal)
    : (effectiveTotal === 0 && sessionConfirmedCount > 0)
  const pct = restrictToLoadedItems
    ? (effectiveTotal > 0 ? Math.min(100, Math.round((confirmedCount / effectiveTotal) * 100)) : 0)
    : (sessionConfirmedCount + effectiveTotal > 0
      ? Math.min(100, Math.round((sessionConfirmedCount / (sessionConfirmedCount + effectiveTotal)) * 100))
      : 0)

  const handleScan = useCallback(async (raw: string): Promise<PdaScanOutcome> => {
    const current = () => visible.current === view && plasticReadContext() === context
    if (!active || !current()) return 'ignored'
    const code = raw.trim()
    const upper = labelCode(code)
    if (!code || submitting.current) return 'rejected'

    if (oldSet.has(upper)) {
      setNotice({
        tone: 'err',
        text: `旧条码 ${code} 已失效无法识别，请撕掉旧标签并扫描刚贴好的新条码`,
      })
      return 'rejected'
    }

    if (restrictToLoadedItems && !expectedMap.has(upper)) {
      setNotice({
        tone: 'err',
        text: `条码 ${code} 不在本次待确认的新条码清单中，请核对贴标`,
      })
      return 'rejected'
    }

    if (confirmed.current.has(upper) || added.current.has(upper)) {
      setNotice({
        tone: 'warn',
        text: `条码 ${code} 此前已确认，本次未新增，请扫下一个待确认新条码`,
      })
      return 'ignored'
    }

    const warehouseId = plasticWarehouseId()
    if (!warehouseId) {
      setNotice({ tone: 'err', text: '当前作业仓未确定，请核对设备绑定后再扫新码。' })
      return 'rejected'
    }
    submitting.current = view
    setBusy(true)
    try {
      const res = await confirmSplitBarcodeApi({ barcode: code }, plasticRequestConfig())
      if (!current()) return 'ignored'
      void qc.invalidateQueries({ queryKey: ['pda-pending-confirm-containers'] })
      void qc.invalidateQueries({ queryKey: ['pda-todo-counts'] })
      if (!matchesNewBarcodeReceipt(res, code, warehouseId, expectedMap.get(upper))) {
        setNotice({ tone: 'err', text: '确认结果与当前条码或作业仓不符，请刷新待确认清单后核对。' })
        return 'rejected'
      }
      if (res.alreadyConfirmed && !restrictToLoadedItems) {
        setNotice({
          tone: 'warn',
          text: `条码 ${res.barcode} 此前已确认，本次未新增，请扫下一个待确认新条码`,
        })
        return 'ignored'
      }

      // 单笔回放可补齐丢包后的进度，但不能再算一次实物新增。
      const next = new Set(confirmed.current).add(upper)
      confirmed.current = next
      setConfirmedSet(next)
      if (!res.alreadyConfirmed) {
        added.current.add(upper)
        setSessionConfirmedCount(added.current.size)
      }
      onConfirmedItem?.(res.barcode)
      const doneNow = restrictToLoadedItems && effectiveTotal > 0 && items.length >= effectiveTotal
        && items.every(i => next.has(labelCode(i.barcode)))
      if (res.alreadyConfirmed) {
        setNotice(doneNow
          ? { tone: 'ok', text: `条码 ${res.barcode} 此前已确认，全部新条码均已生效在库` }
          : { tone: 'warn', text: `条码 ${res.barcode} 此前已确认并已生效，请扫下一个待确认新条码` })
      } else {
        setNotice({
          tone: 'ok',
          text: doneNow
            ? `已确认 ${res.barcode}，全部新条码均已生效在库`
            : `已确认 ${res.barcode}（${formatQty(res.qty)}${res.unit ? ` ${res.unit}` : ''}），请继续扫描下一个`,
        })
      }
      if (doneNow) onAllConfirmed?.()
      return res.alreadyConfirmed && !doneNow ? 'ignored' : 'accepted'
    } catch (e: unknown) {
      if (!current()) return 'ignored'
      setNotice({ tone: 'err', text: formatPdaActionError(e, '扫码确认失败，请核对条码后重试') })
      return 'rejected'
    } finally {
      if (submitting.current === view) {
        submitting.current = null
        if (current()) setBusy(false)
      }
    }
  }, [active, context, effectiveTotal, expectedMap, items, oldSet, onAllConfirmed, onConfirmedItem, qc, restrictToLoadedItems, view])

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
