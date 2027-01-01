import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { confirmSplitBarcodeApi } from '@/api/inventory'
import type { PdaScanOutcome } from '@/components/pda/PdaScanner'
import { PERMISSIONS } from '@/lib/permission-codes'
import { usePdaWriteAccess } from './usePdaWriteAccess'
import { locationReader, newLabelRequest, readLabelLocation, type LabelReplacement } from './splitLabelTarget'
import { labelCode } from '@/lib/labelCode'
import { matchesNewBarcodeReceipt } from './newBarcodeReceipt'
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
  replacement: LabelReplacement | null
  cancelReplacement: () => void
  readingLocation: boolean
  notice: { tone: 'ok' | 'err' | 'warn'; text: string } | null
  handleScan: (raw: string) => Promise<PdaScanOutcome>
}

export function useNewBarcodeConfirm({
  items,
  oldBarcodes = [],
  active: requested = true,
  restrictToLoadedItems = true,
  totalCount,
  onConfirmedItem,
  onAllConfirmed,
}: UseNewBarcodeConfirmOptions): NewBarcodeConfirmState {
  const qc = useQueryClient()
  const canConfirm = usePdaWriteAccess(PERMISSIONS.INVENTORY_CONTAINER_SPLIT)
  const active = requested && canConfirm
  const context = usePlasticReadContext()
  const itemKey = restrictToLoadedItems
    ? JSON.stringify(items.map(i => [i.containerId, i.barcode, i.productId, i.qty])) : null
  const view = useMemo(() => ({ context, active, itemKey }), [context, active, itemKey])
  const visible = useRef<typeof view | null>(null)
  const submitting = useRef<{ read?: AbortController } | null>(null)
  const stage = useRef<LabelReplacement | null>(null)
  const [replacement, setReplacement] = useState<LabelReplacement | null>(null)
  const changeStage = useCallback((next: LabelReplacement | null) => {
    stage.current = next
    setReplacement(next)
  }, [])
  const confirmed = useRef(new Set<string>())
  const [confirmedSet, setConfirmedSet] = useState<Set<string>>(() => new Set())
  const [sessionConfirmedCount, setSessionConfirmedCount] = useState(0)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<NewBarcodeConfirmState['notice']>(null)

  useLayoutEffect(() => {
    visible.current = view
    changeStage(null)
    setBusy(false)
    return () => {
      visible.current = null
      submitting.current?.read?.abort()
      submitting.current = null
    }
  }, [changeStage, view])

  const cancelReplacement = useCallback(() => {
    if (!replacement || stage.current !== replacement || visible.current !== view) return
    // 查询可取消，已经提交的确认必须等服务端结果。
    if (submitting.current && !submitting.current.read) return
    submitting.current?.read?.abort()
    submitting.current = null
    changeStage(null)
    setBusy(false)
    setNotice(null)
  }, [changeStage, replacement, view])

  // 补位与翻页保留全仓计数。单笔回执的批次由实物、商品与数量共同标识。
  const globalActive = !restrictToLoadedItems && active
  useLayoutEffect(() => {
    confirmed.current = new Set()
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
  // 全仓清单可以在核对期间补位。原码已消失或换箱时，不能再沿用刚扫的目标库位。
  useLayoutEffect(() => {
    const original = replacement?.item
    if (!original || restrictToLoadedItems || !replacement) return
    const now = expectedMap.get(labelCode(replacement.barcode))
    if (now?.containerId === original.containerId && now.productId === original.productId && now.qty === original.qty) return
    if (submitting.current && !submitting.current.read) return
    cancelReplacement()
    setNotice({ tone: 'warn', text: '当前实物清单已变化，请重新核对条码。' })
  }, [cancelReplacement, expectedMap, replacement, restrictToLoadedItems])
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
    if (!active || !current() || stage.current !== replacement) return 'ignored'
    const code = raw.trim()
    const upper = labelCode(code)
    if (!code || submitting.current) return 'rejected'

    const warehouseId = plasticWarehouseId()
    if (!warehouseId) {
      setNotice({ tone: 'err', text: '当前作业仓未确定，请核对设备绑定后再扫新码。' })
      return 'rejected'
    }
    if (replacement && !replacement.location) {
      const read = new AbortController()
      submitting.current = { read }
      setBusy(true)
      try {
        const location = await readLabelLocation(code, warehouseId, read.signal)
        if (!current() || read.signal.aborted) return 'ignored'
        changeStage({ ...replacement, location })
        setNotice(null)
        return 'accepted'
      } catch (error) {
        if (!current() || read.signal.aborted) return 'ignored'
        setNotice({ tone: 'err', text: formatPdaActionError(error, '请扫描本仓启用的库位') })
        return 'rejected'
      } finally {
        if (submitting.current?.read === read) {
          submitting.current = null
          if (current()) setBusy(false)
        }
      }
    }

    if (replacement && upper !== labelCode(replacement.barcode)) {
      setNotice({ tone: 'err', text: '请复扫刚才核对的新条码，切换实物前请先取消。' })
      return 'rejected'
    }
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

    if (confirmed.current.has(upper)) {
      setNotice({
        tone: 'warn',
        text: `条码 ${code} 此前已确认，本次未新增，请扫下一个待确认新条码`,
      })
      return 'ignored'
    }

    const item = replacement?.item ?? expectedMap.get(upper)
    const barcode = replacement?.barcode ?? code
    const location = replacement?.location
    const write = {}
    submitting.current = write
    setBusy(true)
    try {
      const res = await confirmSplitBarcodeApi(newLabelRequest(barcode, item, location), plasticRequestConfig())
      if (!current()) return 'ignored'
      void qc.invalidateQueries({ queryKey: ['pda-pending-confirm-containers'] })
      void qc.invalidateQueries({ queryKey: ['pda-todo-counts'] })
      changeStage(null)
      if (!matchesNewBarcodeReceipt(res, code, warehouseId, item)) {
        setNotice({ tone: 'err', text: '确认结果与当前条码或作业仓不符，请刷新待确认清单后核对。' })
        return 'rejected'
      }
      if (location && (res.locationId !== location.id || res.locationCode !== location.code)) {
        setNotice({ tone: 'err', text: '系统记录的库位与核对目标不同，请查验实物位置和在库记录。' })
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
        setSessionConfirmedCount(count => count + 1)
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
      const error = e as { code?: string; status?: number } | null
      if (error?.status === 409 && error.code === 'SPLIT_LOCATION_CHANGED') {
        if (!locationReader()) {
          setNotice({ tone: 'err', text: '原库位已失效，当前账号没有库位查询权限，请联系本仓有权限的同事核对。' })
        } else {
          changeStage({ barcode, item })
          setNotice(null)
        }
      } else if (error?.status === 409 && error.code === 'SPLIT_CONTAINER_CHANGED') {
        changeStage(null)
        void qc.invalidateQueries({ queryKey: ['pda-pending-confirm-containers'] })
        setNotice({ tone: 'err', text: '实物信息已变化，请核对最新清单和箱码。' })
      } else if (location && error?.status === 409 && error.code === 'SPLIT_TARGET_CHANGED') {
        changeStage({ barcode, item })
        setNotice({ tone: 'err', text: '确认未完成，请核对实物并重新扫描库位。' })
      } else {
        if (location && error?.status != null && error.status >= 400 && error.status < 500) changeStage(null)
        setNotice({ tone: 'err', text: formatPdaActionError(e, '扫码确认失败，请核对条码后重试') })
      }
      return 'rejected'
    } finally {
      if (submitting.current === write) {
        submitting.current = null
        if (current()) setBusy(false)
      }
    }
  }, [active, changeStage, context, effectiveTotal, expectedMap, items, oldSet, onAllConfirmed, onConfirmedItem, qc, replacement, restrictToLoadedItems, view])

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
    replacement,
    cancelReplacement,
    readingLocation: busy && !!replacement && !replacement.location,
    notice,
    handleScan,
  }
}
