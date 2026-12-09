/**
 * PDA 扫码盘点（文档13 §4.3）
 * 路由：/pda/stockcheck（进行中的盘点单）、/pda/stockcheck/:id（逐商品扫容器码）
 *
 * 盘点一律扫容器码：
 *  - 个体条码（一件一码）：扫到即计 1，没扫到的判盘亏；
 *  - 数量容器（库存条码/散件盒）：扫码后填该容器实盘数（预填账面数，多数情况一扫即过）。
 * 实盘数不是人填的总数，而是各容器实盘之和，由扫码集派生。
 * 仓库端只负责如实扫，盈亏判定与提交在 ERP 侧（守 docs/claude-md-archive-2026-09-04.md「仓库端只执行不决策」）。
 *
 * 提交为**整行替换语义**：一次提交该商品扫到的全部容器，天然幂等，断网重来直接重扫覆盖。
 */
import { useState, useCallback, useEffect, useMemo, useRef } from 'react'
import { AlertTriangle, ChevronDown, ChevronUp, CircleCheck, MapPin, ScanSearch, Trash2 } from 'lucide-react'
import { useParams, useNavigate } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import PdaHeader, { PdaRefreshButton } from '@/components/pda/PdaHeader'
import PdaCard from '@/components/pda/PdaCard'
import PdaTaskListCard from '@/components/pda/PdaTaskListCard'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaDialog from '@/components/pda/PdaDialog'
import PdaSegmentedControl from '@/components/pda/PdaSegmentedControl'
import PdaScanner, { type PdaScanOutcome } from '@/components/pda/PdaScanner'
import PdaFlash from '@/components/pda/PdaFlash'
import PdaCriticalActionNotice from '@/components/pda/PdaCriticalActionNotice'
import { PdaEmptyCard, PdaListSkeleton, PdaLoading, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { PdaTaskState } from '@/components/pda/PdaTaskState'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import { useCriticalPdaAction } from '@/hooks/useCriticalPdaAction'
import { getPendingScanChecksApi, getScanCheckItemsApi, saveCheckItemScansApi, saveCheckLocationScansApi } from '@/api/stockcheck'
import { getContainerByBarcodeApi } from '@/api/inventory'
import { getLocationByCodeApi } from '@/api/locations'
import type { PendingScanCheck, SaveLocationScansResult, ScanCheckItem, ScanCheckScopeLocation } from '@/types/stockcheck'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import { formatPdaActionError, formatPdaErrorMessage } from '@/utils/displayFormatters'
import { useProductQtyPolicies } from '@/hooks/useProductQtyPolicies'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { qty as formatQty } from '@/lib/format'
import { qtyStep, quantityInputError, roundQuantity } from '@/lib/qtyStep'

interface ScannedContainer {
  barcode: string
  individual: boolean
  isLooseBox: boolean
  locationCode?: string | null
  bookQty: number | null
  countedQty: number
  countedQtyText: string
}

interface PendingLooseBoxPrompt {
  barcode: string
  locationCode: string | null
  bookQty: number | null
  productId?: number
  productName?: string
  unit?: string
}

interface LocationScannedContainer extends ScannedContainer {
  productId: number
  productCode: string
  productName: string
  unit: string
  expectedLocationCode: string | null
  locationMismatch: boolean
  outOfScope: boolean
}

function checkTypeMeta(c: PendingScanCheck): { label: string; tone: 'warning' | 'info' | 'draft' } {
  if (c.sourceType === 'shortage_review') return { label: '异常抽盘', tone: 'warning' }
  if (c.scopeType === 'location') return { label: c.scopeValue ? `按库位·${c.scopeValue}` : '按库位抽盘', tone: 'info' }
  if (c.checkType === 2) return { label: c.scopeValue ? `分批·${c.scopeValue}类` : '分批盘点', tone: 'info' }
  return { label: '全盘', tone: 'draft' }
}

function CheckListCard({ c, onOpen }: { c: PendingScanCheck; onOpen: () => void }) {
  const allScanned = c.itemCount > 0 && c.pendingCount === 0
  const doneCount = Math.max(0, c.itemCount - c.pendingCount)
  const pct = c.itemCount > 0 ? Math.min(100, Math.round((doneCount / c.itemCount) * 100)) : 0
  const typeMeta = checkTypeMeta(c)

  return (
    <PdaTaskListCard
      code={c.checkNo}
      badges={<SoftStatusLabel label={typeMeta.label} tone={typeMeta.tone} className="shrink-0" />}
      actionLabel={c.itemCount > 0 ? (allScanned ? '复查 →' : '去盘点 →') : undefined}
      meta={[c.warehouseName, c.operatorName ? `经办人 ${c.operatorName}` : null].filter(Boolean).join(' · ')}
      remark={c.remark}
      notice={c.itemCount === 0 ? (
        // 空盘点单（历史数据）：在 PDA 上明说无法盘点，并指出收口入口，
        // 不要显示「待盘 0/0」这种看不出怎么办的状态（2026-09-17 验收 ISSUE-009）。
        <div className="rounded-lg bg-warning/10 px-2.5 py-1.5 text-xs font-medium text-warning-ink">
          无盘点明细 · 请在 ERP 取消后重建
        </div>
      ) : undefined}
      progress={c.itemCount > 0 ? {
        summary: `已盘 ${doneCount} / ${c.itemCount} 种${c.totalBookQty != null ? ` · 账面 ${formatQty(c.totalBookQty)}` : ''}`,
        trailing: allScanned ? '已扫完 · 待 ERP 提交' : `待盘 ${c.pendingCount} 种`,
        trailingTone: allScanned ? 'success' : 'warning',
        pct,
        barTone: allScanned ? 'success' : 'primary',
      } : null}
      time={c.createdAt}
      onClick={onOpen}
    />
  )
}

// ── 待盘点单列表 ──
function CheckList() {
  const navigate = useNavigate()
  const isOnline = useNetworkStatus() === 'online'
  const [scannedOpen, setScannedOpen] = useState(false)
  const { data, isLoading, isFetching, isError, refetch } = useQuery({
    queryKey: ['pda-stockcheck-pending'],
    // 重进列表必须立刻取最新数据（2026-09-17 验收 ISSUE-017：新派发单据长时间看不到）
    refetchOnMount: 'always',
    queryFn: () => getPendingScanChecksApi().then(r => r ?? []),
    refetchInterval: isOnline ? 15_000 : false,
  })
  const list: PendingScanCheck[] = data ?? []
  const activeChecks = list.filter(c => c.pendingCount > 0 || c.itemCount === 0)
  const scannedChecks = list.filter(c => c.itemCount > 0 && c.pendingCount === 0)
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
            description="请在 ERP 下发盘点单后再回来扫码。"
          />
        )}
        {!isLoading && !isError && activeChecks.length === 0 && scannedChecks.length > 0 && (
          <PdaEmptyCard
            icon={<ScanSearch className="h-12 w-12 text-success-ink" />}
            title="当前盘点单均已扫完"
            description="等待 ERP 端核对并提交盘点结果；如需复查重扫可展开下方记录。"
          />
        )}
        {!isLoading && !isError && activeChecks.length > 0 && (
          <div className="space-y-2.5">
            <p className="text-xs text-muted-foreground tabular-nums">{activeChecks.length} 张待盘点单</p>
            {activeChecks.map(c => (
              <CheckListCard key={c.id} c={c} onOpen={() => navigate(`/pda/stockcheck/${c.id}`)} />
            ))}
          </div>
        )}
        {!isLoading && !isError && scannedChecks.length > 0 && (
          <div className="space-y-2 pt-1">
            <button
              type="button"
              aria-expanded={scannedOpen}
              onClick={() => setScannedOpen(v => !v)}
              className="flex min-h-11 w-full items-center justify-between rounded-xl border border-border/70 bg-muted/40 px-3.5 py-2 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className="tabular-nums">已扫完，待 ERP 提交（{scannedChecks.length} 单）</span>
              {scannedOpen
                ? <ChevronUp className="h-4 w-4 shrink-0" aria-hidden="true" />
                : <ChevronDown className="h-4 w-4 shrink-0" aria-hidden="true" />}
            </button>
            {scannedOpen && (
              <div className="space-y-2.5">
                {scannedChecks.map(c => (
                  <CheckListCard key={c.id} c={c} onOpen={() => navigate(`/pda/stockcheck/${c.id}`)} />
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

// ── 单盘点单作业：选商品 → 逐只扫容器码 → 提交该商品 ──
function CheckWork({ checkId }: { checkId: number }) {
  const navigate = useNavigate()
  const { flash, ok, err, warn } = usePdaFeedback()
  const [workMode, setWorkMode] = useState<'item' | 'location'>('item')
  const modeInitializedRef = useRef(false)
  const [activeItem, setActiveItem] = useState<ScanCheckItem | null>(null)
  const [activeLocation, setActiveLocation] = useState<ScanCheckScopeLocation | null>(null)
  const [locScanned, setLocScanned] = useState<LocationScannedContainer[]>([])
  const [locZeroConfirmOpen, setLocZeroConfirmOpen] = useState(false)
  const [leaveLocConfirmOpen, setLeaveLocConfirmOpen] = useState(false)
  const [locChecking, setLocChecking] = useState(false)
  const [pendingLocLooseBox, setPendingLocLooseBox] = useState<PendingLooseBoxPrompt | null>(null)
  const [locLooseBoxQtyInput, setLocLooseBoxQtyInput] = useState('')
  const [locLooseBoxQtyError, setLocLooseBoxQtyError] = useState<string | null>(null)
  // 「只能整数」的商品把实盘数量框的 step 切成 1（迁移 254）
  const activeProductIds = useMemo(() => {
    const ids: Array<number | undefined> = [activeItem?.productId, pendingLocLooseBox?.productId]
    for (const s of locScanned) ids.push(s.productId)
    return ids
  }, [activeItem?.productId, locScanned, pendingLocLooseBox?.productId])
  const allowDecimalOf = useProductQtyPolicies(activeProductIds)
  const [scanned, setScanned] = useState<ScannedContainer[]>([])
  const [checking, setChecking] = useState(false)
  const [zeroSubmitConfirmOpen, setZeroSubmitConfirmOpen] = useState(false)
  const [leaveItemConfirmOpen, setLeaveItemConfirmOpen] = useState(false)
  const [pendingLooseBox, setPendingLooseBox] = useState<PendingLooseBoxPrompt | null>(null)
  const [looseBoxQtyInput, setLooseBoxQtyInput] = useState('')
  const [looseBoxQtyError, setLooseBoxQtyError] = useState<string | null>(null)
  const [itemTab, setItemTab] = useState<'pending' | 'done' | 'all'>('pending')

  const { data: detail, isLoading, isFetching, isError, refetch } = useQuery({
    queryKey: ['pda-stockcheck', checkId],
    queryFn: () => getScanCheckItemsApi(checkId),
  })

  useEffect(() => {
    if (!detail || modeInitializedRef.current) return
    modeInitializedRef.current = true
    if (detail.scopeType === 'location') {
      setWorkMode('location')
    }
  }, [detail])

  const locSaveAction = useCriticalPdaAction<SaveLocationScansResult>({
    action: `stockcheck.loc-scan.${checkId}`,
    requestAction: 'stockcheck.loc-scan',
    label: `库位盘点 ${detail?.checkNo || ''}`,
    onConfirmed: (data) => {
      const msg = data.mismatchCount > 0
        ? `库位 ${data.locationCode} 已提交 ${data.savedCount} 个条码（发现 ${data.mismatchCount} 个串位货）`
        : `库位 ${data.locationCode} 已提交 ${data.savedCount} 个条码`
      if (data.mismatchCount > 0) warn?.(msg)
      else ok(msg)
      setActiveLocation(null)
      setLocScanned([])
      refetch()
    },
    retryExecutor: (record, requestKey, config) => {
      const locationId = Number(record.metadata?.locationId)
      const body = record.metadata?.requestBody as { scans: { barcode: string; countedQty?: number }[] } | undefined
      if (!locationId || record.metadata?.checkId !== checkId || !body || !Array.isArray(body.scans)) {
        throw Error('原库位盘点内容不完整，请只查询并核对原操作')
      }
      return saveCheckLocationScansApi(checkId, locationId, body.scans, requestKey, config)
    },
  })

  const saveAction = useCriticalPdaAction<{ scannedContainers: number; actualQty: number; bookQty: number; diffQty: number }>({
    action: `stockcheck.scan.${checkId}`,
    requestAction: 'stockcheck.scan',
    label: `扫码盘点 ${detail?.checkNo || ''}`,
    onConfirmed: (data) => {
      ok(`已记录 ${data.scannedContainers} 个条码、实盘 ${data.actualQty}（账面 ${data.bookQty}，差异 ${data.diffQty > 0 ? '+' : ''}${data.diffQty}）`)
      setActiveItem(null)
      setScanned([])
      refetch()
    },
    retryExecutor: (record, requestKey, config) => {
      const itemId = Number(record.metadata?.itemId)
      const body = record.metadata?.requestBody as { scans: { barcode: string; countedQty?: number }[] } | undefined
      if (!itemId || record.metadata?.checkId !== checkId || !body || !Array.isArray(body.scans)) throw Error('原盘点内容不完整，请只查询并核对原操作')
      return saveCheckItemScansApi(checkId, itemId, body.scans, requestKey, config)
    },
  })

  // 扫到容器码：先查容器——个体直接计 1；整件预填账面剩余、现场可改；散件盒必须现场清点并手动输入实盘数（绝不预填账面数）
  const addContainer = useCallback(async (raw: string): Promise<PdaScanOutcome> => {
    const bc = raw.trim()
    if (!bc || !activeItem || checking || pendingLooseBox) return 'ignored'
    if (scanned.some(s => s.barcode.toUpperCase() === bc.toUpperCase())) {
      err(`条码 ${bc} 已扫过`)
      return 'rejected'
    }
    setChecking(true)
    try {
      const d = await getContainerByBarcodeApi(bc, { skipGlobalError: true })
      if (detail?.warehouseId != null && d.warehouseId != null && Number(d.warehouseId) !== Number(detail.warehouseId)) {
        err(`条码 ${bc} 属于「${d.warehouseName || '其他仓库'}」，与当前盘点仓库「${detail.warehouseName}」不一致`)
        return 'rejected'
      }
      if (d.productId !== activeItem.productId) {
        err(`条码 ${bc} 不是商品「${activeItem.productName}」的库存条码`)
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
        setScanned(prev => [...prev, { barcode: d.barcode, individual: true, isLooseBox: false, locationCode: d.locationCode ?? null, bookQty: 1, countedQty: 1, countedQtyText: '1' }])
        ok(`单件 ${d.barcode} 计 1（已扫 ${scanned.length + 1} 个）`)
      } else if (isLooseBox) {
        setScanned(prev => [...prev, { barcode: d.barcode, individual: false, isLooseBox: true, locationCode: d.locationCode ?? null, bookQty: d.remainingQty, countedQty: 0, countedQtyText: '' }])
        setPendingLooseBox({ barcode: d.barcode, locationCode: d.locationCode ?? null, bookQty: d.remainingQty })
        setLooseBoxQtyInput('')
        setLooseBoxQtyError(null)
        ok(`已扫散件盒 ${d.barcode}，请现场清点盒内数量并输入`)
      } else {
        setScanned(prev => [...prev, { barcode: d.barcode, individual: false, isLooseBox: false, locationCode: d.locationCode ?? null, bookQty: d.remainingQty, countedQty: d.remainingQty, countedQtyText: String(d.remainingQty) }])
        ok(`已扫 ${d.barcode}（账面 ${d.remainingQty}，请核对实物数量）`)
      }
      return 'accepted'
    } catch (e: unknown) {
      err(formatPdaActionError(e, '条码查询失败'))
      return 'rejected'
    } finally {
      setChecking(false)
    }
  }, [activeItem, checking, detail, pendingLooseBox, scanned, err, ok])

  const requestLeaveActiveItem = useCallback(() => {
    if (saveAction.phase === 'submitting' || saveAction.confirming || Boolean(saveAction.pendingRecord)) {
      err(saveAction.blockedReason || '盘点正在提交或待确认，暂不能退出当前商品')
      return
    }
    if (scanned.length > 0) {
      setLeaveItemConfirmOpen(true)
      return
    }
    setActiveItem(null)
    setScanned([])
  }, [err, saveAction.blockedReason, saveAction.confirming, saveAction.pendingRecord, saveAction.phase, scanned.length])

  const requestLeaveActiveLocation = useCallback(() => {
    if (locSaveAction.phase === 'submitting' || locSaveAction.confirming || Boolean(locSaveAction.pendingRecord)) {
      err(locSaveAction.blockedReason || '库位盘点正在提交或待确认，暂不能退出')
      return
    }
    if (locScanned.length > 0) {
      setLeaveLocConfirmOpen(true)
      return
    }
    setActiveLocation(null)
    setLocScanned([])
  }, [err, locSaveAction.blockedReason, locSaveAction.confirming, locSaveAction.pendingRecord, locSaveAction.phase, locScanned.length])

  useEffect(() => {
    const onHardwareBack = (event: Event) => {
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
      setLooseBoxQtyError(`实盘数量不能大于账面数 ${pendingLooseBox.bookQty}（若盘盈请联系 ERP 调整）`)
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
  }, [activeItem, allowDecimalOf, looseBoxQtyInput, ok, pendingLooseBox])

  const submit = useCallback(() => {
    if (!activeItem) return
    if (saveAction.submitBlocked) { err(saveAction.blockedReason || '当前不可提交'); return }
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
    const requestBody = { scans: scanned.map(s => s.individual ? { barcode: s.barcode } : { barcode: s.barcode, countedQty: roundQuantity(Number(s.countedQtyText.trim())) }) }
    saveAction.run(
      (requestKey, config, metadata) => saveCheckItemScansApi(checkId, Number(metadata!.itemId), (metadata!.requestBody as typeof requestBody).scans, requestKey, config),
      { checkId, itemId: activeItem.id, productName: activeItem.productName, requestBody },
    ).catch((e: unknown) => err(formatPdaErrorMessage((e as { message?: string })?.message, '记录失败，请重试')))
  }, [activeItem, allowDecimalOf, scanned, checkId, saveAction, err])

  const itemByProductId = useMemo(
    () => new Map((detail?.items ?? []).map((it) => [it.productId, it])),
    [detail?.items],
  )

  const openLocationScan = useCallback((loc: ScanCheckScopeLocation) => {
    if (locSaveAction.submitBlocked || saveAction.submitBlocked) return
    setActiveLocation(loc)
    setPendingLocLooseBox(null)
    setLocLooseBoxQtyInput('')
    setLocLooseBoxQtyError(null)
    // 断点续扫：回显本库位此前已提交的条码
    const restored: LocationScannedContainer[] = []
    for (const it of detail?.items ?? []) {
      for (const s of it.scans ?? []) {
        if (s.scannedLocationId === loc.id) {
          restored.push({
            barcode: s.barcode,
            individual: s.individual,
            isLooseBox: s.containerKind === 'plastic_box' || /^B/i.test(s.barcode),
            locationCode: loc.code,
            expectedLocationCode: s.expectedLocationCode ?? s.locationCode ?? null,
            locationMismatch: Boolean(s.locationMismatch),
            outOfScope: false,
            productId: it.productId,
            productCode: it.productCode,
            productName: it.productName,
            unit: it.unit,
            bookQty: s.containerBookQty ?? null,
            countedQty: s.countedQty,
            countedQtyText: String(s.countedQty),
          })
        }
      }
    }
    setLocScanned(restored)
  }, [detail?.items, locSaveAction.submitBlocked, saveAction.submitBlocked])

  const handleLocationCodeScan = useCallback(async (raw: string): Promise<PdaScanOutcome> => {
    const lookupCode = raw.trim()
    if (!lookupCode || !detail || locChecking) return 'ignored'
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
      if (!loc) {
        err(`未找到库位 ${lookupCode}，请核对库位条码`)
        return 'rejected'
      }
      if (loc.warehouseId != null && Number(loc.warehouseId) !== Number(detail.warehouseId)) {
        err(`库位 ${loc.code} 不属于当前盘点仓库「${detail.warehouseName}」`)
        return 'rejected'
      }
      const existing = (detail.scopeLocations ?? []).find((l) => l.id === loc.id)
      openLocationScan(existing ?? { id: loc.id, code: loc.code, name: null, expectedContainers: [] })
      ok(`已进入库位 ${loc.code} 盘点`)
      return 'accepted'
    } catch (e: unknown) {
      err(formatPdaActionError(e, '库位查询失败'))
      return 'rejected'
    } finally {
      setLocChecking(false)
    }
  }, [detail, err, locChecking, ok, openLocationScan])

  const addLocationContainer = useCallback(async (raw: string): Promise<PdaScanOutcome> => {
    const bc = raw.trim()
    if (!bc || !activeLocation || locChecking || pendingLocLooseBox) return 'ignored'
    if (locScanned.some((s) => s.barcode.toUpperCase() === bc.toUpperCase())) {
      err(`条码 ${bc} 已扫过`)
      return 'rejected'
    }
    setLocChecking(true)
    try {
      const d = await getContainerByBarcodeApi(bc, { skipGlobalError: true })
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
        barcode: d.barcode,
        individual: Boolean(d.individual),
        isLooseBox,
        locationCode: activeLocation.code,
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
      err(formatPdaActionError(e, '条码查询失败'))
      return 'rejected'
    } finally {
      setLocChecking(false)
    }
  }, [activeLocation, detail, err, itemByProductId, locChecking, locScanned, ok, pendingLocLooseBox, warn])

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
      setLocLooseBoxQtyError(`实盘数量不能大于账面数 ${pendingLocLooseBox.bookQty}（若盘盈请联系 ERP 调整）`)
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
  }, [allowDecimalOf, locLooseBoxQtyInput, ok, pendingLocLooseBox])

  const submitLocationScans = useCallback(() => {
    if (!activeLocation) return
    if (locSaveAction.submitBlocked) { err(locSaveAction.blockedReason || '当前不可提交'); return }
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
    const requestBody = {
      scans: inScopeList.map((s) => (
        s.individual ? { barcode: s.barcode } : { barcode: s.barcode, countedQty: roundQuantity(Number(s.countedQtyText.trim())) }
      )),
    }
    locSaveAction.run(
      (requestKey, config, metadata) => saveCheckLocationScansApi(
        checkId,
        Number(metadata!.locationId),
        (metadata!.requestBody as typeof requestBody).scans,
        requestKey,
        config,
      ),
      { checkId, locationId: activeLocation.id, locationCode: activeLocation.code, requestBody },
    ).catch((e: unknown) => err(formatPdaErrorMessage((e as { message?: string })?.message, '库位盘点提交失败，请重试')))
  }, [activeLocation, allowDecimalOf, checkId, err, locSaveAction, locScanned])

  const uncountedLooseBoxes = useMemo(
    () => scanned.filter(s => s.isLooseBox && s.countedQtyText.trim() === ''),
    [scanned],
  )
  const uncountedLocLooseBoxes = useMemo(
    () => locScanned.filter(s => !s.outOfScope && s.isLooseBox && s.countedQtyText.trim() === ''),
    [locScanned],
  )
  const totalCounted = useMemo(() => roundQuantity(scanned.reduce((sum, s) => sum + (s.countedQtyText.trim() === '' ? 0 : s.countedQty), 0)), [scanned])
  const diffPreview = useMemo(() => {
    if (!activeItem) return null
    return roundQuantity(totalCounted - activeItem.bookQty)
  }, [activeItem, totalCounted])

  const recoveryNotice = <PdaCriticalActionNotice blockedReason={saveAction.blockedReason} pendingRecord={saveAction.pendingRecord}
    confirming={saveAction.confirming} phase={saveAction.phase} phaseMessage={saveAction.phaseMessage} lastErrorMessage={saveAction.lastErrorMessage}
    onConfirm={() => { void saveAction.confirmPending() }} onRetry={saveAction.canRetry ? () => { void saveAction.retryPending().catch(e => err(e.message)) } : undefined}
    onClear={() => saveAction.clearPending()}
    onDismissError={() => saveAction.clearError()} />

  const locRecoveryNotice = <PdaCriticalActionNotice blockedReason={locSaveAction.blockedReason} pendingRecord={locSaveAction.pendingRecord}
    confirming={locSaveAction.confirming} phase={locSaveAction.phase} phaseMessage={locSaveAction.phaseMessage} lastErrorMessage={locSaveAction.lastErrorMessage}
    onConfirm={() => { void locSaveAction.confirmPending() }} onRetry={locSaveAction.canRetry ? () => { void locSaveAction.retryPending().catch(e => err(e.message)) } : undefined}
    onClear={() => locSaveAction.clearPending()}
    onDismissError={() => locSaveAction.clearError()} />

  if (isLoading) return <div className="flex min-h-screen flex-col bg-background"><PdaHeader title="扫码盘点" onBack={() => navigate('/pda/stockcheck')} /><div className="mx-auto w-full max-w-md p-4">{recoveryNotice}{locRecoveryNotice}<PdaLoading /></div></div>
  if (isError) return <div className="min-h-screen bg-background"><PdaHeader title="扫码盘点" onBack={() => navigate('/pda/stockcheck')} /><div className="mx-auto max-w-md p-4">{recoveryNotice}{locRecoveryNotice}<PdaQueryError onRetry={() => { void refetch() }} /></div></div>
  if (!detail) return (
    <PdaTaskState
      title="盘点单不存在"
      notice={recoveryNotice}
      description="未找到该盘点单，请返回列表刷新查看。"
      actionText="返回盘点列表"
      onAction={() => navigate('/pda/stockcheck')}
    />
  )

  // ── 作业中（按库位模式）：扫描本库位全部在架条码并自动抓串位货 ──
  if (activeLocation) {
    const expectedList = activeLocation.expectedContainers ?? []
    const scannedCodeSet = new Set(locScanned.map((s) => s.barcode.toUpperCase()))
    const matchedExpectedCount = expectedList.filter((e) => scannedCodeSet.has(e.barcode.toUpperCase())).length
    const locMismatchCount = locScanned.filter((s) => s.locationMismatch).length
    const inScopeCount = locScanned.filter((s) => !s.outOfScope).length
    return (
      <div className="flex min-h-screen flex-col bg-background">
        <PdaHeader
          title={`库位 ${activeLocation.code}`}
          subtitle={detail.checkNo}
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
          {locRecoveryNotice}

          <PdaCard padding="sm" className="space-y-2">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-foreground">本库位账面应有（{matchedExpectedCount}/{expectedList.length}）</span>
              {locMismatchCount > 0 && (
                <SoftStatusLabel label={`发现串位 ${locMismatchCount}`} tone="warning" />
              )}
            </div>
            {expectedList.length === 0 ? (
              <p className="text-xs text-muted-foreground">系统记录本库位当前无本盘点单商品；若货架上有实物，直接扫码即可抓出串位货。</p>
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
                请扫描本库位货架上的全部库存条码（I…）和散件盒条码（B…）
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
                        <button
                          type="button"
                          aria-label={`移除 ${s.barcode}`}
                          className="inline-flex min-h-9 min-w-9 shrink-0 items-center justify-center rounded-lg px-2 text-xs text-destructive-ink hover:bg-destructive/10"
                          disabled={locSaveAction.submitBlocked}
                          onClick={() => setLocScanned((prev) => prev.filter((x) => x.barcode !== s.barcode))}
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </div>
                      {!s.outOfScope && !s.individual && (
                        <div className="flex items-center justify-between gap-2 border-t border-border/50 pt-2 text-xs">
                          <span className="font-medium text-foreground">{s.isLooseBox ? '盒内实盘' : '实盘数量'}</span>
                          <div className="flex items-center gap-2">
                            <Input
                              quantity
                              type="number"
                              inputMode={allowDecimal ? 'decimal' : 'numeric'}
                              min={0}
                              max={s.bookQty ?? undefined}
                              step={qtyStep(allowDecimal)}
                              placeholder={s.isLooseBox ? '请清点输入' : undefined}
                              data-scanner-manual="true"
                              aria-label={`${s.barcode} 库位实盘数量`}
                              className="min-h-10 w-24 bg-background text-right font-mono text-sm font-semibold tabular-nums"
                              disabled={locSaveAction.submitBlocked}
                              value={s.countedQtyText}
                              onChange={(e) => {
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
        </div>

        <PdaBottomBar>
          <Button
            size="pda"
            className="w-full font-semibold tabular-nums"
            disabled={locSaveAction.submitBlocked || locSaveAction.phase === 'submitting' || locChecking}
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
            disabled={locChecking || locSaveAction.submitBlocked || Boolean(pendingLocLooseBox)}
          />
        </PdaBottomBar>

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
                  type="number"
                  inputMode={allowDecimalOf(pendingLocLooseBox.productId) ? 'decimal' : 'numeric'}
                  min={0}
                  max={pendingLocLooseBox.bookQty ?? undefined}
                  step={qtyStep(allowDecimalOf(pendingLocLooseBox.productId))}
                  placeholder="请点此输入实盘数量"
                  data-scanner-manual="true"
                  aria-label={`清点库位散件盒 ${pendingLocLooseBox.barcode} 实盘数量`}
                  className="min-h-12 bg-background text-right font-mono text-lg font-bold tabular-nums"
                  value={locLooseBoxQtyInput}
                  onChange={(e) => { setLocLooseBoxQtyInput(e.target.value); if (locLooseBoxQtyError) setLocLooseBoxQtyError(null) }}
                  onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); confirmLocLooseBoxQty() } }}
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
                <Button variant="destructive" size="pda" className="flex-1" onClick={() => { setLeaveLocConfirmOpen(false); setActiveLocation(null); setLocScanned([]) }}>放弃并返回</Button>
              </div>
            }
          />
        )}
      </div>
    )
  }

  // ── 作业中：某商品逐只扫容器 ──
  if (activeItem) {
    const allowDecimal = allowDecimalOf(activeItem.productId)
    const specLine = [activeItem.articleNumber, activeItem.spec, activeItem.color].filter(Boolean).join(' · ')
    const locations = activeItem.locations ?? []
    const isMatched = diffPreview === 0 && (scanned.length > 0 || activeItem.bookQty === 0)
    const diffTone = diffPreview == null || diffPreview === 0
      ? (isMatched ? 'bg-success/10 text-success-ink' : 'bg-muted/50 text-muted-foreground')
      : diffPreview > 0
        ? 'bg-success/10 text-success-ink'
        : 'bg-warning/10 text-warning-ink'
    return (
      <div className="flex min-h-screen flex-col bg-background">
        <PdaHeader
          title={activeItem.productCode || '盘点作业'}
          subtitle={detail.checkNo}
          progress={activeItem.bookContainerCount > 0 ? {
            current: Math.min(scanned.length, activeItem.bookContainerCount),
            total: activeItem.bookContainerCount,
            label: '条码进度',
          } : undefined}
          backLabel="← 商品列表"
          onBack={requestLeaveActiveItem}
        />
        <PdaFlash flash={flash} />

        {/* 商品与仓库上下文条 */}
        <div className="w-full border-b border-border bg-muted/40">
          <div className="mx-auto flex max-w-md flex-wrap items-center justify-between gap-2 px-4 py-2 text-xs">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              {detail.warehouseName && (
                <span className="rounded-md bg-primary/10 px-2 py-0.5 font-semibold text-primary">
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
        </div>

        <div className="max-w-md mx-auto flex-1 space-y-3 overflow-y-auto px-4 py-3.5 w-full">
          {recoveryNotice}

          {/* 盘点实盘 / 账面 / 差异概览卡 */}
          <PdaCard padding="sm" className="space-y-2.5">
            <div className="grid grid-cols-3 gap-2 text-center tabular-nums">
              <div className="rounded-xl bg-primary/10 px-2 py-2">
                <p className="text-xs text-primary/80">实盘{activeItem.unit ? ` (${activeItem.unit})` : ''}</p>
                <p className="mt-0.5 text-base font-bold text-primary">{formatQty(totalCounted)}</p>
              </div>
              <div className="rounded-xl bg-muted/50 px-2 py-2">
                <p className="text-xs text-muted-foreground">账面{activeItem.unit ? ` (${activeItem.unit})` : ''}</p>
                <p className="mt-0.5 text-base font-bold text-foreground">{formatQty(activeItem.bookQty)}</p>
              </div>
              <div className={`rounded-xl px-2 py-2 ${diffTone}`}>
                <p className="text-xs opacity-80">差异</p>
                <p className="mt-0.5 text-base font-bold">
                  {diffPreview == null || diffPreview === 0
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

            <p className="text-xs leading-5 text-muted-foreground">
              未扫条码将判为盘亏，请扫齐在架实物；整件默认账面数（少货可改），散件盒须现场清点并手动输入实盘数量。
            </p>
          </PdaCard>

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
                <p className="text-sm font-medium text-foreground">等待扫描在架条码</p>
                <p className="mt-1 text-xs text-muted-foreground">请用扫码枪逐个扫描库存条码或散件盒条码</p>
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
                        <button
                          type="button"
                          aria-label={`移除 ${s.barcode}`}
                          className="inline-flex min-h-9 min-w-9 shrink-0 items-center justify-center gap-1 rounded-lg px-2 text-xs text-destructive-ink hover:bg-destructive/10 active:bg-destructive/15 disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          disabled={saveAction.submitBlocked}
                          onClick={() => { if (!saveAction.submitBlocked) setScanned(prev => prev.filter(x => x.barcode !== s.barcode)) }}
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>移除</span>
                        </button>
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
                                type="number"
                                inputMode={allowDecimal ? 'decimal' : 'numeric'}
                                min={0}
                                max={s.bookQty ?? undefined}
                                step={qtyStep(allowDecimal)}
                                placeholder={s.isLooseBox ? '请清点输入' : undefined}
                                data-scanner-manual="true"
                                aria-label={`${s.barcode} 实盘数量`}
                                className={`min-h-10 w-28 bg-background text-right font-mono text-base font-semibold tabular-nums ${
                                  isUncountedLoose ? 'border-warning focus-visible:ring-warning' : ''
                                }`}
                                disabled={saveAction.submitBlocked}
                                value={s.countedQtyText}
                                onChange={e => {
                                  if (saveAction.submitBlocked) return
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

        <PdaBottomBar>
          <Button
            size="pda"
            className="w-full font-semibold tabular-nums"
            disabled={saveAction.submitBlocked || saveAction.phase === 'submitting' || checking}
            onClick={() => {
              if (scanned.length === 0) setZeroSubmitConfirmOpen(true)
              else void submit()
            }}
          >
            {saveAction.phase === 'submitting'
              ? '提交中…'
              : uncountedLooseBoxes.length > 0
                ? `还有 ${uncountedLooseBoxes.length} 个散件盒待输入实盘数`
                : `提交本商品（${scanned.length} 个条码 / 实盘 ${formatQty(totalCounted)}）`}
          </Button>
          <PdaScanner
            onScan={addContainer}
            placeholder="扫描在架库存条码或散件盒条码"
            busy={checking}
            disabled={checking || saveAction.submitBlocked || Boolean(pendingLooseBox)}
          />
        </PdaBottomBar>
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
                  type="number"
                  inputMode={allowDecimal ? 'decimal' : 'numeric'}
                  min={0}
                  max={pendingLooseBox.bookQty ?? undefined}
                  step={qtyStep(allowDecimal)}
                  placeholder="请点此输入实盘数量"
                  data-scanner-manual="true"
                  aria-label={`清点散件盒 ${pendingLooseBox.barcode} 实盘数量`}
                  className="min-h-12 bg-background text-right font-mono text-lg font-bold tabular-nums"
                  value={looseBoxQtyInput}
                  onChange={e => {
                    setLooseBoxQtyInput(e.target.value)
                    if (looseBoxQtyError) setLooseBoxQtyError(null)
                  }}
                  onKeyDown={e => {
                    if (e.key === 'Enter') {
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
                    setActiveItem(null)
                    setScanned([])
                  }}
                >
                  放弃并返回
                </Button>
              </div>
            }
          />
        )}
      </div>
    )
  }

  // ── 商品列表 ──
  const allItems = detail.items
  const pendingItems = allItems.filter(it => it.actualQty == null)
  const doneItems = allItems.filter(it => it.actualQty != null)
  const allScanned = allItems.length > 0 && pendingItems.length === 0
  const effectiveTab = itemTab === 'pending' && allScanned ? 'all' : itemTab
  const visibleItems = effectiveTab === 'pending'
    ? pendingItems
    : effectiveTab === 'done'
      ? doneItems
      : allItems

  const openItemScan = (it: ScanCheckItem) => {
    if (saveAction.submitBlocked) return
    setActiveItem(it)
    setPendingLooseBox(null)
    setLooseBoxQtyInput('')
    setLooseBoxQtyError(null)
    // 断点续扫：回显已扫集（整行替换语义要求带全量重提交）
    setScanned(it.scans.map(s => ({
      barcode: s.barcode,
      individual: s.individual,
      isLooseBox: s.containerKind === 'plastic_box' || /^B/i.test(s.barcode),
      locationCode: s.locationCode ?? null,
      bookQty: s.containerBookQty ?? null,
      countedQty: s.countedQty,
      countedQtyText: String(s.countedQty),
    })))
  }

  return (
    <div className="flex min-h-screen flex-col bg-background">
      <PdaHeader
        title={detail.checkNo}
        subtitle={detail.warehouseName}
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
        {locRecoveryNotice}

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
                <p className="font-semibold text-success-ink">本盘点单已全部扫完</p>
                <p className="mt-0.5 text-muted-foreground">等待 ERP 核对提交；如需复查可点下方商品重扫。</p>
              </div>
            </div>
            <Button size="sm" variant="outline" className="shrink-0" onClick={() => navigate('/pda/stockcheck')}>
              返回
            </Button>
          </div>
        )}

        {workMode === 'location' && allItems.length > 0 ? (
          <div className="space-y-2.5">
            <p className="text-xs leading-5 text-muted-foreground">
              点选下方库位，或直接扫描货架库位条码进入盘点；扫到非本库位登记的实物时会自动标出「串位」。
            </p>
            {(detail.scopeLocations ?? []).length === 0 ? (
              <PdaCard>
                <p className="py-6 text-center text-xs text-muted-foreground">
                  当前盘点商品暂无登记库位，请直接用下方扫码框扫库位条码进入，或切换至「按商品」模式。
                </p>
              </PdaCard>
            ) : (
              (detail.scopeLocations ?? []).map((loc) => {
                const scannedHere = detail.items.flatMap((it) => it.scans).filter((s) => s.scannedLocationId === loc.id)
                const mismatchHere = scannedHere.filter((s) => s.locationMismatch).length
                return (
                  <button
                    key={loc.id}
                    type="button"
                    disabled={locSaveAction.submitBlocked}
                    onClick={() => openLocationScan(loc)}
                    className={`block w-full rounded-2xl border p-3.5 text-left transition-all hover:border-primary/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                      scannedHere.length > 0 ? 'border-success/35 bg-success/5' : 'border-border bg-card'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <MapPin className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
                        <span className="font-mono text-base font-bold text-foreground">{loc.code}</span>
                        {mismatchHere > 0 && <SoftStatusLabel label={`串位 ${mismatchHere}`} tone="warning" />}
                      </div>
                      <span className="shrink-0 text-xs font-semibold text-primary">
                        {scannedHere.length > 0 ? '复扫 →' : '扫本位 →'}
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
        {allItems.length > 0 && (
          <PdaSegmentedControl
            ariaLabel="商品盘点状态筛选"
            value={effectiveTab}
            onChange={setItemTab}
            options={[
              { value: 'pending', label: `待盘 (${pendingItems.length})` },
              { value: 'done', label: `已盘 (${doneItems.length})` },
              { value: 'all', label: `全部 (${allItems.length})` },
            ]}
          />
        )}

        {allItems.length === 0 && (
          <PdaEmptyCard
            icon={<ScanSearch className="h-12 w-12 text-muted-foreground" />}
            title="该盘点单没有明细"
            description="请在 ERP 取消后重新生成盘点单。"
          />
        )}

        {allItems.length > 0 && visibleItems.length === 0 && (
          <PdaCard>
            <p className="py-6 text-center text-xs text-muted-foreground">
              {effectiveTab === 'done' ? '暂无已盘商品，请先选择待盘商品扫码。' : '当前分类暂无商品。'}
            </p>
          </PdaCard>
        )}

        <div className="space-y-2.5">
          {visibleItems.map(it => {
            const done = it.actualQty != null
            const diff = done && it.actualQty != null ? roundQuantity(it.actualQty - it.bookQty) : 0
            const specLine = [it.articleNumber, it.spec, it.color].filter(Boolean).join(' / ')
            const locations = it.locations ?? []
            const shownLocations = locations.slice(0, 3)
            const extraLocCount = Math.max(0, locations.length - shownLocations.length)
            return (
              <button
                key={it.id}
                type="button"
                disabled={saveAction.submitBlocked}
                onClick={() => openItemScan(it)}
                className={`block w-full rounded-2xl border p-3.5 text-left transition-all motion-reduce:transition-none hover:border-primary/40 motion-safe:active:scale-[0.99] disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  done ? 'border-success/30 bg-success/5' : 'border-border bg-card'
                }`}
              >
                <div className="space-y-2 text-left">
                  <div className="flex items-start justify-between gap-2.5">
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono text-sm font-bold text-foreground [overflow-wrap:anywhere]">
                          {it.productCode}
                        </span>
                        {done ? (
                          <SoftStatusLabel
                            label={diff === 0 ? '账实一致' : (diff > 0 ? `盘盈 +${formatQty(diff)}` : `盘亏 ${formatQty(diff)}`)}
                            tone={diff === 0 ? 'success' : 'warning'}
                          />
                        ) : (
                          <SoftStatusLabel label="待盘" tone="draft" />
                        )}
                      </div>
                      <p className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">{it.productName}</p>
                      {specLine && (
                        <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{specLine}</p>
                      )}
                    </div>
                    <span className="shrink-0 pt-0.5 text-xs font-semibold text-primary">
                      {done ? '重扫 →' : '去扫码 →'}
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
                    {done ? (
                      <>
                        <span className="text-foreground">
                          实盘 <strong className={diff === 0 ? 'text-success-ink' : 'text-warning-ink'}>{formatQty(it.actualQty!)}</strong> {it.unit}
                          <span className="text-muted-foreground"> / 账面 {formatQty(it.bookQty)}</span>
                        </span>
                        <span className="text-muted-foreground">
                          已扫 {it.scannedContainerCount}/{it.bookContainerCount} 条码
                        </span>
                      </>
                    ) : (
                      <>
                        <span className="text-foreground">
                          账面 <strong>{formatQty(it.bookQty)}</strong> {it.unit}
                        </span>
                        <span className="text-muted-foreground">
                          {it.bookContainerCount} 个在库条码
                          {(it.bookLooseBoxCount ?? 0) > 0 && `（含 ${it.bookLooseBoxCount} 散件盒）`}
                        </span>
                      </>
                    )}
                  </div>
                </div>
              </button>
            )
          })}
        </div>
        </>
        )}
      </div>
      {workMode === 'location' && allItems.length > 0 && (
        <PdaBottomBar>
          <PdaScanner
            onScan={handleLocationCodeScan}
            placeholder="扫描库位条码或输入库位码（如 R… / A01-01）"
            busy={locChecking}
            disabled={locChecking || locSaveAction.submitBlocked}
          />
        </PdaBottomBar>
      )}
    </div>
  )
}

export default function PdaStockcheckPage() {
  const { id } = useParams<{ id?: string }>()
  return id ? <CheckWork key={id} checkId={Number(id)} /> : <CheckList />
}
