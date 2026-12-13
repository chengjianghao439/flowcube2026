import { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { getApiClientBaseRevision, getApiClientBaseURL, subscribeApiClientBaseURL } from '@/api/client'
import { registerCheckSurplusApi, saveCheckItemScansApi, saveCheckLocationScansApi, type RegisterSurplusBody, type RegisterSurplusResult } from '@/api/stockcheck'
import { useCriticalPdaAction } from '@/hooks/useCriticalPdaAction'
import type { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { getDeviceBindingGeneration, getDeviceCredential, getDeviceSession, getLastKnownDeviceWarehouseId, subscribeDeviceBinding } from '@/lib/pdaDeviceBinding'
import { PERMISSIONS } from '@/lib/permission-codes'
import { roundQuantity } from '@/lib/qtyStep'
import { qty as formatQty } from '@/lib/format'
import { useAuthStore } from '@/store/authStore'
import type { SaveLocationScansResult, ScanCheckDetail, ScanCheckItem, ScanCheckScopeLocation } from '@/types/stockcheck'
import { formatPdaErrorMessage } from '@/utils/displayFormatters'
import { expectedScanVersion, scanVersions } from './stockcheck-versions'

const access = [PERMISSIONS.PDA_WAREHOUSE_EXECUTE, PERMISSIONS.STOCKCHECK_VIEW, PERMISSIONS.STOCKCHECK_UPDATE, PERMISSIONS.STOCKCHECK_SUBMIT, PERMISSIONS.STOCKCHECK_APPROVE, PERMISSIONS.STOCKCHECK_CANCEL]

function readScope() {
  const { user, sessionGeneration } = useAuthStore.getState()
  return JSON.stringify([
    getApiClientBaseURL(), getApiClientBaseRevision(), user?.id, sessionGeneration,
    user?.roleId, user?.roleCode, ...access.map(code => user?.permissions?.includes(code)),
    getDeviceCredential()?.deviceCode, getDeviceBindingGeneration(),
    getDeviceSession()?.warehouseId ?? getLastKnownDeviceWarehouseId(),
  ])
}

function subscribeScope(notify: () => void) {
  const subscriptions = [useAuthStore.subscribe(notify), subscribeApiClientBaseURL(notify), subscribeDeviceBinding(notify)]
  return () => subscriptions.forEach(unsubscribe => unsubscribe())
}

// 订阅身份和作业仓，不把同仓心跳轮换的票据当成换人。
export function useStockcheckScope() {
  // 临时失票时重新核验回执可见性，不把票据状态放进草稿的 key。
  useSyncExternalStore(subscribeDeviceBinding, () => Boolean(getDeviceSession()), () => false)
  return useSyncExternalStore(subscribeScope, readScope, readScope)
}

export interface ScannedContainer {
  containerId?: number
  barcode: string
  individual: boolean
  isLooseBox: boolean
  locationCode?: string | null
  scannedLocationCode?: string | null
  bookQty: number | null
  countedQty: number
  countedQtyText: string
}

export interface LocationScannedContainer extends ScannedContainer {
  productId: number
  productCode: string
  productName: string
  unit: string
  expectedLocationId: number | null
  expectedLocationCode: string | null
  locationMismatch: boolean
  outOfScope: boolean
}

function restoreScan(scan: ScanCheckItem['scans'][number]): ScannedContainer {
  return {
    containerId: scan.containerId,
    barcode: scan.barcode,
    individual: scan.individual,
    isLooseBox: scan.containerKind === 'plastic_box' || /^B/i.test(scan.barcode),
    locationCode: scan.locationCode ?? null,
    scannedLocationCode: scan.scannedLocationCode ?? (scan.scannedLocationId ? `#${scan.scannedLocationId}` : scan.locationCode),
    bookQty: scan.containerBookQty ?? null,
    countedQty: scan.countedQty,
    countedQtyText: String(scan.countedQty),
  }
}

function restoreLocation(loc: ScanCheckScopeLocation, items: ScanCheckItem[]) {
  const rows: LocationScannedContainer[] = []
  for (const item of items) {
    for (const scan of item.scans ?? []) {
      if ((scan.scannedLocationId ?? scan.containerLocationId) !== loc.id) continue
      rows.push({
        ...restoreScan(scan),
        locationCode: loc.code,
        scannedLocationCode: loc.code,
        expectedLocationId: scan.expectedLocationId ?? scan.containerLocationId ?? null,
        expectedLocationCode: scan.expectedLocationCode ?? scan.locationCode ?? null,
        locationMismatch: Boolean(scan.locationMismatch),
        outOfScope: false,
        productId: item.productId,
        productCode: item.productCode,
        productName: item.productName,
        unit: item.unit,
      })
    }
  }
  return rows
}

function itemSnapshot(item: ScanCheckItem) {
  return { mode: 'item' as const, item, rows: item.scans.map(restoreScan), version: item.formalVersion ?? 'empty' }
}

function locationSnapshot(location: ScanCheckScopeLocation, items: ScanCheckItem[], emptyLocationVersion?: string) {
  return {
    mode: 'location' as const, location, rows: restoreLocation(location, items),
    version: location.formalVersion ?? emptyLocationVersion ?? 'empty', versions: scanVersions(items),
  }
}

type Snapshot = ReturnType<typeof itemSnapshot> | ReturnType<typeof locationSnapshot>
type Difference = { barcode: string; submitted: string; local: string; note?: string }
export type StockcheckConflictState =
  | { state: 'loading' | 'failed' }
  | { state: 'ready'; differences: Difference[]; resolve: (keepLocal: boolean) => void }

function byBarcode<T extends ScannedContainer>(rows: T[]) {
  return new Map(rows.map(row => [row.barcode.toUpperCase(), row]))
}

// 两种提交都是整组替换。保留本机只覆盖实际编辑或移除的行，未动过的行采用同事的修改，新增行排在本机扫码之后。
function reconcile<T extends ScannedContainer>(original: T[], local: T[], latest: T[], otherLocations = new Map<string, ScannedContainer>(), missingLabel?: (row: T) => string) {
  const base = byBarcode(original)
  const draft = byBarcode(local)
  const saved = byBarcode(latest)
  const merged: T[] = []
  const differences: Difference[] = []
  for (const code of new Set([...draft.keys(), ...saved.keys()])) {
    const mine = draft.get(code)
    const current = saved.get(code)
    const remote = current ?? otherLocations.get(code)
    const untouched = mine === base.get(code)
    if (untouched) {
      if (current) merged.push(current)
    } else if (mine) {
      merged.push(current ? { ...current, countedQty: mine.countedQty, countedQtyText: mine.countedQtyText } : mine)
    }
    const place = mine?.scannedLocationCode ?? mine?.locationCode
    const submittedPlace = remote?.scannedLocationCode ?? remote?.locationCode
    if (mine && current && mine.countedQty === current.countedQty && place === submittedPlace) continue
    differences.push({
      barcode: mine?.barcode ?? current!.barcode,
      submitted: remote
        ? remote.countedQtyText + (submittedPlace ? `（${submittedPlace}）` : '')
        : mine && missingLabel ? missingLabel(mine) : '未扫',
      local: mine ? mine.countedQtyText + (place ? `（${place}）` : '') : '未扫',
      note: untouched ? '沿用已提交记录' : !mine ? '继续本机将移除' : otherLocations.has(code) ? '继续本机将改到本位' : undefined,
    })
  }
  return { merged, differences }
}

type RecentSurplusReceipt = Pick<RegisterSurplusResult, 'itemId' | 'locationId' | 'printJobId' | 'barcode'> & { id: number }

export function isSurplusPrintJobId(id: number | null): id is number {
  return id != null && Number.isSafeInteger(id) && id > 0
}

interface DraftOptions {
  checkId: number
  scope: string
  detail?: ScanCheckDetail
  canUpdateCheck: boolean
  refetch: () => Promise<{ data?: ScanCheckDetail; isError: boolean }>
  feedback: ReturnType<typeof usePdaFeedback>
}

export function useStockcheckDraft({ checkId, scope, detail, canUpdateCheck, refetch, feedback }: DraftOptions) {
  const { err, warn, ok, clear } = feedback
  const [opened, setOpened] = useState<Snapshot | null>(null)
  const [itemRows, setScanned] = useState<ScannedContainer[]>([])
  const [locationRows, setLocScanned] = useState<LocationScannedContainer[]>([])
  const [conflict, setConflict] = useState<StockcheckConflictState | null>(null)
  const activeItem = opened?.mode === 'item' ? opened.item : null
  const activeLocation = opened?.mode === 'location' ? opened.location : null
  const liveActiveItem = activeItem ? detail?.items.find(i => i.id === activeItem.id) ?? activeItem : null

  // 同一行退出后重进也算新草稿。丢弃前一次扫码、提交或冲突读取的迟到结果。
  const submitted = useRef<{ draft: Snapshot; requestKey: string } | null>(null)
  const closeDraft = useCallback(() => {
    submitted.current = null
    setConflict(null)
    setOpened(null)
    setScanned([])
    setLocScanned([])
  }, [])

  const phase = detail && detail.status !== 1 ? `readonly-${detail.status}-${detail.reviewVersion ?? ''}` : 'counting'
  const view = useMemo(() => ({ opened, phase }), [opened, phase])
  const current = useRef<typeof view | null>(null)
  useLayoutEffect(() => {
    const previous = current.current
    current.current = view
    if (previous && previous.phase !== view.phase) {
      closeDraft()
      clear?.()
    }
  }, [view, closeDraft, clear])
  useLayoutEffect(() => () => { current.current = null }, [])
  const isCurrent = useCallback(() => current.current === view && readScope() === scope, [view, scope])
  const assertDraftCurrent = useCallback(() => {
    // 首发拿锁、重试查回执期间都可能送审。此处在调用接口前明确拒绝，重试仍保留原未决键。
    if (!isCurrent()) throw Object.assign(Error('盘点状态已变化，本次未发送'), { status: 409 })
  }, [isCurrent])

  const scanned = useMemo(
    () => !canUpdateCheck && liveActiveItem ? liveActiveItem.scans.map(restoreScan) : itemRows,
    [canUpdateCheck, liveActiveItem, itemRows],
  )
  const locScanned = useMemo(
    () => !canUpdateCheck && activeLocation && detail ? restoreLocation(activeLocation, detail.items) : locationRows,
    [canUpdateCheck, activeLocation, detail, locationRows],
  )

  const locSaveAction = useCriticalPdaAction<SaveLocationScansResult>({
    action: `stockcheck.loc-scan.${checkId}`,
    requestAction: 'stockcheck.loc-scan',
    requireBoundWarehouse: true,
    label: `库位盘点 ${detail?.checkNo || ''}`,
    onConfirmed: (data, { requestKey }) => {
      if (!isCurrent()) return
      const msg = data.mismatchCount > 0
        ? `库位 ${data.locationCode} 已提交 ${data.savedCount} 个条码（发现 ${data.mismatchCount} 个串位货）`
        : `库位 ${data.locationCode} 已提交 ${data.savedCount} 个条码`
      if (data.mismatchCount > 0) warn?.(msg)
      else ok(msg)
      if (activeLocation?.id === data.locationId && submitted.current?.draft === opened && submitted.current.requestKey === requestKey) closeDraft()
      void refetch()
    },
    retryExecutor: !canUpdateCheck ? undefined : (record, requestKey, config) => {
      assertDraftCurrent()
      const locationId = Number(record.metadata?.locationId)
      const body = record.metadata?.requestBody as { scans: { barcode: string; countedQty?: number }[] } | undefined
      const expectedFormalVersion = (record.metadata?.expectedFormalVersion as string | null | undefined) ?? null
      if (!locationId || record.metadata?.checkId !== checkId || !body || !Array.isArray(body.scans)) {
        throw Error('原库位盘点内容不完整，请只查询并核对原操作')
      }
      return saveCheckLocationScansApi(checkId, locationId, body.scans, requestKey, config, expectedFormalVersion)
    },
  })

  const saveAction = useCriticalPdaAction<{ itemId: number; scannedContainers: number; actualQty: number; bookQty: number; diffQty: number }>({
    action: `stockcheck.scan.${checkId}`,
    requestAction: 'stockcheck.scan',
    requireBoundWarehouse: true,
    label: `扫码盘点 ${detail?.checkNo || ''}`,
    onConfirmed: (data, { requestKey }) => {
      if (!isCurrent()) return
      ok(`已记录 ${data.scannedContainers} 个条码、实盘 ${data.actualQty}（账面 ${data.bookQty}，差异 ${data.diffQty > 0 ? '+' : ''}${data.diffQty}）`)
      if (activeItem?.id === data.itemId && submitted.current?.draft === opened && submitted.current.requestKey === requestKey) closeDraft()
      void refetch()
    },
    retryExecutor: !canUpdateCheck ? undefined : (record, requestKey, config) => {
      assertDraftCurrent()
      const itemId = Number(record.metadata?.itemId)
      const body = record.metadata?.requestBody as { scans: { barcode: string; countedQty?: number }[] } | undefined
      const expectedFormalVersion = (record.metadata?.expectedFormalVersion as string | null | undefined) ?? null
      if (!itemId || record.metadata?.checkId !== checkId || !body || !Array.isArray(body.scans)) throw Error('原盘点内容不完整，请只查询并核对原操作')
      return saveCheckItemScansApi(checkId, itemId, body.scans, requestKey, config, expectedFormalVersion)
    },
  })

  // 回执先到时只借用原任务号和条码，不猜实盘量。正式行出现后以它的复扫状态和任务号为准。
  const [verifiedSurplus, setVerifiedSurplus] = useState<RecentSurplusReceipt[]>([])
  const recentSurplusReceipts = useMemo(() => {
    if (!verifiedSurplus.length) return verifiedSurplus
    const loaded = new Set(detail?.items.flatMap(item => (item.surplusEntries ?? []).map(entry => entry.id)))
    return verifiedSurplus.filter(entry => !loaded.has(entry.id))
  }, [detail?.items, verifiedSurplus])
  const surplusAction = useCriticalPdaAction<RegisterSurplusResult>({
    action: `stockcheck.surplus.${checkId}`,
    requireBoundWarehouse: true,
    label: `登记盘盈 ${detail?.checkNo || ''}`,
    onConfirmed: data => {
      if (!isCurrent()) return
      const { itemId, locationId, printJobId, surplusId: id, barcode } = data
      setVerifiedSurplus(prev => prev.some(entry => entry.id === id)
        ? prev : [...prev, { id, itemId, locationId, printJobId, barcode }])
      const unit = detail?.items.find(item => item.id === itemId)?.unit ?? ''
      const next = isSurplusPrintJobId(printJobId) ? '打印贴标后请复扫确认' : '未返回有效打印任务号'
      ok(`已登记盘盈新条码 ${data.barcode}（${formatQty(data.qty)}${unit} · ${data.locationCode}），${next}`)
      void refetch()
    },
    retryExecutor: !canUpdateCheck || detail?.supportsSurplusReceipts !== true ? undefined : async (record, requestKey, config) => {
      const itemId = Number(record.metadata?.itemId)
      const body = record.metadata?.requestBody as RegisterSurplusBody | undefined
      if (!itemId || record.metadata?.checkId !== checkId || !body?.locationId || !body.qty) throw Error('原盘盈内容不完整，请只查询并核对原操作')
      // 旧版服务端会忽略请求键。即使仍停留在新版页面，查无回执后也要重新核实服务端能安全重试。
      const { data: fresh, isError } = await refetch()
      if (!isCurrent() || isError || fresh?.id !== checkId || fresh.status !== 1
        || fresh.warehouseId !== record.deviceWarehouseId || fresh.supportsSurplusReceipts !== true) {
        throw Error('无法确认当前盘点单支持重试，请保留原记录并核对')
      }
      return registerCheckSurplusApi(checkId, itemId, body, requestKey, config)
    },
  })

  // run 在获取浏览器锁、计算正文指纹、预留回执后才进入 submitting。点击提交起即冻结本次清单。
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)
  const isSaving = useCallback(() => savingRef.current, [])
  // 两种录入写的是同一批正式记录。任一结果未明时，不再开启其他写入或推进审批。
  const writeBlocked = saving || Boolean(conflict) || [saveAction, locSaveAction, surplusAction].some(action =>
    action.submitBlocked || action.confirming || action.phase === 'submitting')
  const editable = useRef(false)
  useLayoutEffect(() => { editable.current = canUpdateCheck && !writeBlocked }, [canUpdateCheck, writeBlocked])
  const canWrite = useCallback(() => isCurrent() && editable.current && !savingRef.current, [isCurrent])

  const openItem = useCallback((item: ScanCheckItem) => {
    const snapshot = itemSnapshot(item)
    setOpened(snapshot)
    setScanned(snapshot.rows)
  }, [])

  const openLocation = useCallback((location: ScanCheckScopeLocation) => {
    const snapshot = locationSnapshot(location, detail?.items ?? [], detail?.emptyLocationVersion)
    setOpened(snapshot)
    setLocScanned(snapshot.rows)
  }, [detail?.items, detail?.emptyLocationVersion])

  const readConflict = useCallback(async () => {
    if (!opened || !isCurrent()) return
    setConflict({ state: 'loading' })
    const result = await refetch().catch(() => null)
    if (!isCurrent()) return
    const fresh = result?.data
    if (!fresh || result.isError || fresh.id !== checkId || fresh.warehouseId !== detail?.warehouseId) {
      setConflict({ state: 'failed' })
      return
    }
    // 核对区冻结这次读取的正式版本。随后轮询即使又有新值，也只能再次触发冲突。
    if (opened.mode === 'item') {
      const item = fresh.items.find(i => i.id === opened.item.id && i.productId === opened.item.productId)
      if (!item) { setConflict({ state: 'failed' }); return }
      const next = itemSnapshot(item)
      const { merged, differences } = reconcile(opened.rows, itemRows, next.rows)
      if (item.actualQty === 0 && !next.rows.length) {
        differences.unshift({ barcode: item.productCode, submitted: '整品已盘零', local: `${itemRows.length} 个条码` })
      }
      setConflict({ state: 'ready', differences, resolve: keepLocal => {
        if (!isCurrent()) return
        setOpened(next)
        setScanned(keepLocal ? merged : next.rows)
        setConflict(null)
      } })
    } else {
      const location = fresh.scopeLocations?.find(loc => loc.id === opened.location.id)
        ?? { ...opened.location, formalVersion: fresh.emptyLocationVersion, expectedContainers: [] }
      const next = locationSnapshot(location, fresh.items, fresh.emptyLocationVersion)
      const otherLocations = byBarcode(fresh.items.flatMap(item => item.scans
        .filter(scan => (scan.scannedLocationId ?? scan.containerLocationId) !== location.id)
        .map(restoreScan)))
      const { merged, differences } = reconcile(opened.rows, locationRows, next.rows, otherLocations, row => {
        if (next.versions.countedZero.has(row.productId)) return '整品已盘零'
        return expectedScanVersion(next.versions, row) === 'zero' ? '原箱已盘零' : '未扫'
      })
      setConflict({ state: 'ready', differences, resolve: keepLocal => {
        if (!isCurrent()) return
        setOpened(next)
        setLocScanned(keepLocal ? merged : next.rows)
        setConflict(null)
      } })
    }
  }, [opened, isCurrent, refetch, checkId, detail?.warehouseId, itemRows, locationRows])

  const saveDraft = useCallback(async () => {
    if (!opened || !canWrite()) return
    savingRef.current = true
    setSaving(true)
    const action = opened.mode === 'item' ? saveAction : locSaveAction
    const expectedFormalVersion = opened.version
    try {
      if (opened.mode === 'item') {
        const { item } = opened
        const requestBody = { scans: itemRows.map(row => row.individual
          ? { barcode: row.barcode }
          : { barcode: row.barcode, countedQty: roundQuantity(Number(row.countedQtyText.trim())) }) }
        await saveAction.run(
          (requestKey, config, metadata) => {
            assertDraftCurrent()
            submitted.current = { draft: opened, requestKey }
            return saveCheckItemScansApi(
              checkId, Number(metadata!.itemId), (metadata!.requestBody as typeof requestBody).scans,
              requestKey, config, (metadata!.expectedFormalVersion as string | null | undefined) ?? null,
            )
          },
          { checkId, itemId: item.id, productName: item.productName, requestBody, expectedFormalVersion },
        )
      } else {
        const { location } = opened
        const requestBody = { scans: locationRows.filter(row => !row.outOfScope).map(row => ({
          barcode: row.barcode,
          expectedScanVersion: expectedScanVersion(opened.versions, row),
          ...(!row.individual && { countedQty: roundQuantity(Number(row.countedQtyText.trim())) }),
        })) }
        await locSaveAction.run(
          (requestKey, config, metadata) => {
            assertDraftCurrent()
            submitted.current = { draft: opened, requestKey }
            return saveCheckLocationScansApi(
              checkId, Number(metadata!.locationId), (metadata!.requestBody as typeof requestBody).scans,
              requestKey, config, (metadata!.expectedFormalVersion as string | null | undefined) ?? null,
            )
          },
          { checkId, locationId: location.id, locationCode: location.code, requestBody, expectedFormalVersion },
        )
      }
    } catch (e: unknown) {
      if (!isCurrent()) return
      const { code, message } = e as { code?: string; message?: string }
      if (code === 'FORMAL_SCANS_CHANGED' || code === 'FORMAL_VERSION_REQUIRED') {
        action.clearError?.()
        clear?.()
        void readConflict()
      } else {
        err(formatPdaErrorMessage(message, opened.mode === 'item' ? '记录失败，请重试' : '库位盘点提交失败，请重试'))
      }
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }, [canWrite, opened, isCurrent, assertDraftCurrent, saveAction, locSaveAction, err, itemRows, checkId, locationRows, clear, readConflict])

  return {
    phase, assertDraftCurrent, activeItem, liveActiveItem, activeLocation, openItem, openLocation, closeDraft,
    scanned, setScanned, locScanned, setLocScanned, isCurrent, saveDraft,
    saveAction, locSaveAction, surplusAction, recentSurplusReceipts, conflict, readConflict, writeBlocked, canWrite, isSaving,
  }
}
