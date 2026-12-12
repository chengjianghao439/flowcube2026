/**
 * PDA 扫码盘点。商品和库位按完整清单提交，提交前保留打开时的正式版本。
 * 整件预填账面量，散件盒必须手输，单件扫码计 1。盘点提交、审批、落账均在 PDA 按权限分别执行。
 */
import { useState, useCallback, useEffect, useMemo, useRef } from 'react'
import { AlertTriangle, ChevronDown, ChevronUp, CircleCheck, MapPin, Plus, ScanSearch, Trash2 } from 'lucide-react'
import { useParams, useNavigate } from 'react-router-dom'
import { useQuery, type UseQueryResult } from '@tanstack/react-query'
import PdaHeader, { PdaRefreshButton } from '@/components/pda/PdaHeader'
import PdaCard from '@/components/pda/PdaCard'
import PdaTaskListCard from '@/components/pda/PdaTaskListCard'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaDialog from '@/components/pda/PdaDialog'
import PdaSegmentedControl from '@/components/pda/PdaSegmentedControl'
import PdaScanner, { type PdaScanOutcome } from '@/components/pda/PdaScanner'
import PdaFlash from '@/components/pda/PdaFlash'
import PdaManualPrintButton from '@/components/pda/PdaManualPrintButton'
import PdaCriticalActionNotice from '@/components/pda/PdaCriticalActionNotice'
import { PdaEmptyCard, PdaListSkeleton, PdaLoading, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { PdaTaskState } from '@/components/pda/PdaTaskState'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import { usePdaWriteAccess } from '@/hooks/usePdaWriteAccess'
import { PERMISSIONS } from '@/lib/permission-codes'
import { getDeviceSession } from '@/lib/pdaDeviceBinding'
import {
  getPendingScanChecksApi,
  getScanCheckItemsApi,
  registerCheckSurplusApi,
  confirmCheckSurplusBarcodeApi,
  requestCheckApprovalApi,
  approveCheckDiffApi,
  rejectCheckDiffApi,
  refreshCheckItemApi,
  cancelCheckApi,
  submitCheckApi,
} from '@/api/stockcheck'
import { getContainerByBarcodeApi } from '@/api/inventory'
import { getLocationByCodeApi } from '@/api/locations'
import type { PendingScanCheck, ScanCheckDetail, ScanCheckItem, ScanCheckScopeLocation } from '@/types/stockcheck'
import { SURPLUS_REQUEST_VERSION } from '@/types/stockcheck'
import { isComposingKey, pdaQuantityInput } from '@/lib/pdaInput'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import { formatPdaActionError } from '@/utils/displayFormatters'
import { useProductQtyPolicies } from '@/hooks/useProductQtyPolicies'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { qty as formatQty } from '@/lib/format'
import { quantityInputError, roundQuantity } from '@/lib/qtyStep'
import StockcheckConflict from './StockcheckConflict'
import StockcheckDecision from './StockcheckDecision'
import { useStockcheckDraft, useStockcheckScope, type ScannedContainer, type LocationScannedContainer } from './useStockcheckDraft'

interface PendingLooseBoxPrompt {
  barcode: string
  locationCode: string | null
  bookQty: number | null
  productId?: number
  productName?: string
  unit?: string
}

function inScope(detail: ScanCheckDetail | undefined, locationId?: number | null) {
  return detail?.scopeType !== 'location' || detail.scopeLocations?.some(loc => loc.id === locationId)
}

const lockNotice = '有条码被拣货占用，请待解除后刷新并重新核对。'
const maxSurplusQty = 9999999999.99

function checkTypeMeta(c: PendingScanCheck): { label: string; tone: 'warning' | 'info' | 'draft' } {
  if (c.sourceType === 'shortage_review') return { label: '异常抽盘', tone: 'warning' }
  if (c.scopeType === 'location') return { label: c.scopeValue ? `按库位·${c.scopeValue}` : '按库位抽盘', tone: 'info' }
  if (c.checkType === 2) return { label: c.scopeValue ? `分批·${c.scopeValue}类` : '分批盘点', tone: 'info' }
  return { label: '全盘', tone: 'draft' }
}

function CheckListCard({ c, canAct, onOpen }: { c: PendingScanCheck; canAct: boolean; onOpen: () => void }) {
  const awaitingApproval = Number(c.status) === 4
  const isApprovedForExec = Number(c.status) === 5
  const allScanned = c.itemCount > 0 && c.pendingCount === 0
  const doneCount = Math.max(0, c.itemCount - c.pendingCount)
  const pct = c.itemCount > 0 ? Math.min(100, Math.round((doneCount / c.itemCount) * 100)) : 0
  const typeMeta = checkTypeMeta(c)

  return (
    <PdaTaskListCard
      code={c.checkNo}
      badges={
        <>
          <SoftStatusLabel label={typeMeta.label} tone={typeMeta.tone} className="shrink-0" />
          {awaitingApproval && <SoftStatusLabel label="待审批" tone="warning" className="shrink-0" />}
          {isApprovedForExec && <SoftStatusLabel label="待落账" tone="success" className="shrink-0" />}
        </>
      }
      actionLabel={!canAct ? '查看进度 →' : awaitingApproval ? '去审批 →' : isApprovedForExec ? '执行落账 →' : (c.itemCount > 0 ? (allScanned ? '提交审批 →' : '去盘点 →') : undefined)}
      meta={[c.warehouseName, c.operatorName ? `经办人 ${c.operatorName}` : null].filter(Boolean).join(' · ')}
      remark={c.remark}
      notice={c.itemCount === 0 ? (
        <div className="rounded-lg bg-warning/10 px-2.5 py-1.5 text-xs font-medium text-warning-ink">
          无盘点明细 · 请取消后由电脑重新下发
        </div>
      ) : undefined}
      progress={c.itemCount > 0 ? {
        summary: `已盘 ${doneCount} / ${c.itemCount} 种${c.totalBookQty != null ? ` · 账面 ${formatQty(c.totalBookQty)}` : ''}`,
        trailing: awaitingApproval ? '待审批' : isApprovedForExec ? '已审批 · 待落账' : (allScanned ? '已扫完 · 待提交审批' : `待盘 ${c.pendingCount} 种`),
        trailingTone: isApprovedForExec || allScanned ? 'success' : 'warning',
        pct,
        barTone: isApprovedForExec || allScanned ? 'success' : 'primary',
      } : null}
      time={c.createdAt}
      onClick={onOpen}
    />
  )
}

// ── 待盘点单列表 ──
function CheckList({ scope }: { scope: string }) {
  const canUpdateCheck = usePdaWriteAccess(PERMISSIONS.STOCKCHECK_UPDATE)
  const canSubmitCheck = usePdaWriteAccess(PERMISSIONS.STOCKCHECK_SUBMIT)
  const navigate = useNavigate()
  const isOnline = useNetworkStatus() === 'online'
  const canApproveCheck = usePdaWriteAccess(PERMISSIONS.STOCKCHECK_APPROVE)
  const { data, isLoading, isFetching, isError, refetch } = useQuery({
    queryKey: ['pda-stockcheck-pending', scope],
    // 重进列表必须立刻取最新数据（2026-09-17 验收 ISSUE-017：新派发单据长时间看不到）
    refetchOnMount: 'always',
    queryFn: () => getPendingScanChecksApi().then(r => r ?? []),
    refetchInterval: isOnline ? 15_000 : false,
  })
  const list: PendingScanCheck[] = data ?? []
  function canAct(check: PendingScanCheck) {
    if (check.status === 4) return canApproveCheck
    if (check.status === 5) return canSubmitCheck
    return canUpdateCheck
  }
  return (
    <div className="flex min-h-screen flex-col bg-background">
      <PdaHeader
        title="扫码盘点"
        onBack={() => navigate('/pda')}
        right={<PdaRefreshButton loading={isFetching} onRefresh={() => refetch()} />}
      />
      <div className="max-w-md mx-auto flex-1 space-y-3 overflow-y-auto px-4 py-4 pb-[max(1.5rem,var(--pda-padding-bottom,0px))] w-full">
        {isLoading && <PdaListSkeleton />}
        {isError && <PdaQueryError onRetry={() => { void refetch() }} />}
        {!isLoading && !isError && list.length === 0 && (
          <PdaEmptyCard
            icon={<ScanSearch className="h-12 w-12 text-muted-foreground" />}
            title="暂无进行中的盘点单"
            description="电脑下发盘点任务后，可在这里查看。"
          />
        )}
        {!isLoading && !isError && list.length > 0 && (
          <div className="space-y-2.5">
            <p className="text-xs text-muted-foreground tabular-nums">{list.length} 张盘点单</p>
            {list.map(c => (
              <CheckListCard key={c.id} c={c} canAct={canAct(c)} onOpen={() => navigate(`/pda/stockcheck/${c.id}`)} />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

// ── 单盘点单作业：选商品 → 逐只扫容器码 → 提交该商品 ──
function CheckWork({ checkId, scope }: { checkId: number; scope: string }) {
  const navigate = useNavigate()
  const isOnline = useNetworkStatus() === 'online'
  const query = useQuery({
    queryKey: ['pda-stockcheck', checkId, scope],
    queryFn: () => getScanCheckItemsApi(checkId),
    refetchOnMount: 'always',
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    refetchInterval: isOnline ? 15_000 : false,
  })

  // 撤权或返回错单时卸载作业区，避免权限恢复后重现旧草稿。临时断网仍保留原请求和本机输入。
  const status = (query.error as { status?: number } | null)?.status
  const warehouseId = getDeviceSession()?.warehouseId
  if ((query.isError && (status === 401 || status === 403 || status === 404))
    || (query.data && (query.data.id !== checkId || (warehouseId != null && query.data.warehouseId !== warehouseId)))) {
    return (
      <div className="min-h-screen bg-background">
        <PdaHeader title="扫码盘点" onBack={() => navigate('/pda/stockcheck')} />
        <div className="mx-auto max-w-md p-4"><PdaQueryError onRetry={() => { void query.refetch() }} /></div>
      </div>
    )
  }
  return <CheckWorkView checkId={checkId} scope={scope} query={query} />
}

function CheckWorkView({ checkId, scope, query }: { checkId: number; scope: string; query: UseQueryResult<ScanCheckDetail> }) {
  const { data: detail, isError, refetch } = query
  const hasUpdateAccess = usePdaWriteAccess(PERMISSIONS.STOCKCHECK_UPDATE)
  const canUpdateCheck = hasUpdateAccess && detail?.status === 1
  const feedback = usePdaFeedback()
  const draft = useStockcheckDraft({
    checkId, scope, detail, refetch, feedback,
    // 未读到详情的错误页沿用原键恢复。已知非进行中时只查回执，禁止重发。
    canUpdateCheck: canUpdateCheck || (hasUpdateAccess && !detail && isError),
  })
  // 送审或驳回只重建录入区。保留同一单据的原请求，避免把迟到的明确拒绝变成未决。
  return <CheckWorkForm key={draft.phase} checkId={checkId} query={query} canUpdateCheck={canUpdateCheck} feedback={feedback} draft={draft} />
}

function CheckWorkForm({ checkId, query, canUpdateCheck, feedback, draft }: {
  checkId: number
  query: UseQueryResult<ScanCheckDetail>
  canUpdateCheck: boolean
  feedback: ReturnType<typeof usePdaFeedback>
  draft: ReturnType<typeof useStockcheckDraft>
}) {
  const navigate = useNavigate()
  const { data: detail, isLoading, isFetching, isError, error, refetch } = query
  const canSubmitCheck = usePdaWriteAccess(PERMISSIONS.STOCKCHECK_SUBMIT)
  const canApproveCheck = usePdaWriteAccess(PERMISSIONS.STOCKCHECK_APPROVE) && detail?.status === 4
  const canCancelCheck = usePdaWriteAccess(PERMISSIONS.STOCKCHECK_CANCEL)
  const { flash, ok, err, warn } = feedback
  const [workMode, setWorkMode] = useState<'item' | 'location'>('item')
  const modeInitializedRef = useRef(false)
  const {
    activeItem, liveActiveItem, activeLocation, openItem, openLocation, closeDraft,
    scanned, setScanned, locScanned, setLocScanned, isCurrent, assertDraftCurrent, saveDraft,
    saveAction, locSaveAction, surplusAction, recentSurplusPrints, conflict, readConflict, writeBlocked, canWrite, isSaving,
  } = draft
  const entryBlocked = canUpdateCheck && writeBlocked
  const [locZeroConfirmOpen, setLocZeroConfirmOpen] = useState(false)
  const [leaveLocConfirmOpen, setLeaveLocConfirmOpen] = useState(false)
  const [locChecking, setLocChecking] = useState(false)
  const [pendingLocLooseBox, setPendingLocLooseBox] = useState<PendingLooseBoxPrompt | null>(null)
  const [locLooseBoxQtyInput, setLocLooseBoxQtyInput] = useState('')
  const [locLooseBoxQtyError, setLocLooseBoxQtyError] = useState<string | null>(null)
  const [surplusDialogOpen, setSurplusDialogOpen] = useState(false)
  // 「只能整数」的商品把实盘数量框的 step 切成 1（迁移 254）
  const activeProductIds = useMemo(() => {
    const ids: Array<number | undefined> = [activeItem?.productId, pendingLocLooseBox?.productId]
    for (const s of locScanned) ids.push(s.productId)
    // 按库位可以先登记盘盈，再扫原箱。选择器中的商品不一定在已扫清单中。
    if (surplusDialogOpen && activeLocation) {
      for (const item of detail?.items ?? []) ids.push(item.productId)
    }
    return ids
  }, [activeItem?.productId, locScanned, pendingLocLooseBox?.productId, surplusDialogOpen, activeLocation, detail?.items])
  const allowDecimalOf = useProductQtyPolicies(activeProductIds)
  const [checking, setChecking] = useState(false)
  const [zeroSubmitConfirmOpen, setZeroSubmitConfirmOpen] = useState(false)
  const [leaveItemConfirmOpen, setLeaveItemConfirmOpen] = useState(false)
  const [pendingLooseBox, setPendingLooseBox] = useState<PendingLooseBoxPrompt | null>(null)
  const [looseBoxQtyInput, setLooseBoxQtyInput] = useState('')
  const [looseBoxQtyError, setLooseBoxQtyError] = useState<string | null>(null)
  const [doneItemsOpen, setDoneItemsOpen] = useState(false)
  const [lifecycleBusy, setLifecycleBusy] = useState(false)
  const [surplusTargetItemId, setSurplusTargetItemId] = useState<number | null>(null)
  const [surplusLocation, setSurplusLocation] = useState<{ id: number; code: string } | null>(null)
  const [surplusLocationLocked, setSurplusLocationLocked] = useState(false)
  const [surplusLocInput, setSurplusLocInput] = useState('')
  const [surplusQtyInput, setSurplusQtyInput] = useState('')
  const [surplusRemark, setSurplusRemark] = useState('')
  const [surplusBusy, setSurplusBusy] = useState(false)
  const [surplusError, setSurplusError] = useState<string | null>(null)
  const submittingSurplus = useRef(false)

  useEffect(() => {
    if (!detail || modeInitializedRef.current) return
    modeInitializedRef.current = true
    if (detail.scopeType === 'location') {
      setWorkMode('location')
    }
  }, [detail])

  const removeItemScannedBox = useCallback((s: ScannedContainer) => {
    if (!activeItem || !canWrite()) return
    setScanned(prev => prev.filter(x => x.barcode !== s.barcode))
  }, [activeItem, canWrite, setScanned])

  const removeLocScannedBox = useCallback((s: LocationScannedContainer) => {
    if (!activeLocation || !canWrite()) return
    setLocScanned(prev => prev.filter(x => x.barcode !== s.barcode))
  }, [activeLocation, canWrite, setLocScanned])

  // 扫到容器码：先优先匹配待复扫的盘盈新条码；否则查在库容器——个体直接计 1；整件预填账面剩余、现场可改；散件盒必须现场清点并手动输入实盘数（绝不预填账面数）
  const addContainer = useCallback(async (raw: string): Promise<PdaScanOutcome> => {
    const bc = raw.trim()
    if (!canWrite() || !bc || !liveActiveItem || checking || pendingLooseBox) return 'ignored'
    const pendingSurplus = (liveActiveItem.surplusEntries ?? []).find(
      s => !s.labelConfirmedAt && s.barcode.toUpperCase() === bc.toUpperCase(),
    )
    if (pendingSurplus) {
      setChecking(true)
      try {
        await confirmCheckSurplusBarcodeApi(checkId, pendingSurplus.id, bc)
        if (!isCurrent()) return 'ignored'
        ok(`盘盈新条码 ${pendingSurplus.barcode} 已复扫确认`)
        await refetch()
        return 'accepted'
      } catch (e: unknown) {
        if (!isCurrent()) return 'ignored'
        err(formatPdaActionError(e, '复扫盘盈新条码失败'))
        return 'rejected'
      } finally {
        if (isCurrent()) setChecking(false)
      }
    }
    if (scanned.some(s => s.barcode.toUpperCase() === bc.toUpperCase())) {
      err(`条码 ${bc} 已扫过`)
      return 'rejected'
    }
    setChecking(true)
    try {
      const d = await getContainerByBarcodeApi(bc, { skipGlobalError: true })
      if (!canWrite()) return 'ignored'
      if (detail?.warehouseId != null && d.warehouseId != null && Number(d.warehouseId) !== Number(detail.warehouseId)) {
        err(`条码 ${bc} 属于「${d.warehouseName || '其他仓库'}」，与当前盘点仓库「${detail.warehouseName}」不一致`)
        return 'rejected'
      }
      if (d.productId !== liveActiveItem.productId) {
        err(`条码 ${bc} 不是商品「${liveActiveItem.productName}」的库存条码`)
        return 'rejected'
      }
      if (!inScope(detail, d.locationId)) {
        err('该条码的账面库位不在本次抽盘范围内，请核对实物')
        return 'rejected'
      }
      if (d.containerStatus !== 'stored') {
        err(`${bc} 不是在库条码，不能盘点`)
        return 'rejected'
      }
      if (d.lockedByTaskId) {
        err(`${bc} 正在拣货占用中，不能录入盘点`)
        return 'rejected'
      }
      const isLooseBox = d.containerKind === 'plastic_box' || /^B/i.test(d.barcode)
      if (d.individual) {
        const entry: ScannedContainer = { containerId: d.containerId, barcode: d.barcode, individual: true, isLooseBox: false, locationCode: d.locationCode ?? null, bookQty: 1, countedQty: 1, countedQtyText: '1' }
        setScanned(prev => [...prev, entry])
        ok(`单件 ${d.barcode} 计 1（已扫 ${scanned.length + 1} 个）`)
      } else if (isLooseBox) {
        setScanned(prev => [...prev, { containerId: d.containerId, barcode: d.barcode, individual: false, isLooseBox: true, locationCode: d.locationCode ?? null, bookQty: d.remainingQty, countedQty: 0, countedQtyText: '' }])
        setPendingLooseBox({ barcode: d.barcode, locationCode: d.locationCode ?? null, bookQty: d.remainingQty })
        setLooseBoxQtyInput('')
        setLooseBoxQtyError(null)
        ok(`已扫散件盒 ${d.barcode}，请现场清点盒内数量并输入`)
      } else {
        const entry: ScannedContainer = { containerId: d.containerId, barcode: d.barcode, individual: false, isLooseBox: false, locationCode: d.locationCode ?? null, bookQty: d.remainingQty, countedQty: d.remainingQty, countedQtyText: String(d.remainingQty) }
        setScanned(prev => [...prev, entry])
        ok(`已扫 ${d.barcode}（账面 ${d.remainingQty}，请核对实物数量）`)
      }
      return 'accepted'
    } catch (e: unknown) {
      if (!isCurrent()) return 'ignored'
      err(formatPdaActionError(e, '条码查询失败'))
      return 'rejected'
    } finally {
      if (isCurrent()) setChecking(false)
    }
  }, [canWrite, checkId, checking, detail, err, isCurrent, liveActiveItem, ok, pendingLooseBox, refetch, scanned, setScanned])

  const requestLeaveActiveItem = useCallback(() => {
    if (!canUpdateCheck) { closeDraft(); return }
    if (isSaving() || saveAction.phase === 'submitting' || saveAction.confirming || Boolean(saveAction.pendingRecord)) {
      err(saveAction.blockedReason || '盘点正在提交或待确认，暂不能退出当前商品')
      return
    }
    if (scanned.length > 0) {
      setLeaveItemConfirmOpen(true)
      return
    }
    closeDraft()
  }, [canUpdateCheck, closeDraft, err, isSaving, saveAction.blockedReason, saveAction.confirming, saveAction.pendingRecord, saveAction.phase, scanned.length])

  const requestLeaveActiveLocation = useCallback(() => {
    if (!canUpdateCheck) { closeDraft(); return }
    if (isSaving() || locSaveAction.phase === 'submitting' || locSaveAction.confirming || Boolean(locSaveAction.pendingRecord)) {
      err(locSaveAction.blockedReason || '库位盘点正在提交或待确认，暂不能退出')
      return
    }
    if (locScanned.length > 0) {
      setLeaveLocConfirmOpen(true)
      return
    }
    setLocChecking(false)
    closeDraft()
  }, [canUpdateCheck, closeDraft, err, isSaving, locSaveAction.blockedReason, locSaveAction.confirming, locSaveAction.pendingRecord, locSaveAction.phase, locScanned.length])

  useEffect(() => {
    const onHardwareBack = (event: Event) => {
      if (surplusDialogOpen) {
        event.preventDefault()
        if (submittingSurplus.current) return
        setSurplusDialogOpen(false)
        setSurplusError(null)
        return
      }
      if (pendingLooseBox) {
        event.preventDefault()
        setPendingLooseBox(null)
        setLooseBoxQtyError(null)
        return
      }
      if (pendingLocLooseBox) {
        event.preventDefault()
        setPendingLocLooseBox(null)
        setLocLooseBoxQtyError(null)
        return
      }
      if (leaveItemConfirmOpen) {
        event.preventDefault()
        setLeaveItemConfirmOpen(false)
        return
      }
      if (leaveLocConfirmOpen) {
        event.preventDefault()
        setLeaveLocConfirmOpen(false)
        return
      }
      if (zeroSubmitConfirmOpen) {
        event.preventDefault()
        setZeroSubmitConfirmOpen(false)
        return
      }
      if (locZeroConfirmOpen) {
        event.preventDefault()
        setLocZeroConfirmOpen(false)
        return
      }
      if (activeItem) {
        event.preventDefault()
        requestLeaveActiveItem()
        return
      }
      if (activeLocation) {
        event.preventDefault()
        requestLeaveActiveLocation()
      }
    }
    window.addEventListener('pda:hardware-back', onHardwareBack)
    return () => window.removeEventListener('pda:hardware-back', onHardwareBack)
  }, [
    activeItem,
    activeLocation,
    leaveItemConfirmOpen,
    leaveLocConfirmOpen,
    locZeroConfirmOpen,
    pendingLocLooseBox,
    pendingLooseBox,
    requestLeaveActiveItem,
    requestLeaveActiveLocation,
    surplusDialogOpen,
    zeroSubmitConfirmOpen,
  ])

  const confirmLooseBoxQty = useCallback(() => {
    if (!pendingLooseBox || !activeItem) return
    const allowDecimal = allowDecimalOf(activeItem.productId)
    const raw = looseBoxQtyInput.trim()
    if (!raw) {
      setLooseBoxQtyError('请清点散件盒内的实物数量并输入（空盒请填 0）')
      return
    }
    const precisionErr = quantityInputError(raw, !allowDecimal)
    if (precisionErr) {
      setLooseBoxQtyError(precisionErr)
      return
    }
    const n = Number(raw)
    if (!Number.isFinite(n) || n < 0) {
      setLooseBoxQtyError('实盘数量不能为负数')
      return
    }
    if (!allowDecimal && !Number.isInteger(n)) {
      setLooseBoxQtyError('该商品只允许填写整数数量')
      return
    }
    if (pendingLooseBox.bookQty != null && n > pendingLooseBox.bookQty + 1e-9) {
      setLooseBoxQtyError(`实盘数量不能大于账面数 ${pendingLooseBox.bookQty}（若实物多于账面，请使用「登记盘盈建标」新建条码）`)
      return
    }
    const rounded = roundQuantity(n)
    setScanned(prev => prev.map(x => (
      x.barcode === pendingLooseBox.barcode
        ? { ...x, countedQty: rounded, countedQtyText: String(rounded) }
        : x
    )))
    ok(`散件盒 ${pendingLooseBox.barcode} 实盘已记为 ${formatQty(rounded)}${activeItem.unit ? ` ${activeItem.unit}` : ''}`)
    setPendingLooseBox(null)
    setLooseBoxQtyInput('')
    setLooseBoxQtyError(null)
  }, [activeItem, allowDecimalOf, looseBoxQtyInput, ok, pendingLooseBox, setScanned])

  const submit = useCallback(() => {
    if (!activeItem) return
    if (writeBlocked) { err(saveAction.blockedReason || '当前不可提交'); return }
    const allowDecimal = allowDecimalOf(activeItem.productId)
    for (const s of scanned) {
      if (s.individual) continue
      const raw = s.countedQtyText.trim()
      if (!raw) {
        if (s.isLooseBox) {
          setPendingLooseBox({ barcode: s.barcode, locationCode: s.locationCode ?? null, bookQty: s.bookQty })
          setLooseBoxQtyInput('')
          setLooseBoxQtyError('散件盒必须现场清点并输入实盘数量（空盒请填 0）')
          err(`散件盒 ${s.barcode} 尚未输入实盘数量，请先清点输入`)
        } else {
          err(`请填写 ${s.barcode} 的实盘数量（盘亏请显式填 0）`)
        }
        return
      }
      const precisionErr = quantityInputError(raw, !allowDecimal)
      if (precisionErr) { err(`${s.barcode} ${precisionErr}`); return }
      const n = Number(raw)
      if (!Number.isFinite(n) || n < 0) { err(`${s.barcode} 实盘数量不能为负数`); return }
      if (!allowDecimal && !Number.isInteger(n)) { err(`${s.barcode} 该商品只允许填写整数数量`); return }
      if (s.bookQty != null && n > s.bookQty + 1e-9) { err(`${s.barcode} 实盘数量不能大于账面数 ${s.bookQty}`); return }
    }
    void saveDraft()
  }, [activeItem, allowDecimalOf, scanned, writeBlocked, saveAction.blockedReason, err, saveDraft])

  const itemByProductId = useMemo(
    () => new Map((detail?.items ?? []).map((it) => [it.productId, it])),
    [detail?.items],
  )

  const openLocationScan = useCallback((loc: ScanCheckScopeLocation) => {
    if (entryBlocked) return
    openLocation(loc)
    setLocChecking(false)
    setPendingLocLooseBox(null)
    setLocLooseBoxQtyInput('')
    setLocLooseBoxQtyError(null)
  }, [openLocation, entryBlocked])

  const handleLocationCodeScan = useCallback(async (raw: string): Promise<PdaScanOutcome> => {
    const lookupCode = raw.trim()
    if (!canWrite() || !lookupCode || !detail || locChecking) return 'ignored'
    const directHit = (detail.scopeLocations ?? []).find(
      (l) => l.code.toUpperCase() === lookupCode.toUpperCase(),
    )
    if (directHit) {
      openLocationScan(directHit)
      ok(`已进入库位 ${directHit.code} 盘点`)
      return 'accepted'
    }
    setLocChecking(true)
    try {
      const loc = await getLocationByCodeApi(lookupCode, { skipGlobalError: true })
      if (!canWrite()) return 'ignored'
      if (!loc) {
        err(`未找到库位 ${lookupCode}，请核对库位条码`)
        return 'rejected'
      }
      if (loc.warehouseId != null && Number(loc.warehouseId) !== Number(detail.warehouseId)) {
        err(`库位 ${loc.code} 不属于当前盘点仓库「${detail.warehouseName}」`)
        return 'rejected'
      }
      const existing = (detail.scopeLocations ?? []).find((l) => l.id === loc.id)
      if (!existing && detail.scopeType === 'location') {
        err('该库位不在本次抽盘范围内，请核对所选库位')
        return 'rejected'
      }
      openLocationScan(existing ?? { id: loc.id, code: loc.code, name: null, expectedContainers: [] })
      ok(`已进入库位 ${loc.code} 盘点`)
      return 'accepted'
    } catch (e: unknown) {
      if (!isCurrent()) return 'ignored'
      err(formatPdaActionError(e, '库位查询失败'))
      return 'rejected'
    } finally {
      if (isCurrent()) setLocChecking(false)
    }
  }, [canWrite, detail, err, isCurrent, locChecking, ok, openLocationScan])

  const addLocationContainer = useCallback(async (raw: string): Promise<PdaScanOutcome> => {
    const bc = raw.trim()
    if (!canWrite() || !bc || !activeLocation || locChecking || pendingLocLooseBox) return 'ignored'
    const pendingSurplus = (detail?.items ?? [])
      .flatMap(it => it.surplusEntries ?? [])
      .find(s => !s.labelConfirmedAt && s.barcode.toUpperCase() === bc.toUpperCase())
    if (pendingSurplus) {
      if (pendingSurplus.locationId !== activeLocation.id) {
        err('请到登记盘盈的库位复扫新条码')
        return 'rejected'
      }
      setLocChecking(true)
      try {
        await confirmCheckSurplusBarcodeApi(checkId, pendingSurplus.id, bc)
        if (!isCurrent()) return 'ignored'
        ok(`盘盈新条码 ${pendingSurplus.barcode} 已复扫确认`)
        await refetch()
        return 'accepted'
      } catch (e: unknown) {
        if (!isCurrent()) return 'ignored'
        err(formatPdaActionError(e, '复扫盘盈新条码失败'))
        return 'rejected'
      } finally {
        if (isCurrent()) setLocChecking(false)
      }
    }
    if (locScanned.some((s) => s.barcode.toUpperCase() === bc.toUpperCase())) {
      err(`条码 ${bc} 已扫过`)
      return 'rejected'
    }
    setLocChecking(true)
    try {
      const d = await getContainerByBarcodeApi(bc, { skipGlobalError: true })
      if (!canWrite()) return 'ignored'
      if (detail?.warehouseId != null && d.warehouseId != null && Number(d.warehouseId) !== Number(detail.warehouseId)) {
        err(`条码 ${bc} 属于「${d.warehouseName || '其他仓库'}」，与当前盘点仓库不一致`)
        return 'rejected'
      }
      if (d.containerStatus !== 'stored') {
        err(`${bc} 不是在库条码，不能盘点`)
        return 'rejected'
      }
      if (d.lockedByTaskId) {
        err(`${bc} 正在拣货占用中，不能录入盘点`)
        return 'rejected'
      }
      if (!inScope(detail, d.locationId)) {
        err('该条码的账面库位不在本次抽盘范围内，请核对实物')
        return 'rejected'
      }
      const inScopeItem = itemByProductId.get(d.productId)
      const isLooseBox = d.containerKind === 'plastic_box' || /^B/i.test(d.barcode)
      const expectedLocationCode = d.locationCode ?? null
      const locationMismatch = (d.locationId != null && Number(d.locationId) !== activeLocation.id)
        || (d.locationId == null && Boolean(activeLocation.id))

      if (!inScopeItem) {
        const mismatchHint = locationMismatch
          ? `（串位：系统记在 ${expectedLocationCode || '未上架'}，实放本位 ${activeLocation.code}）`
          : ''
        setLocScanned((prev) => [...prev, {
          barcode: d.barcode,
          individual: Boolean(d.individual),
          isLooseBox,
          locationCode: activeLocation.code,
          expectedLocationId: d.locationId ?? null,
          expectedLocationCode,
          locationMismatch,
          outOfScope: true,
          productId: d.productId,
          productCode: d.productCode,
          productName: d.productName,
          unit: d.unit || '',
          bookQty: d.remainingQty,
          countedQty: d.remainingQty,
          countedQtyText: String(d.remainingQty),
        }])
        warn?.(`非本盘点单商品 ${d.productName}${mismatchHint}，已标出请现场归正库位`)
        return 'accepted'
      }

      const entry: LocationScannedContainer = {
        containerId: d.containerId,
        barcode: d.barcode,
        individual: Boolean(d.individual),
        isLooseBox,
        locationCode: activeLocation.code,
        expectedLocationId: d.locationId ?? null,
        expectedLocationCode,
        locationMismatch,
        outOfScope: false,
        productId: inScopeItem.productId,
        productCode: inScopeItem.productCode,
        productName: inScopeItem.productName,
        unit: inScopeItem.unit,
        bookQty: d.individual ? 1 : d.remainingQty,
        countedQty: d.individual ? 1 : isLooseBox ? 0 : d.remainingQty,
        countedQtyText: d.individual ? '1' : isLooseBox ? '' : String(d.remainingQty),
      }
      setLocScanned((prev) => [...prev, entry])
      if (isLooseBox) {
        setPendingLocLooseBox({
          barcode: d.barcode,
          locationCode: expectedLocationCode,
          bookQty: d.remainingQty,
          productId: inScopeItem.productId,
          productName: inScopeItem.productName,
          unit: inScopeItem.unit,
        })
        setLocLooseBoxQtyInput('')
        setLocLooseBoxQtyError(null)
      }
      if (locationMismatch) {
        warn?.(`串位提醒：${d.barcode} 系统记在 ${expectedLocationCode || '未上架'}，实放 ${activeLocation.code}${isLooseBox ? '；请清点散件盒数量' : ''}`)
      } else if (isLooseBox) {
        ok(`已扫散件盒 ${d.barcode}，请现场清点盒内数量并输入`)
      } else if (d.individual) {
        ok(`单件 ${d.barcode} 计 1`)
      } else {
        ok(`已扫 ${d.barcode}（${inScopeItem.productName} · 账面 ${d.remainingQty}）`)
      }
      return 'accepted'
    } catch (e: unknown) {
      if (!isCurrent()) return 'ignored'
      err(formatPdaActionError(e, '条码查询失败'))
      return 'rejected'
    } finally {
      if (isCurrent()) setLocChecking(false)
    }
  }, [activeLocation, canWrite, checkId, detail, err, isCurrent, itemByProductId, locChecking, locScanned, ok, pendingLocLooseBox, refetch, setLocScanned, warn])

  const confirmLocLooseBoxQty = useCallback(() => {
    if (!pendingLocLooseBox) return
    const allowDecimal = allowDecimalOf(pendingLocLooseBox.productId)
    const raw = locLooseBoxQtyInput.trim()
    if (!raw) {
      setLocLooseBoxQtyError('请清点散件盒内的实物数量并输入（空盒请填 0）')
      return
    }
    const precisionErr = quantityInputError(raw, !allowDecimal)
    if (precisionErr) { setLocLooseBoxQtyError(precisionErr); return }
    const n = Number(raw)
    if (!Number.isFinite(n) || n < 0) { setLocLooseBoxQtyError('实盘数量不能为负数'); return }
    if (!allowDecimal && !Number.isInteger(n)) { setLocLooseBoxQtyError('该商品只允许填写整数数量'); return }
    if (pendingLocLooseBox.bookQty != null && n > pendingLocLooseBox.bookQty + 1e-9) {
      setLocLooseBoxQtyError(`实盘数量不能大于账面数 ${pendingLocLooseBox.bookQty}（若实物多于账面，请使用「登记盘盈建标」新建条码）`)
      return
    }
    const rounded = roundQuantity(n)
    setLocScanned((prev) => prev.map((x) => (
      x.barcode === pendingLocLooseBox.barcode ? { ...x, countedQty: rounded, countedQtyText: String(rounded) } : x
    )))
    ok(`散件盒 ${pendingLocLooseBox.barcode} 实盘已记为 ${formatQty(rounded)}${pendingLocLooseBox.unit ? ` ${pendingLocLooseBox.unit}` : ''}`)
    setPendingLocLooseBox(null)
    setLocLooseBoxQtyInput('')
    setLocLooseBoxQtyError(null)
  }, [allowDecimalOf, locLooseBoxQtyInput, ok, pendingLocLooseBox, setLocScanned])

  const submitLocationScans = useCallback(() => {
    if (!activeLocation) return
    if (writeBlocked) { err(locSaveAction.blockedReason || '当前不可提交'); return }
    const inScopeList = locScanned.filter((s) => !s.outOfScope)
    for (const s of inScopeList) {
      if (s.individual) continue
      const allowDecimal = allowDecimalOf(s.productId)
      const raw = s.countedQtyText.trim()
      if (!raw) {
        if (s.isLooseBox) {
          setPendingLocLooseBox({
            barcode: s.barcode,
            locationCode: s.expectedLocationCode,
            bookQty: s.bookQty,
            productId: s.productId,
            productName: s.productName,
            unit: s.unit,
          })
          setLocLooseBoxQtyInput('')
          setLocLooseBoxQtyError('散件盒必须现场清点并输入实盘数量（空盒请填 0）')
          err(`散件盒 ${s.barcode} 尚未输入实盘数量，请先清点输入`)
        } else {
          err(`请填写 ${s.barcode} 的实盘数量（盘亏请显式填 0）`)
        }
        return
      }
      const precisionErr = quantityInputError(raw, !allowDecimal)
      if (precisionErr) { err(`${s.barcode} ${precisionErr}`); return }
      const n = Number(raw)
      if (!Number.isFinite(n) || n < 0) { err(`${s.barcode} 实盘数量不能为负数`); return }
      if (!allowDecimal && !Number.isInteger(n)) { err(`${s.barcode} 该商品只允许填写整数数量`); return }
      if (s.bookQty != null && n > s.bookQty + 1e-9) { err(`${s.barcode} 实盘数量不能大于账面数 ${s.bookQty}`); return }
    }
    void saveDraft()
  }, [activeLocation, allowDecimalOf, writeBlocked, locSaveAction.blockedReason, err, locScanned, saveDraft])

  const openSurplusDialogForItem = useCallback((item: ScanCheckItem) => {
    setSurplusTargetItemId(item.id)
    const firstLocCode = item.locations?.[0] ?? null
    const matchedLoc = firstLocCode
      ? (detail?.scopeLocations ?? []).find(l => l.code.toUpperCase() === firstLocCode.toUpperCase())
      : (detail?.scopeLocations?.length === 1 ? detail.scopeLocations[0] : null)
    setSurplusLocation(matchedLoc ? { id: matchedLoc.id, code: matchedLoc.code } : null)
    setSurplusLocationLocked(false)
    setSurplusLocInput(matchedLoc?.code ?? firstLocCode ?? '')
    setSurplusQtyInput('')
    setSurplusRemark('')
    setSurplusError(null)
    setSurplusDialogOpen(true)
  }, [detail?.scopeLocations])

  const openSurplusDialogForLocation = useCallback((loc: ScanCheckScopeLocation) => {
    const defaultItemId = detail?.items?.[0]?.id ?? null
    setSurplusTargetItemId(defaultItemId)
    setSurplusLocation({ id: loc.id, code: loc.code })
    setSurplusLocationLocked(true)
    setSurplusLocInput(loc.code)
    setSurplusQtyInput('')
    setSurplusRemark('')
    setSurplusError(null)
    setSurplusDialogOpen(true)
  }, [detail?.items])

  const submitSurplus = useCallback(async () => {
    if (!canWrite() || detail?.supportsSurplusReceipts !== true || submittingSurplus.current) return
    const targetItem = detail.items.find(i => i.id === surplusTargetItemId)
    if (!targetItem) {
      setSurplusError('请选择盘盈对应的商品')
      return
    }
    const allowDecimal = allowDecimalOf(targetItem.productId)
    const rawQty = surplusQtyInput.trim()
    if (!rawQty) {
      setSurplusError('请输入盘盈建标数量')
      return
    }
    const precisionErr = quantityInputError(rawQty, !allowDecimal)
    if (precisionErr) {
      setSurplusError(precisionErr)
      return
    }
    const n = Number(rawQty)
    if (!Number.isFinite(n) || n <= 0) {
      setSurplusError('盘盈建标数量必须大于 0')
      return
    }
    if (n > maxSurplusQty) {
      setSurplusError(`单箱盘盈数量不能超过 ${maxSurplusQty}`)
      return
    }
    if (!allowDecimal && !Number.isInteger(n)) {
      setSurplusError('该商品只允许填写整数数量')
      return
    }
    if (surplusRemark.trim().length > 300) {
      setSurplusError('盘盈备注最多填写 300 个字符')
      return
    }

    submittingSurplus.current = true
    setSurplusBusy(true)
    setSurplusError(null)
    try {
      let resolvedLoc = surplusLocation
      const locCodeText = surplusLocInput.trim()
      if (!resolvedLoc || (!surplusLocationLocked && resolvedLoc.code.toUpperCase() !== locCodeText.toUpperCase())) {
        if (!locCodeText) {
          setSurplusError('请输入或扫描盘盈所在库位码')
          return
        }
        const localHit = (detail.scopeLocations ?? []).find(l => l.code.toUpperCase() === locCodeText.toUpperCase())
        if (localHit) {
          resolvedLoc = { id: localHit.id, code: localHit.code }
        } else {
          const remoteLoc = await getLocationByCodeApi(locCodeText, { skipGlobalError: true })
          if (!canWrite()) return
          if (!remoteLoc) {
            setSurplusError(`未找到库位 ${locCodeText}，请核对库位码`)
            return
          }
          if (remoteLoc.warehouseId != null && Number(remoteLoc.warehouseId) !== Number(detail.warehouseId)) {
            setSurplusError(`库位 ${remoteLoc.code} 不属于当前盘点仓库`)
            return
          }
          resolvedLoc = { id: remoteLoc.id, code: remoteLoc.code }
        }
      }

      if (!inScope(detail, resolvedLoc.id)) {
        setSurplusError('盘盈库位不在本次抽盘范围内，请重新选择')
        return
      }
      const requestBody = {
        locationId: resolvedLoc.id,
        qty: roundQuantity(n),
        remark: surplusRemark.trim() || undefined,
      }
      await surplusAction.run(
        (key, config, metadata) => {
          assertDraftCurrent()
          return registerCheckSurplusApi(checkId, targetItem.id, metadata!.requestBody as typeof requestBody, key, config)
        },
        { checkId, itemId: targetItem.id, productName: targetItem.productName, locationCode: resolvedLoc.code,
          surplusRequestVersion: SURPLUS_REQUEST_VERSION, requestBody },
      )
      if (!isCurrent()) return
      // 未决时关闭表单，原内容与操作按钮由待确认提示接管。
      setSurplusDialogOpen(false)
      setSurplusQtyInput('')
      setSurplusRemark('')
    } catch (e: unknown) {
      if (!isCurrent()) return
      setSurplusError(formatPdaActionError(e, '登记盘盈建标失败，请重试'))
    } finally {
      submittingSurplus.current = false
      setSurplusBusy(false)
    }
  }, [allowDecimalOf, canWrite, checkId, detail, isCurrent, assertDraftCurrent, surplusAction, surplusLocInput, surplusLocation, surplusLocationLocked, surplusQtyInput, surplusRemark, surplusTargetItemId])

  const uncountedLooseBoxes = useMemo(
    () => scanned.filter(s => s.isLooseBox && s.countedQtyText.trim() === ''),
    [scanned],
  )
  const uncountedLocLooseBoxes = useMemo(
    () => locScanned.filter(s => !s.outOfScope && s.isLooseBox && s.countedQtyText.trim() === ''),
    [locScanned],
  )
  const activeSurplusEntries = useMemo(
    () => liveActiveItem?.surplusEntries ?? [],
    [liveActiveItem?.surplusEntries],
  )
  const activeSurplusTotal = useMemo(
    () => roundQuantity(activeSurplusEntries.reduce((sum, s) => sum + Number(s.qty || 0), 0)),
    [activeSurplusEntries],
  )
  const totalCounted = useMemo(
    () => roundQuantity(scanned.reduce((sum, s) => sum + (s.countedQtyText.trim() === '' ? 0 : s.countedQty), 0) + activeSurplusTotal),
    [activeSurplusTotal, scanned],
  )

  const actions = [saveAction, locSaveAction, surplusAction]
  const review = conflict && !actions.some(action => action.pendingRecord) ? <StockcheckConflict conflict={conflict} retry={() => { void readConflict() }} /> : null
  const recovery = actions.find(action => action.pendingRecord)
    ?? actions.find(action => action.phase === 'submitting' || action.confirming || action.blockedReason || action.lastErrorMessage)
  const recoveryNotice = recovery && <PdaCriticalActionNotice blockedReason={recovery.blockedReason} pendingRecord={recovery.pendingRecord}
    readOnly={Boolean(detail && !canUpdateCheck)}
    confirming={recovery.confirming} phase={recovery.phase} lastErrorMessage={recovery.lastErrorMessage}
    phaseMessage={recovery === surplusAction && recovery.pendingRecord && detail && detail.supportsSurplusReceipts !== true
      ? '暂时无法确认上次盘盈登记结果。请保留原记录，升级系统后再核对。' : recovery.phaseMessage}
    onConfirm={() => { void recovery.confirmPending() }} onRetry={recovery.canRetry ? () => { void recovery.retryPending().catch(e => err(e.message)) } : undefined}
    onClear={() => recovery.clearPending()}
    onDismissError={() => recovery.clearError()} />

  if (isLoading) return <div className="flex min-h-screen flex-col bg-background"><PdaHeader title="扫码盘点" onBack={() => navigate('/pda/stockcheck')} /><div className="mx-auto w-full max-w-md p-4">{recoveryNotice}<PdaLoading /></div></div>
  const decisionBlocked = Boolean(writeBlocked || lifecycleBusy || isFetching)
  const cancelTask = canCancelCheck && (
    <StockcheckDecision label="取消盘点" variant="ghost" confirm="确认取消" destructive disabled={decisionBlocked}
      description={`取消盘点单 ${detail?.checkNo ?? checkId} 后将停止本次作业，并作废本单待入库的盘盈条码。`}
      onConfirm={async key => {
        if (!isCurrent()) return
        await cancelCheckApi(checkId, key)
        if (isCurrent()) navigate('/pda/stockcheck')
      }} />
  )
  const readStatus = (error as { status?: number } | null)?.status
  const canReview = conflict && detail && (!readStatus || readStatus >= 500 || readStatus === 408)
  if (isError && !canReview) {
    const invalidScope = (error as { code?: string } | null)?.code === 'STOCKCHECK_SCOPE_INVALID'
    return (
      <div className="min-h-screen bg-background">
        <PdaHeader title="扫码盘点" onBack={() => navigate('/pda/stockcheck')} />
        <div className="mx-auto max-w-md p-4">
          {recoveryNotice}
          <PdaQueryError onRetry={() => { void refetch() }} />
          {invalidScope && cancelTask}
        </div>
      </div>
    )
  }
  if (!detail) return (
    <PdaTaskState
      title="盘点单不存在"
      notice={recoveryNotice}
      description="未找到该盘点单，请返回列表刷新查看。"
      actionText="返回盘点列表"
      onAction={() => navigate('/pda/stockcheck')}
    />
  )

  const surplusTargetItem = detail.items.find(i => i.id === surplusTargetItemId) ?? null
  const supportsSurplus = detail.supportsSurplusReceipts === true
  const surplusUpgrade = !supportsSurplus && <p className="text-xs text-warning-ink">请先升级系统，才能安全登记盘盈。</p>
  const surplusAllowDecimal = surplusTargetItem ? allowDecimalOf(surplusTargetItem.productId) : true
  const surplusDialog = surplusDialogOpen ? (
    <PdaDialog
      title="登记盘盈建标"
      description="现场发现无码多出实物或盘盈余量时，新建待确认条码并打印贴标，复扫确认后随盘点落账生效。"
      onDismiss={() => { if (!surplusBusy) { setSurplusDialogOpen(false); setSurplusError(null) } }}
      footer={
        <div className="flex gap-2">
          <Button
            type="button"
            variant="outline"
            size="pda"
            className="flex-1"
            disabled={surplusBusy}
            onClick={() => { setSurplusDialogOpen(false); setSurplusError(null) }}
          >
            取消
          </Button>
          <Button
            type="button"
            size="pda"
            className="flex-1 font-semibold"
            disabled={surplusBusy || writeBlocked || !supportsSurplus}
            onClick={() => { void submitSurplus() }}
          >
            {surplusBusy ? '建标中…' : '确认建标'}
          </Button>
        </div>
      }
    >
      <div className="space-y-3 text-xs">
        {surplusLocationLocked ? (
          <div className="space-y-1.5">
            <label htmlFor="pda-surplus-item" className="block font-semibold text-foreground">盘盈商品</label>
            <select
              id="pda-surplus-item"
              disabled={surplusBusy || writeBlocked}
              className="h-11 w-full rounded-lg border border-input bg-background px-2.5 text-sm text-foreground"
              value={surplusTargetItemId ?? ''}
              onChange={(e) => { setSurplusTargetItemId(Number(e.target.value) || null); setSurplusError(null) }}
            >
              {detail.items.map(it => (
                <option key={it.id} value={it.id}>
                  {it.productCode} · {it.productName}（{it.unit}）
                </option>
              ))}
            </select>
          </div>
        ) : surplusTargetItem && (
          <div className="rounded-xl border border-border bg-muted/40 px-3 py-2 space-y-0.5">
            <p className="font-mono font-semibold text-foreground">{surplusTargetItem.productCode}</p>
            <p className="text-foreground">{surplusTargetItem.productName}</p>
          </div>
        )}

        <div className="space-y-1.5">
          <label htmlFor="pda-surplus-loc" className="block font-semibold text-foreground">所在库位码</label>
          <Input
            id="pda-surplus-loc"
            value={surplusLocInput}
            disabled={surplusLocationLocked || surplusBusy || writeBlocked}
            placeholder="请输入或扫描库位码（如 A01-01）"
            data-scanner-manual="true"
            className="h-11 bg-background font-mono text-sm"
            onChange={(e) => {
              setSurplusLocInput(e.target.value)
              setSurplusLocation(null)
              if (surplusError) setSurplusError(null)
            }}
          />
        </div>

        <div className="space-y-1.5">
          <label htmlFor="pda-surplus-qty" className="block font-semibold text-foreground">
            盘盈数量{surplusTargetItem?.unit ? `（${surplusTargetItem.unit}）` : ''}
          </label>
          <Input
            id="pda-surplus-qty"
            disabled={surplusBusy || writeBlocked}
            quantity
            {...pdaQuantityInput(surplusAllowDecimal)}
            min={surplusAllowDecimal ? 0.01 : 1}
            max={maxSurplusQty}
            placeholder="请输入盘盈数量"
            className="min-h-11 bg-background text-right font-mono text-base font-bold tabular-nums"
            value={surplusQtyInput}
            onChange={(e) => { setSurplusQtyInput(e.target.value); if (surplusError) setSurplusError(null) }}
          />
        </div>

        <div className="space-y-1.5">
          <label htmlFor="pda-surplus-remark" className="block font-semibold text-foreground">备注（可选）</label>
          <Input
            id="pda-surplus-remark"
            maxLength={300}
            disabled={surplusBusy || writeBlocked}
            value={surplusRemark}
            placeholder="例如：货架深处无标散件"
            data-scanner-manual="true"
            className="h-11 bg-background text-xs"
            onChange={(e) => setSurplusRemark(e.target.value)}
          />
        </div>

        {surplusError && (
          <p role="alert" className="text-xs font-medium text-destructive-ink">{surplusError}</p>
        )}
      </div>
    </PdaDialog>
  ) : null

  // ── 作业中（按库位模式）：扫描本库位全部在架条码并自动抓串位货 ──
  if (activeLocation) {
    const expectedList = activeLocation.expectedContainers ?? []
    const locked = activeLocation.hasLockedContainers || detail.scopeLocations?.find(l => l.id === activeLocation.id)?.hasLockedContainers
    const scannedCodeSet = new Set(locScanned.map((s) => s.barcode.toUpperCase()))
    const matchedExpectedCount = expectedList.filter((e) => scannedCodeSet.has(e.barcode.toUpperCase())).length
    const locMismatchCount = locScanned.filter((s) => s.locationMismatch).length
    const inScopeCount = locScanned.filter((s) => !s.outOfScope).length
    const locSurplusList = detail.items.flatMap(it =>
      (it.surplusEntries ?? [])
        .filter(s => s.locationId === activeLocation.id)
        .map(s => ({ ...s, productName: it.productName, unit: it.unit })),
    )
    const locSurplusPrintIds = [...new Set([
      ...locSurplusList.map(s => s.printJobId).filter((id): id is number => id != null && id > 0),
      ...recentSurplusPrints.filter(p => p.locationId === activeLocation.id).map(p => p.jobId),
    ])]
    return (
      <div className="flex min-h-screen flex-col bg-background">
        <PdaHeader
          title={`库位 ${activeLocation.code}`}
          subtitle={canUpdateCheck ? detail.checkNo : `只读 · ${detail.checkNo}`}
          progress={expectedList.length > 0 ? {
            current: matchedExpectedCount,
            total: expectedList.length,
            label: '本位应盘',
          } : undefined}
          backLabel="← 库位列表"
          onBack={requestLeaveActiveLocation}
        />
        <PdaFlash flash={flash} />
        <div className="max-w-md mx-auto flex-1 space-y-3 overflow-y-auto px-4 py-3.5 w-full">
          {review ?? recoveryNotice}
          {locked && <p role="status" className="text-sm text-warning-ink">{lockNotice}</p>}

          <PdaCard padding="sm" className="space-y-2">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-foreground">本库位账面应有（{matchedExpectedCount}/{expectedList.length}）</span>
              {locMismatchCount > 0 && (
                <SoftStatusLabel label={`发现串位 ${locMismatchCount}`} tone="warning" />
              )}
            </div>
            {expectedList.length === 0 ? (
              <p className="text-xs text-muted-foreground">本库位暂无本盘点单商品。{canUpdateCheck && '扫描实物条码可识别串位货。'}</p>
            ) : (
              <div className="space-y-1.5">
                {expectedList.map((ec) => {
                  const hit = scannedCodeSet.has(ec.barcode.toUpperCase())
                  return (
                    <div
                      key={ec.containerId}
                      className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-xs ${
                        hit ? 'border-success/40 bg-success/10' : 'border-border/70 bg-muted/20'
                      }`}
                    >
                      <div className="min-w-0">
                        <span className="font-mono font-semibold text-foreground">{ec.barcode}</span>
                        <span className="ml-1.5 break-words text-muted-foreground">{ec.productName}</span>
                      </div>
                      <span className="shrink-0 tabular-nums font-medium">
                        {hit ? <span className="text-success-ink">已扫</span> : `${formatQty(ec.remainingQty)}${ec.unit}`}
                      </span>
                    </div>
                  )
                })}
              </div>
            )}
          </PdaCard>

          <PdaCard padding="sm" className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <p className="text-sm font-semibold text-foreground tabular-nums">本位已扫条码（{locScanned.length}）</p>
              <span className="text-xs text-muted-foreground">串位货将自动标黄记录</span>
            </div>
            {locScanned.length === 0 ? (
              <p className="py-5 text-center text-xs text-muted-foreground">
                {canUpdateCheck ? '请扫描本库位货架上的全部库存条码（I…）和散件盒条码（B…）' : '本库位暂无扫码记录'}
              </p>
            ) : (
              <div className="space-y-2">
                {locScanned.map((s) => {
                  const isUncountedLoose = !s.outOfScope && s.isLooseBox && s.countedQtyText.trim() === ''
                  const allowDecimal = allowDecimalOf(s.productId)
                  return (
                    <div
                      key={s.barcode}
                      className={`rounded-xl border px-3 py-2.5 space-y-2 ${
                        s.outOfScope
                          ? 'border-destructive/40 bg-destructive/5'
                          : s.locationMismatch || isUncountedLoose
                            ? 'border-warning/50 bg-warning/10'
                            : 'border-border bg-muted/20'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono text-sm font-bold text-foreground">{s.barcode}</span>
                            {s.isLooseBox && <span className="rounded bg-warning/20 px-1.5 py-0.5 text-xs font-medium text-warning-ink">散件盒</span>}
                            {s.locationMismatch && (
                              <span className="inline-flex items-center gap-0.5 rounded bg-warning/25 px-1.5 py-0.5 text-xs font-semibold text-warning-ink">
                                <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                                串位（系统 {s.expectedLocationCode || '未上架'}）
                              </span>
                            )}
                            {s.outOfScope && <SoftStatusLabel label="非本单商品" tone="danger" />}
                          </div>
                          <p className="text-xs text-muted-foreground">{s.productCode} · {s.productName}</p>
                        </div>
                        {canUpdateCheck && (
                          <button
                            type="button"
                            aria-label={`移除 ${s.barcode}`}
                            className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-lg px-2 text-xs text-destructive-ink hover:bg-destructive/10 disabled:opacity-40"
                            disabled={writeBlocked}
                            onClick={() => removeLocScannedBox(s)}
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                        )}
                      </div>
                      {!s.outOfScope && !s.individual && (
                        <div className="flex items-center justify-between gap-2 border-t border-border/50 pt-2 text-xs">
                          <span className="font-medium text-foreground">{s.isLooseBox ? '盒内实盘' : '实盘数量'}</span>
                          <div className="flex items-center gap-2">
                            <Input
                              quantity
                              {...pdaQuantityInput(allowDecimal)}
                              min={0}
                              max={s.bookQty ?? undefined}
                              placeholder={s.isLooseBox ? '请清点输入' : undefined}
                              aria-label={`${s.barcode} 库位实盘数量`}
                              className="min-h-11 w-24 bg-background text-right font-mono text-sm font-semibold tabular-nums"
                              disabled={writeBlocked || !canUpdateCheck}
                              value={s.countedQtyText}
                              onChange={(e) => {
                                if (!canWrite()) return
                                const text = e.target.value
                                const v = text.trim() === '' ? 0 : Number(text)
                                setLocScanned((prev) => prev.map((x) => x.barcode === s.barcode ? { ...x, countedQtyText: text, countedQty: Number.isFinite(v) ? v : 0 } : x))
                              }}
                            />
                            <span className="text-muted-foreground tabular-nums">/ {s.bookQty ?? '—'}{s.unit}</span>
                          </div>
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </PdaCard>

          {canUpdateCheck && (
            <PdaCard padding="sm" className="space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <p className="text-sm font-semibold text-foreground tabular-nums">本库位盘盈建标（{locSurplusList.length}）</p>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11"
                  disabled={writeBlocked || !supportsSurplus}
                  onClick={() => openSurplusDialogForLocation(activeLocation)}
                >
                  <Plus className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
                  登记盘盈建标
                </Button>
              </div>
              {surplusUpgrade}
              {locSurplusPrintIds.length > 0 && (
                <PdaManualPrintButton jobIds={locSurplusPrintIds} label="打印本库位盘盈条码标签" />
              )}
              {locSurplusList.length === 0 ? (
                <p className="text-xs text-muted-foreground">若本库位发现无条码或超出账面的实物，可点击上方登记盘盈建标，打印贴标后再用下方扫码框复扫确认。</p>
              ) : (
                <div className="space-y-1.5">
                  {locSurplusList.map(s => (
                    <div key={s.id} className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/20 px-2.5 py-2 text-xs">
                      <div className="min-w-0">
                        <p className="font-mono font-semibold text-foreground">{s.barcode}</p>
                        <p className="text-muted-foreground tabular-nums">{s.productName} · {formatQty(s.qty)} {s.unit}</p>
                      </div>
                      <SoftStatusLabel label={s.labelConfirmedAt ? '已复扫' : '待复扫确认'} tone={s.labelConfirmedAt ? 'success' : 'warning'} />
                    </div>
                  ))}
                </div>
              )}
            </PdaCard>
          )}
        </div>

        {canUpdateCheck && (
          <PdaBottomBar>
            <Button
              size="pda"
              className="w-full font-semibold tabular-nums"
              disabled={writeBlocked || locked || locSaveAction.phase === 'submitting' || locChecking}
              onClick={() => {
                if (inScopeCount === 0 && expectedList.length > 0) setLocZeroConfirmOpen(true)
                else void submitLocationScans()
              }}
            >
              {locSaveAction.phase === 'submitting'
                ? '提交中…'
                : uncountedLocLooseBoxes.length > 0
                  ? `还有 ${uncountedLocLooseBoxes.length} 个散件盒待输入实盘数`
                  : `提交库位 ${activeLocation.code}（${inScopeCount} 个条码${locMismatchCount > 0 ? ` · ${locMismatchCount} 串位` : ''}）`}
            </Button>
            <PdaScanner
              onScan={addLocationContainer}
              placeholder={`扫描 ${activeLocation.code} 在架条码或散件盒`}
              busy={locChecking}
              disabled={locChecking || writeBlocked || Boolean(pendingLocLooseBox)}
            />
          </PdaBottomBar>
        )}

        {pendingLocLooseBox && (
          <PdaDialog
            title={`清点散件盒 ${pendingLocLooseBox.barcode}`}
            description="散件盒不能扫一下跳过，请清点盒内实际数量后手动输入（空盒填 0）。"
            onDismiss={() => { setPendingLocLooseBox(null); setLocLooseBoxQtyError(null) }}
            footer={
              <div className="flex gap-2">
                <Button type="button" variant="outline" size="pda" className="flex-1" onClick={() => { setPendingLocLooseBox(null); setLocLooseBoxQtyError(null) }}>稍后填写</Button>
                <Button type="button" size="pda" className="flex-1 font-semibold" onClick={confirmLocLooseBoxQty}>确认实盘数</Button>
              </div>
            }
          >
            <div className="space-y-3">
              <div className="rounded-xl border border-border bg-muted/40 px-3 py-2 text-xs space-y-1">
                <p className="font-medium text-foreground">{pendingLocLooseBox.productName}</p>
                <p className="text-muted-foreground tabular-nums">
                  账面参考：{pendingLocLooseBox.bookQty != null ? `${formatQty(pendingLocLooseBox.bookQty)}${pendingLocLooseBox.unit ? ` ${pendingLocLooseBox.unit}` : ''}` : '待核对'}
                </p>
              </div>
              <div className="space-y-1.5">
                <label htmlFor="pda-loc-loose-box-qty" className="block text-xs font-semibold text-foreground">
                  盒内实际清点数量{pendingLocLooseBox.unit ? `（${pendingLocLooseBox.unit}）` : ''}
                </label>
                <Input
                  id="pda-loc-loose-box-qty"
                  quantity
                  {...pdaQuantityInput(allowDecimalOf(pendingLocLooseBox.productId))}
                  min={0}
                  max={pendingLocLooseBox.bookQty ?? undefined}
                  placeholder="请点此输入实盘数量"
                  aria-label={`清点库位散件盒 ${pendingLocLooseBox.barcode} 实盘数量`}
                  className="min-h-12 bg-background text-right font-mono text-lg font-bold tabular-nums"
                  value={locLooseBoxQtyInput}
                  onChange={(e) => { setLocLooseBoxQtyInput(e.target.value); if (locLooseBoxQtyError) setLocLooseBoxQtyError(null) }}
                  onKeyDown={(e) => { if (e.key === 'Enter' && !isComposingKey(e) && !e.repeat) { e.preventDefault(); confirmLocLooseBoxQty() } }}
                />
                {locLooseBoxQtyError && <p role="alert" className="text-xs font-medium text-destructive-ink">{locLooseBoxQtyError}</p>}
              </div>
            </div>
          </PdaDialog>
        )}

        {locZeroConfirmOpen && (
          <PdaDialog
            title={`确认空位提交（${activeLocation.code}）`}
            description="本库位账面仍有在库条码，按 0 提交后对应商品未扫到的条码将计入盘亏。"
            onDismiss={() => setLocZeroConfirmOpen(false)}
            footer={
              <div className="flex gap-2">
                <Button variant="outline" size="pda" className="flex-1" onClick={() => setLocZeroConfirmOpen(false)}>继续扫码</Button>
                <Button variant="destructive" size="pda" className="flex-1" onClick={() => { setLocZeroConfirmOpen(false); void submitLocationScans() }}>确认空位提交</Button>
              </div>
            }
          />
        )}

        {leaveLocConfirmOpen && (
          <PdaDialog
            title="当前库位尚未提交，确定离开吗？"
            description={`本库位已扫 ${locScanned.length} 个条码，返回后未提交记录将被丢弃。`}
            onDismiss={() => setLeaveLocConfirmOpen(false)}
            footer={
              <div className="flex gap-2">
                <Button variant="outline" size="pda" className="flex-1" onClick={() => setLeaveLocConfirmOpen(false)}>继续盘点</Button>
                <Button variant="destructive" size="pda" className="flex-1" onClick={() => { setLeaveLocConfirmOpen(false); setLocChecking(false); closeDraft() }}>放弃并返回</Button>
              </div>
            }
          />
        )}
        {surplusDialog}
      </div>
    )
  }

  // ── 作业中：某商品逐只扫容器 ──
  if (activeItem && liveActiveItem) {
    const activeItemView = liveActiveItem
    const allowDecimal = allowDecimalOf(activeItemView.productId)
    const specLine = [activeItemView.articleNumber, activeItemView.spec, activeItemView.color].filter(Boolean).join(' · ')
    const locations = activeItemView.locations ?? []
    const itemSurplusPrintIds = [...new Set([
      ...activeSurplusEntries.map(s => s.printJobId).filter((id): id is number => id != null && id > 0),
      ...recentSurplusPrints.filter(p => p.itemId === activeItemView.id).map(p => p.jobId),
    ])]
    const zeroCount = scanned.length === 0 && activeSurplusEntries.length === 0
    const displayQty = canUpdateCheck ? totalCounted : activeItemView.actualQty
    const locked = activeItem.hasLockedContainers || activeItemView.hasLockedContainers
    const diffPreview = displayQty == null || locked ? null : roundQuantity(displayQty - activeItemView.bookQty)
    const isMatched = diffPreview === 0 && (!zeroCount || activeItemView.bookQty === 0)
    const diffTone = diffPreview == null || diffPreview === 0
      ? (isMatched ? 'bg-success/10 text-success-ink' : 'bg-muted/50 text-muted-foreground')
      : diffPreview > 0
        ? 'bg-success/10 text-success-ink'
        : 'bg-warning/10 text-warning-ink'
    return (
      <div className="flex min-h-screen flex-col bg-background">
        <PdaHeader
          title={activeItem.productCode || '盘点作业'}
          subtitle={canUpdateCheck ? detail.checkNo : `只读 · ${detail.checkNo}`}
          progress={activeItem.bookContainerCount > 0 ? {
            current: Math.min(scanned.length, activeItem.bookContainerCount),
            total: activeItem.bookContainerCount,
            label: '条码进度',
          } : undefined}
          backLabel="← 商品列表"
          onBack={requestLeaveActiveItem}
        />
        <PdaFlash flash={flash} />

        <div className="max-w-md mx-auto flex-1 space-y-3 overflow-y-auto px-4 py-3.5 w-full">
          {review ?? recoveryNotice}
          {locked && <p role="status" className="text-sm text-warning-ink">{lockNotice}</p>}

          {/* 盘点商品信息与实盘 / 账面 / 差异概览卡 */}
          <PdaCard padding="sm" className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-2 text-xs">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                {detail.warehouseName && (
                  <span className="rounded-md bg-primary/10 px-2 py-0.5 font-semibold text-info-ink">
                    {detail.warehouseName}
                  </span>
                )}
                <span className="font-medium text-foreground [overflow-wrap:anywhere]">
                  {activeItem.productName}
                </span>
                {specLine && (
                  <span className="text-muted-foreground [overflow-wrap:anywhere]">· {specLine}</span>
                )}
              </div>
              <span className="shrink-0 font-medium tabular-nums text-muted-foreground">
                条码 {scanned.length} / {activeItem.bookContainerCount}
              </span>
            </div>
            <div className="grid grid-cols-3 gap-2 text-center tabular-nums">
              <div className="rounded-xl bg-primary/10 px-2 py-2">
                <p className="text-xs text-info-ink">实盘{activeItem.unit ? ` (${activeItem.unit})` : ''}</p>
                <p className="mt-0.5 text-base font-bold text-info-ink">{displayQty == null ? '待盘' : formatQty(displayQty)}</p>
              </div>
              <div className="rounded-xl bg-muted/50 px-2 py-2">
                <p className="text-xs text-muted-foreground">账面{activeItem.unit ? ` (${activeItem.unit})` : ''}</p>
                <p className="mt-0.5 text-base font-bold text-foreground">{formatQty(activeItem.bookQty)}</p>
              </div>
              <div className={`rounded-xl px-2 py-2 ${diffTone}`}>
                <p className="text-xs">差异</p>
                <p className="mt-0.5 text-base font-bold">
                  {diffPreview == null ? '待核' : diffPreview === 0
                    ? (isMatched ? '持平' : '0')
                    : `${diffPreview > 0 ? '+' : ''}${formatQty(diffPreview)}`}
                </p>
              </div>
            </div>

            {locations.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-2.5 text-xs">
                <span className="inline-flex items-center gap-1 text-muted-foreground shrink-0">
                  <MapPin className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>在库分布</span>
                </span>
                {locations.map(loc => (
                  <span
                    key={loc}
                    className="rounded-md bg-muted px-2 py-0.5 font-mono text-xs text-foreground"
                  >
                    {loc}
                  </span>
                ))}
              </div>
            )}

            {canUpdateCheck && (
              <p className="text-xs leading-5 text-muted-foreground">
                请扫齐在架实物，未扫条码将计入盘亏。整件默认账面数，散件盒须清点后输入。无码实物或超账面盘盈可登记建标。
              </p>
            )}
            {canUpdateCheck && (
              <div className="border-t border-border/60 pt-2.5">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11 h-auto w-full whitespace-normal"
                  disabled={writeBlocked || !supportsSurplus}
                  onClick={() => openSurplusDialogForItem(liveActiveItem)}
                >
                  <Plus className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                  登记盘盈建标
                </Button>
                {surplusUpgrade}
                {activeItem.formalVersion && (
                  <StockcheckDecision label="刷新账面并重盘" variant="ghost" confirm="确认重盘" destructive
                    description={`清除「${activeItem.productName}」已提交的扫码结果和本次输入，按最新账面重新盘点。`}
                    disabled={decisionBlocked || locked || checking || Boolean(pendingLooseBox) || surplusBusy}
                    onConfirm={async key => {
                      if (!canWrite()) return
                      await refreshCheckItemApi(checkId, activeItem.id, activeItem.formalVersion!, key)
                      if (!isCurrent()) return
                      closeDraft()
                      await refetch()
                    }} />
                )}
              </div>
            )}
          </PdaCard>

          {activeSurplusEntries.length > 0 && (
            <PdaCard padding="sm" className="space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <p className="text-sm font-semibold text-foreground tabular-nums">已登记盘盈建标（{activeSurplusEntries.length}）</p>
                <span className="text-xs font-medium text-success-ink tabular-nums">
                  +{formatQty(activeSurplusTotal)} {liveActiveItem.unit}
                </span>
              </div>
              {itemSurplusPrintIds.length > 0 && (
                <PdaManualPrintButton jobIds={itemSurplusPrintIds} label="打印盘盈新条码标签" />
              )}
              <div className="space-y-1.5">
                {activeSurplusEntries.map(s => (
                  <div key={s.id} className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/20 px-2.5 py-2 text-xs">
                    <div className="min-w-0">
                      <p className="font-mono font-semibold text-foreground">{s.barcode}</p>
                      <p className="text-muted-foreground tabular-nums">
                        {formatQty(s.qty)} {liveActiveItem.unit} · 库位 {s.locationCode}
                      </p>
                    </div>
                    <SoftStatusLabel label={s.labelConfirmedAt ? '已复扫' : '待复扫确认'} tone={s.labelConfirmedAt ? 'success' : 'warning'} />
                  </div>
                ))}
              </div>
            </PdaCard>
          )}

          {/* 已扫条码清单卡 */}
          <PdaCard padding="sm" className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <p className="text-sm font-semibold text-foreground tabular-nums">已扫条码（{scanned.length}）</p>
              <span
                className={`rounded-full px-2 py-0.5 text-xs font-semibold tabular-nums ${
                  activeItem.bookContainerCount > 0 && scanned.length >= activeItem.bookContainerCount
                    ? 'bg-success/15 text-success-ink'
                    : 'bg-muted text-muted-foreground'
                }`}
              >
                {activeItem.bookContainerCount > 0 && scanned.length >= activeItem.bookContainerCount
                  ? '已齐'
                  : `账面 ${activeItem.bookContainerCount} 个`}
              </span>
            </div>

            {scanned.length === 0 ? (
              <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-border/80 bg-muted/20 px-3 py-6 text-center">
                <div className="mb-2 flex h-10 w-10 items-center justify-center rounded-full bg-muted text-muted-foreground">
                  <ScanSearch className="h-5 w-5" aria-hidden="true" />
                </div>
                <p className="text-sm font-medium text-foreground">{canUpdateCheck ? '等待扫描在架条码' : '本商品暂无扫码记录'}</p>
                {canUpdateCheck && <p className="mt-1 text-xs text-muted-foreground">请用扫码枪逐个扫描库存条码或散件盒条码</p>}
              </div>
            ) : (
              <div className="space-y-2">
                {scanned.map((s, idx) => {
                  const isUncountedLoose = s.isLooseBox && s.countedQtyText.trim() === ''
                  const hasDiff = !isUncountedLoose && s.bookQty != null && s.countedQty !== s.bookQty
                  return (
                    <div
                      key={s.barcode}
                      className={`rounded-xl border px-3 py-2.5 space-y-2 ${
                        isUncountedLoose
                          ? 'border-warning/60 bg-warning/10'
                          : hasDiff
                            ? 'border-warning/40 bg-warning/5'
                            : 'border-border bg-muted/20'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs font-medium tabular-nums text-muted-foreground">
                            #{idx + 1}
                          </span>
                          <span className="font-mono text-sm font-bold text-foreground [overflow-wrap:anywhere]">
                            {s.barcode}
                          </span>
                          {s.isLooseBox && (
                            <span className="rounded bg-warning/20 px-1.5 py-0.5 text-xs font-medium text-warning-ink">
                              散件盒
                            </span>
                          )}
                          {isUncountedLoose && (
                            <SoftStatusLabel label="待清点输入" tone="warning" />
                          )}
                          {s.locationCode && (
                            <span className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
                              {s.locationCode}
                            </span>
                          )}
                        </div>
                        {canUpdateCheck && (
                          <button
                            type="button"
                            aria-label={`移除 ${s.barcode}`}
                            className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1 rounded-lg px-2 text-xs text-destructive-ink hover:bg-destructive/10 active:bg-destructive/15 disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            disabled={writeBlocked}
                            onClick={() => removeItemScannedBox(s)}
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>移除</span>
                          </button>
                        )}
                      </div>

                      <div className="flex items-center justify-between gap-2 border-t border-border/50 pt-2 text-xs text-muted-foreground">
                        {s.individual ? (
                          <span className="font-medium text-foreground">单件条码 × 1</span>
                        ) : (
                          <>
                            <span className="shrink-0 font-medium text-foreground">
                              {s.isLooseBox ? '盒内实盘' : '实盘数量'}
                            </span>
                            <div className="flex items-center gap-2">
                              <Input
                                quantity
                                {...pdaQuantityInput(allowDecimal)}
                                min={0}
                                max={s.bookQty ?? undefined}
                                placeholder={s.isLooseBox ? '请清点输入' : undefined}
                                aria-label={`${s.barcode} 实盘数量`}
                                className={`min-h-11 w-28 bg-background text-right font-mono text-base font-semibold tabular-nums ${
                                  isUncountedLoose ? 'border-warning focus-visible:ring-warning' : ''
                                }`}
                                disabled={writeBlocked || !canUpdateCheck}
                                value={s.countedQtyText}
                                onChange={e => {
                                  if (!canWrite()) return
                                  const text = e.target.value
                                  const v = text.trim() === '' ? 0 : Number(text)
                                  setScanned(prev => prev.map(x => x.barcode === s.barcode ? { ...x, countedQtyText: text, countedQty: Number.isFinite(v) ? v : 0 } : x))
                                }}
                              />
                              <span className={`shrink-0 tabular-nums ${hasDiff ? 'font-semibold text-warning-ink' : ''}`}>
                                / 账面 {s.bookQty ?? '待核对'}
                              </span>
                            </div>
                          </>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </PdaCard>
        </div>

        {canUpdateCheck && (
          <PdaBottomBar>
            {zeroCount && !locked && activeItemView.bookContainerCount > 0 && (
              <p className="text-center text-xs font-medium tabular-nums text-warning-ink" role="status">
                未扫 {activeItemView.bookContainerCount} 个条码，账面 {formatQty(activeItemView.bookQty)} {activeItemView.unit}，按 0 提交将计入盘亏
              </p>
            )}
            <Button
              size="pda"
              variant={zeroCount ? 'outline' : 'default'}
              className="w-full font-semibold tabular-nums"
              disabled={writeBlocked || locked || saveAction.phase === 'submitting' || checking}
              onClick={() => {
                if (zeroCount) setZeroSubmitConfirmOpen(true)
                else void submit()
              }}
            >
              {saveAction.phase === 'submitting'
                ? '提交中…'
                : uncountedLooseBoxes.length > 0
                  ? `还有 ${uncountedLooseBoxes.length} 个散件盒待输入实盘数`
                  : zeroCount ? '核对零实盘' : `提交本商品（${scanned.length} 个条码 / 实盘 ${formatQty(totalCounted)}）`}
            </Button>
            <PdaScanner
              onScan={addContainer}
              placeholder="扫描在架条码 / 散件盒 / 复扫盘盈新条码"
              busy={checking}
              disabled={checking || writeBlocked || Boolean(pendingLooseBox)}
            />
          </PdaBottomBar>
        )}
        {pendingLooseBox && (
          <PdaDialog
            title={`清点散件盒 ${pendingLooseBox.barcode}`}
            description="散件盒不能扫一下跳过，请清点盒内实际数量后手动输入（空盒填 0）。"
            onDismiss={() => {
              setPendingLooseBox(null)
              setLooseBoxQtyError(null)
            }}
            footer={
              <div className="flex gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="pda"
                  className="flex-1"
                  onClick={() => {
                    setPendingLooseBox(null)
                    setLooseBoxQtyError(null)
                  }}
                >
                  稍后填写
                </Button>
                <Button
                  type="button"
                  size="pda"
                  className="flex-1 font-semibold"
                  onClick={confirmLooseBoxQty}
                >
                  确认实盘数
                </Button>
              </div>
            }
          >
            <div className="space-y-3">
              <div className="rounded-xl border border-border bg-muted/40 px-3 py-2 text-xs space-y-1">
                <p className="font-medium text-foreground [overflow-wrap:anywhere]">{activeItem.productName}</p>
                <div className="flex flex-wrap items-center justify-between gap-2 text-muted-foreground tabular-nums">
                  <span>账面参考：{pendingLooseBox.bookQty != null ? `${formatQty(pendingLooseBox.bookQty)}${activeItem.unit ? ` ${activeItem.unit}` : ''}` : '待核对'}</span>
                  {pendingLooseBox.locationCode && <span className="font-mono">库位 {pendingLooseBox.locationCode}</span>}
                </div>
              </div>
              <div className="space-y-1.5">
                <label htmlFor="pda-loose-box-qty" className="block text-xs font-semibold text-foreground">
                  盒内实际清点数量{activeItem.unit ? `（${activeItem.unit}）` : ''}
                </label>
                <Input
                  id="pda-loose-box-qty"
                  quantity
                  {...pdaQuantityInput(allowDecimal)}
                  min={0}
                  max={pendingLooseBox.bookQty ?? undefined}
                  placeholder="请点此输入实盘数量"
                  aria-label={`清点散件盒 ${pendingLooseBox.barcode} 实盘数量`}
                  className="min-h-12 bg-background text-right font-mono text-lg font-bold tabular-nums"
                  value={looseBoxQtyInput}
                  onChange={e => {
                    setLooseBoxQtyInput(e.target.value)
                    if (looseBoxQtyError) setLooseBoxQtyError(null)
                  }}
                  onKeyDown={e => {
                    if (e.key === 'Enter' && !isComposingKey(e) && !e.repeat) {
                      e.preventDefault()
                      confirmLooseBoxQty()
                    }
                  }}
                />
                {looseBoxQtyError && (
                  <p role="alert" className="text-xs font-medium text-destructive-ink">
                    {looseBoxQtyError}
                  </p>
                )}
              </div>
            </div>
          </PdaDialog>
        )}
        {zeroSubmitConfirmOpen && (
          <PdaDialog
            title="确认按 0 实盘提交"
            description="继续提交将把未扫条码全部判为盘亏。"
            onDismiss={() => setZeroSubmitConfirmOpen(false)}
            footer={
              <div className="flex gap-2">
                <Button variant="outline" size="pda" className="flex-1" onClick={() => setZeroSubmitConfirmOpen(false)}>继续扫码</Button>
                <Button
                  variant="destructive"
                  size="pda"
                  className="flex-1"
                  onClick={() => {
                    setZeroSubmitConfirmOpen(false)
                    void submit()
                  }}
                >
                  确认按 0 提交
                </Button>
              </div>
            }
          >
            <p className="text-sm text-foreground">
              当前尚未扫描「{activeItem.productName}」的任何在架条码（账面 <span className="tabular-nums font-semibold">{activeItem.bookQty}</span> {activeItem.unit}），确定按 0 实盘提交吗？
            </p>
          </PdaDialog>
        )}
        {leaveItemConfirmOpen && (
          <PdaDialog
            title="当前商品尚未提交盘点，确定离开吗？"
            description={`已扫 ${scanned.length} 个库存条码（实盘 ${formatQty(totalCounted)}）。返回列表后未提交的扫码记录将被丢弃。`}
            onDismiss={() => setLeaveItemConfirmOpen(false)}
            footer={
              <div className="flex gap-2">
                <Button variant="outline" size="pda" className="flex-1" onClick={() => setLeaveItemConfirmOpen(false)}>继续盘点</Button>
                <Button
                  variant="destructive"
                  size="pda"
                  className="flex-1"
                  onClick={() => {
                    setLeaveItemConfirmOpen(false)
                    closeDraft()
                  }}
                >
                  放弃并返回
                </Button>
              </div>
            }
          />
        )}
        {surplusDialog}
      </div>
    )
  }

  // ── 商品列表 ──
  const allItems = detail.items
  const pendingItems = allItems.filter(it => it.actualQty == null)
  const doneItems = allItems.filter(it => it.actualQty != null)
  const unconfirmedSurplusTotal = allItems.reduce(
    (sum, it) => sum + (it.surplusEntries ?? []).filter(s => !s.labelConfirmedAt).length,
    0,
  )
  const hasLocked = allItems.some(it => it.hasLockedContainers)
  const allScanned = allItems.length > 0 && pendingItems.length === 0 && !hasLocked

  const openItemScan = (it: ScanCheckItem) => {
    if (entryBlocked) return
    openItem(it)
    setChecking(false)
    setPendingLooseBox(null)
    setLooseBoxQtyInput('')
    setLooseBoxQtyError(null)
  }

  return (
    <div className="flex min-h-screen flex-col bg-background">
      <PdaHeader
        title={detail.checkNo}
        subtitle={canUpdateCheck || canApproveCheck || (Number(detail.status) === 5 && canSubmitCheck) ? detail.warehouseName : `只读 · ${detail.warehouseName}`}
        onBack={() => navigate('/pda/stockcheck')}
        progress={allItems.length > 0 ? {
          current: doneItems.length,
          total: allItems.length,
          label: '盘点进度',
        } : undefined}
        right={<PdaRefreshButton loading={isFetching} onRefresh={() => { void refetch() }} />}
      />
      <PdaFlash flash={flash} />
      <div className="max-w-md mx-auto flex-1 space-y-3 overflow-y-auto px-4 py-3.5 pb-[max(1.5rem,var(--pda-padding-bottom,0px))] w-full">
        {recoveryNotice}
        {hasLocked && <p role="status" className="text-sm text-warning-ink">{lockNotice}</p>}
        {workMode === 'location' && pendingItems.some(it => it.hasUnlocatedContainers) && (
          <p role="status" className="text-sm text-warning-ink">有条码未登记库位，请按实物扫码或切换到「按商品」核对整组。</p>
        )}

        {detail.remark && (
          <div className="rounded-xl border border-border/70 bg-muted/40 px-3.5 py-2 text-xs text-muted-foreground [overflow-wrap:anywhere]">
            备注：{detail.remark}
          </div>
        )}

        {(detail.mismatchCount ?? 0) > 0 && (
          <div role="status" className="flex items-center gap-2 rounded-xl border border-warning/40 bg-warning/10 px-3.5 py-2.5 text-xs font-medium text-warning-ink">
            <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>本盘点单已发现 {detail.mismatchCount} 条串位货记录，ERP 盘点详情将同步展示。</span>
          </div>
        )}

        {allItems.length > 0 && (
          <PdaSegmentedControl
            ariaLabel="盘点作业维度切换"
            value={workMode}
            onChange={setWorkMode}
            options={[
              { value: 'item', label: `按商品 (${allItems.length})` },
              { value: 'location', label: `按库位 (${(detail.scopeLocations ?? []).length})` },
            ]}
          />
        )}

        {allScanned && (
          <div role="status" className="flex items-center justify-between gap-3 rounded-2xl border border-success/35 bg-success/10 px-3.5 py-3">
            <div className="flex min-w-0 items-start gap-2">
              <CircleCheck className="mt-0.5 h-4 w-4 shrink-0 text-success-ink" aria-hidden="true" />
              <div className="min-w-0 text-xs">
                <p className="font-semibold text-success-ink">本盘点单已全部扫完{detail.status === 4 ? ' · 待审批' : detail.status === 5 ? ' · 待落账' : ''}</p>
                {workMode === 'item' && (
                  <p className="mt-0.5 text-muted-foreground">{canUpdateCheck ? '提交审批前，可点下方商品复查重扫。' : '可点下方商品查看盘点记录。'}</p>
                )}
              </div>
            </div>
            <Button size="sm" variant="outline" className="min-h-11 shrink-0" onClick={() => navigate('/pda/stockcheck')}>
              返回
            </Button>
          </div>
        )}

        {workMode === 'location' && allItems.length > 0 ? (
          <div className="space-y-2.5">
            <p className="text-xs leading-5 text-muted-foreground">
              {canUpdateCheck ? '选择库位或扫描库位码开始盘点，串位货会自动标出。' : '选择库位查看已扫条码和串位记录。'}
            </p>
            {(detail.scopeLocations ?? []).length === 0 ? (
              <PdaCard>
                <p className="py-6 text-center text-xs text-muted-foreground">
                  {canUpdateCheck ? '暂无登记库位，可扫库位码进入或切换至「按商品」。' : '暂无登记库位，可切换至「按商品」查看。'}
                </p>
              </PdaCard>
            ) : (
              (detail.scopeLocations ?? []).map((loc) => {
                const scannedHere = detail.items.flatMap((it) => it.scans).filter((s) => (
                  s.scannedLocationId === loc.id || (s.scannedLocationId == null && s.containerLocationId === loc.id)
                ))
                const mismatchHere = scannedHere.filter((s) => s.locationMismatch).length
                return (
                  <button
                    key={loc.id}
                    type="button"
                    disabled={entryBlocked}
                    onClick={() => openLocationScan(loc)}
                    className={`block w-full rounded-2xl border p-3.5 text-left transition-all hover:border-primary/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                      loc.counted ? 'border-success/35 bg-success/5' : 'border-border bg-card'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <MapPin className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
                        <span className="font-mono text-base font-bold text-foreground">{loc.code}</span>
                        {loc.counted && <SoftStatusLabel label="已核对" tone="success" />}
                        {mismatchHere > 0 && <SoftStatusLabel label={`串位 ${mismatchHere}`} tone="warning" />}
                      </div>
                      <span className="shrink-0 text-xs font-semibold text-primary">
                        {!canUpdateCheck ? '查看进度 →' : scannedHere.length > 0 ? '复扫 →' : '扫本位 →'}
                      </span>
                    </div>
                    <p className="mt-1.5 text-xs text-muted-foreground tabular-nums">
                      账面应有 {loc.expectedContainers.length} 个条码 · 本位已扫 {scannedHere.length} 个
                    </p>
                  </button>
                )
              })
            )}
          </div>
        ) : (
        <>
        {allItems.length === 0 && (
          <PdaEmptyCard
            icon={<ScanSearch className="h-12 w-12 text-muted-foreground" />}
            title="该盘点单没有明细"
            description="请取消本单后由电脑重新下发。"
          />
        )}

        {pendingItems.length > 0 && (
          <div className="space-y-2.5">
            {pendingItems.map(it => {
              const specLine = [it.articleNumber, it.spec, it.color].filter(Boolean).join(' / ')
              const locations = it.locations ?? []
              const shownLocations = locations.slice(0, 3)
              const extraLocCount = Math.max(0, locations.length - shownLocations.length)
              return (
                <button
                  key={it.id}
                  type="button"
                  disabled={entryBlocked}
                  onClick={() => openItemScan(it)}
                  className="block w-full rounded-2xl border border-border bg-card p-3.5 text-left transition-all motion-reduce:transition-none hover:border-primary/40 motion-safe:active:scale-[0.99] disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <div className="space-y-2 text-left">
                    <div className="flex items-start justify-between gap-2.5">
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono text-sm font-bold text-foreground [overflow-wrap:anywhere]">
                            {it.productCode}
                          </span>
                          <SoftStatusLabel label="待盘" tone="draft" />
                        </div>
                        <p className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">{it.productName}</p>
                        {specLine && (
                          <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{specLine}</p>
                        )}
                      </div>
                      <span className="shrink-0 pt-0.5 text-xs font-semibold text-primary">
                        {canUpdateCheck ? '去扫码 →' : '查看进度 →'}
                      </span>
                    </div>

                    {shownLocations.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5 text-xs">
                        <MapPin className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
                        {shownLocations.map(code => (
                          <span key={code} className="rounded-md bg-muted px-1.5 py-0.5 font-mono font-medium text-foreground">
                            {code}
                          </span>
                        ))}
                        {extraLocCount > 0 && (
                          <span className="text-muted-foreground">等 {locations.length} 个库位</span>
                        )}
                      </div>
                    )}

                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-muted/45 px-2.5 py-1.5 text-xs tabular-nums">
                      <span className="text-foreground">
                        账面 <strong>{formatQty(it.bookQty)}</strong> {it.unit}
                      </span>
                      <span className="text-muted-foreground">
                        {it.bookContainerCount} 个在库条码
                        {(it.bookLooseBoxCount ?? 0) > 0 && `（含 ${it.bookLooseBoxCount} 散件盒）`}
                      </span>
                    </div>
                  </div>
                </button>
              )
            })}
          </div>
        )}

        {doneItems.length > 0 && (
          <div className="space-y-2 pt-1">
            {!allScanned && (
              <button
                type="button"
                aria-expanded={doneItemsOpen}
                onClick={() => setDoneItemsOpen(v => !v)}
                className="flex min-h-11 w-full items-center justify-between rounded-xl border border-border/70 bg-muted/40 px-3.5 py-2 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="tabular-nums">{canUpdateCheck ? '已盘商品，点此复查重扫' : '已盘商品，查看进度'}（{doneItems.length} 种）</span>
                {doneItemsOpen
                  ? <ChevronUp className="h-4 w-4 shrink-0" aria-hidden="true" />
                  : <ChevronDown className="h-4 w-4 shrink-0" aria-hidden="true" />}
              </button>
            )}
            {(allScanned || doneItemsOpen) && (
              <div className="space-y-2.5">
                {doneItems.map(it => {
                  const diff = it.actualQty != null ? roundQuantity(it.actualQty - it.bookQty) : 0
                  const specLine = [it.articleNumber, it.spec, it.color].filter(Boolean).join(' / ')
                  const locations = it.locations ?? []
                  const shownLocations = locations.slice(0, 3)
                  const extraLocCount = Math.max(0, locations.length - shownLocations.length)
                  return (
                    <button
                      key={it.id}
                      type="button"
                      disabled={entryBlocked}
                      onClick={() => openItemScan(it)}
                      className="block w-full rounded-2xl border border-success/30 bg-success/5 p-3.5 text-left transition-all motion-reduce:transition-none hover:border-primary/40 motion-safe:active:scale-[0.99] disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <div className="space-y-2 text-left">
                        <div className="flex items-start justify-between gap-2.5">
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-mono text-sm font-bold text-foreground [overflow-wrap:anywhere]">
                                {it.productCode}
                              </span>
                              <SoftStatusLabel
                                label={diff === 0 ? '账实一致' : (diff > 0 ? `盘盈 +${formatQty(diff)}` : `盘亏 ${formatQty(diff)}`)}
                                tone={diff === 0 ? 'success' : 'warning'}
                              />
                            </div>
                            <p className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">{it.productName}</p>
                            {specLine && (
                              <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{specLine}</p>
                            )}
                          </div>
                          <span className="shrink-0 pt-0.5 text-xs font-semibold text-primary">
                            {canUpdateCheck ? '重扫 →' : '查看进度 →'}
                          </span>
                        </div>

                        {shownLocations.length > 0 && (
                          <div className="flex flex-wrap items-center gap-1.5 text-xs">
                            <MapPin className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
                            {shownLocations.map(code => (
                              <span key={code} className="rounded-md bg-muted px-1.5 py-0.5 font-mono font-medium text-foreground">
                                {code}
                              </span>
                            ))}
                            {extraLocCount > 0 && (
                              <span className="text-muted-foreground">等 {locations.length} 个库位</span>
                            )}
                          </div>
                        )}

                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-muted/45 px-2.5 py-1.5 text-xs tabular-nums">
                          <span className="text-foreground">
                            实盘 <strong className={diff === 0 ? 'text-success-ink' : 'text-warning-ink'}>{formatQty(it.actualQty!)}</strong> {it.unit}
                            <span className="text-muted-foreground"> / 账面 {formatQty(it.bookQty)}</span>
                          </span>
                          <span className="text-muted-foreground">
                            已扫 {it.scannedContainerCount}/{it.bookContainerCount} 条码
                          </span>
                        </div>
                      </div>
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        )}
        </>
        )}
        {[1, 4, 5].includes(detail.status) && cancelTask}
      </div>
      {workMode === 'location' && allItems.length > 0 && canUpdateCheck && (
        <PdaBottomBar>
          <PdaScanner
            onScan={handleLocationCodeScan}
            placeholder="扫描库位条码或输入库位码（如 R… / A01-01）"
            busy={locChecking}
            disabled={locChecking || writeBlocked}
          />
        </PdaBottomBar>
      )}
      {canUpdateCheck && allItems.length > 0 && pendingItems.length === 0 && (
        <PdaBottomBar>
          <Button
            type="button"
            size="pda"
            className="w-full"
            disabled={writeBlocked || hasLocked || lifecycleBusy || unconfirmedSurplusTotal > 0}
            onClick={async () => {
              if (writeBlocked || !isCurrent()) return
              setLifecycleBusy(true)
              try {
                await requestCheckApprovalApi(checkId)
                if (!isCurrent()) return
                ok('已提交审批')
                navigate('/pda/stockcheck')
              } catch (e: unknown) {
                err(formatPdaActionError(e, '提交审批失败，请重试'))
              } finally {
                setLifecycleBusy(false)
              }
            }}
          >
            {lifecycleBusy
              ? '提交中…'
              : unconfirmedSurplusTotal > 0
                ? `还有 ${unconfirmedSurplusTotal} 个盘盈新条码未复扫确认`
                : '提交审批'}
          </Button>
        </PdaBottomBar>
      )}
      {canApproveCheck && detail.reviewVersion && (
        <PdaBottomBar>
          <div className="grid grid-cols-2 gap-2">
            <StockcheckDecision label="驳回重盘" confirm="确认驳回" destructive disabled={decisionBlocked}
              description={`将 ${detail.checkNo} 退回现场重新盘点，库存暂不变动。`}
              onConfirm={async key => {
                if (!isCurrent()) return
                await rejectCheckDiffApi(checkId, '盘点结果已驳回，请重新核对', detail.reviewVersion!, key)
                if (isCurrent()) navigate('/pda/stockcheck')
              }} />
            <StockcheckDecision label="确认盘点结果" confirm="确认通过" variant="default"
              description={`${detail.checkNo} 共 ${allItems.length} 种商品，${doneItems.filter(it => it.actualQty !== it.bookQty).length} 种有差异。确认后由有权限的人员执行落账。`}
              disabled={decisionBlocked || !allScanned || unconfirmedSurplusTotal > 0}
              onConfirm={async key => {
                if (!isCurrent()) return
                await approveCheckDiffApi(checkId, detail.reviewVersion!, key)
                if (isCurrent()) navigate('/pda/stockcheck')
              }} />
          </div>
        </PdaBottomBar>
      )}
      {Number(detail?.status) === 5 && canSubmitCheck && (
        <PdaBottomBar>
          <Button
            type="button"
            size="pda"
            className="w-full"
            disabled={writeBlocked || hasLocked || lifecycleBusy}
            onClick={async () => {
              if (writeBlocked || !isCurrent()) return
              setLifecycleBusy(true)
              try {
                await submitCheckApi(checkId)
                if (!isCurrent()) return
                ok('盘点已执行落账，库存已同步')
                navigate('/pda/stockcheck')
              } catch (e: unknown) {
                err(formatPdaActionError(e, '执行盘点落账失败，请重试'))
              } finally {
                setLifecycleBusy(false)
              }
            }}
          >
            {lifecycleBusy ? '执行落账中…' : '执行盘点落账'}
          </Button>
        </PdaBottomBar>
      )}
    </div>
  )
}

export default function PdaStockcheckPage() {
  const { id } = useParams<{ id?: string }>()
  const scope = useStockcheckScope()
  return id
    ? <CheckWork key={`${scope}:${id}`} scope={scope} checkId={Number(id)} />
    : <CheckList key={scope} scope={scope} />
}
