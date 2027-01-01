/**
 * PDA 期初核实页  /pda/stock-init
 *
 * 消费 ERP 库存导入生成的待核清单（stock_init_batches）：
 * - 已有库存盘差：展开到本仓逐只未锁定在库条码，必须逐箱扫码核实或显式登记缺失原因，禁止漏扫静默清零；
 * - 期初建账：扫库位码建标、打印贴标并逐一复扫确认；
 * - 全部核实并复扫后提交 ERP 确认差异（1/2 → 5 → 6），ERP 确认通过后再由本仓 PDA 单事务落账（6 → 3）。
 */
import { pdaWorkRead } from '@/hooks/usePdaWorkResume'
import { progressPercent } from '@/lib/progressPercent'
import { useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import { usePdaWorkQuery, usePdaWorkScope, type PdaWorkScope } from '@/hooks/usePdaWorkScope'
import { AlertTriangle, ClipboardCheck, CircleCheck, MapPin, Trash2 } from 'lucide-react'
import PdaHeader, { PdaRefreshButton } from '@/components/pda/PdaHeader'
import PdaTaskListCard from '@/components/pda/PdaTaskListCard'
import PdaScanner, { type PdaScanOutcome } from '@/components/pda/PdaScanner'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaDialog from '@/components/pda/PdaDialog'
import PdaFlash from '@/components/pda/PdaFlash'
import PdaManualPrintButton from '@/components/pda/PdaManualPrintButton'
import PdaSection from '@/components/pda/PdaSection'
import { PdaEmptyCard, PdaListSkeleton, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { Button } from '@/components/ui/button'
import { pdaQuantityInput } from '@/lib/pdaInput'
import { Input } from '@/components/ui/input'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { usePdaRole } from '@/hooks/usePdaRole'
import { PERMISSIONS } from '@/lib/permission-codes'
import { hasInitReviewVersion, sameInitReview } from '@/lib/stockInitReview'
import { getLocationByCodeApi } from '@/api/locations'
import { getContainerByBarcodeApi } from '@/api/inventory'
import {
  getPendingStockInitBatchesApi,
  confirmStockInitScanBarcodeApi,
  requestStockInitApprovalApi,
  type StockInitBatch,
  type StockInitBookContainer,
  type StockInitItem,
  type StockInitScan,
} from '@/api/stock-init'
import { useStockInitWork } from './useStockInitWork'
import { qty as formatQty } from '@/lib/format'
import { roundQuantity } from '@/lib/qtyStep'
import { formatPdaActionError } from '@/utils/displayFormatters'
import StockInitSaveReview from './StockInitSaveReview'
import { confirmedInitScan, initBoxIssue, matchesInitLocation, useInitScanGuard } from './stockInitScan'
import { captureInitReview, stockInitItemProgress, stockInitProgress } from './stockInitProgress'

const MAX_TWO_DECIMAL_RE = /^\d+(\.\d{1,2})?$/

function parseStrictQty(raw: string, { allowZero }: { allowZero: boolean }): number | null {
  const s = raw.trim()
  if (!s || !MAX_TWO_DECIMAL_RE.test(s)) return null
  const n = Number(s)
  if (!Number.isFinite(n)) return null
  if (allowZero ? n < 0 : n <= 0) return null
  return roundQuantity(n)
}

export default function PdaStockInitPage() {
  const scope = usePdaWorkScope()
  return <StockInitWorkspace key={scope.key} scope={scope} />
}

function StockInitWorkspace({ scope }: { scope: PdaWorkScope }) {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const isOnline = useNetworkStatus() === 'online'
  const { can } = usePdaRole()
  const canExecute = can(PERMISSIONS.STOCK_INIT_EXECUTE)
  const { flash, ok, err, warn } = usePdaFeedback()

  const [selection, setSelection] = useState<ReturnType<typeof captureInitReview> | null>(null)
  const reviewedVersion = selection?.version ?? ''
  const [activeItem, setActiveItem] = useState<StockInitItem | null>(null)
  const allowDecimal = activeItem?.allowDecimalQty !== false
  const [selectedLocation, setSelectedLocation] = useState<{ id: number; code: string } | null>(null)
  const [newQtyInput, setNewQtyInput] = useState('')
  const [newContainers, setNewContainers] = useState<Array<{ locationId: number; locationCode: string; qty: number }>>([])
  const [keptNewScans, setKeptNewScans] = useState<StockInitScan[]>([])
  const [existingScans, setExistingScans] = useState<Array<{
    reverified?: boolean
    containerId: number
    barcode: string
    bookQty: number
    qtyInput: string
  }>>([])
  const [missingScans, setMissingScans] = useState<Array<{
    reverified?: boolean
    containerId: number
    barcode: string
    bookQty: number
    reason: string
  }>>([])
  const [missingTarget, setMissingTarget] = useState<StockInitBookContainer | null>(null)
  const [missingReasonInput, setMissingReasonInput] = useState('')
  const [reviewOpen, setReviewOpen] = useState(false)
  const [confirmZero, setConfirmZero] = useState(false)
  const [zeroReason, setZeroReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [reloadReason, setReloadReason] = useState<string | null>(null)
  const actionRef = useRef(false)

  const { cacheKey, query } = usePdaWorkQuery(scope, {
    queryKey: ['pda-stock-init-pending'],
    queryFn: getPendingStockInitBatchesApi,
    refetchOnMount: 'always',
    ...pdaWorkRead,
    refetchInterval: isOnline ? 15_000 : false,
  })

  const ownsBatch = (b: StockInitBatch) => scope.config._pdaWarehouseId == null || b.warehouseId === scope.config._pdaWarehouseId
  const batches = (query.data ?? []).filter(ownsBatch)
  const cachedBatch = (id: number) => qc.getQueryData<StockInitBatch[]>(cacheKey)?.find(b => b.id === id && ownsBatch(b))
  const batch: StockInitBatch | null = selection != null
    ? (batches.find(b => b.id === selection.id) ?? null)
    : null

  const work = useStockInitWork({
    batchId: batch?.id,
    itemId: batch && activeItem?.batchId === batch.id ? activeItem.id : undefined,
    scope,
    canExecute,
    onError: err,
    onRecovered: result => {
      if ('itemId' in result) {
        ok(`已确认期初核实保存成功，实盘 ${formatQty(result.verifiedQty)}${result.createdBarcodes.length ? '，请核对最新条码和复扫状态' : ''}`)
        setActiveItem(current => current?.batchId === result.batchId && current.id === result.itemId ? null : current)
      } else {
        ok(`期初批次 ${result.batchNo} 已确认落账，无需重复执行`)
        setSelection(current => current?.id === result.id ? null : current)
        setActiveItem(current => current?.batchId === result.id ? null : current)
      }
      void query.refetch()
      void qc.invalidateQueries({ queryKey: ['pda-todo-counts'] })
    },
    onRejected: message => {
      err(message)
      if (activeItem) setReloadReason('已确认原核实未保存，请加载最新记录重新核实。')
      void query.refetch()
    },
  })

  // 当前编辑内容只绑定打开时的版本。轮询发现新记录时提示核对，不能把新版本套到旧输入上。
  const canProcess = canExecute && !!batch && !batch.warehouseDeleted && hasInitReviewVersion(batch)
  const editable = canProcess && (batch.status === 1 || batch.status === 2)
  const scanVisible = useInitScanGuard(editable ? activeItem : null)
  const latestItem = batch?.items.find(i => i.id === activeItem?.id)
  const refreshNotice = reloadReason ?? (activeItem && !activeItem.formalVersion
    ? '缺少期初核实版本，请刷新明细。'
    : activeItem && latestItem?.formalVersion !== activeItem.formalVersion
      ? '期初明细或在库条码已更新，请重新核实。'
      : null)

  const openItem = (item: StockInitItem) => {
    setReviewOpen(false)
    setReloadReason(null)
    setActiveItem(item)
    setSelectedLocation(null)
    setNewQtyInput(item.targetQty > 0 ? String(item.targetQty) : '')
    setNewContainers([])
    setKeptNewScans(item.scans.filter(s => s.entryType === 'new_container'))
    const bookById = new Map((item.bookContainers ?? []).map(b => [b.containerId, b]))
    // 发生漂移的原箱绝不预填为「已扫核实」，必须由现场重新扫码或重新登记缺失，旧记录仅作为参考依据展示
    const driftedIdSet = new Set((item.driftedBoxes ?? []).map(d => d.containerId))
    const initExisting: typeof existingScans = item.scans
      .filter(s => !item.evidenceInvalid && s.entryType === 'existing' && !driftedIdSet.has(s.containerId))
      .map(s => ({
        containerId: s.containerId,
        barcode: s.barcode,
        bookQty: bookById.get(s.containerId)?.remainingQty ?? s.qty,
        qtyInput: String(s.qty),
        reverified: false,
      }))
    const initMissing: typeof missingScans = item.scans
      .filter(s => !item.evidenceInvalid && s.entryType === 'missing' && !driftedIdSet.has(s.containerId))
      .map(s => ({
        containerId: s.containerId,
        barcode: s.barcode,
        bookQty: bookById.get(s.containerId)?.remainingQty ?? 0,
        reason: s.missingReason || '现场盘亏缺失',
        reverified: false,
      }))

    setExistingScans(initExisting)
    // 核实后新上架的箱子不在旧快照里，不能沿用上轮的整行零实盘确认。
    const zeroConfirmed = !item.evidenceInvalid && Boolean(item.zeroConfirmed) && driftedIdSet.size === 0
      && initMissing.length === bookById.size && initMissing.every(s => bookById.has(s.containerId))
    setMissingScans(zeroConfirmed ? [] : initMissing)
    setConfirmZero(zeroConfirmed)
    setZeroReason(zeroConfirmed ? (initMissing[0]?.reason ?? '') : '')
    setMissingTarget(null)
    setMissingReasonInput('')
  }

  const refetchItem = async (item: StockInitItem) => {
    if (!scope.current()) return null
    const refreshed = await query.refetch()
    if (!scope.current() || refreshed.isError) return null
    return refreshed.data?.find(b => b.id === item.batchId && ownsBatch(b))?.items.find(i => i.id === item.id) ?? null
  }

  const reloadItem = async () => {
    if (!activeItem || busy || actionRef.current) return
    actionRef.current = true
    setBusy(true)
    try {
      const freshItem = await refetchItem(activeItem)
      if (!scope.current()) return
      if (freshItem?.formalVersion) openItem(freshItem)
      else err('无法加载最新核实记录，本机输入已保留，请稍后重试')
    } finally {
      actionRef.current = false
      setBusy(false)
    }
  }

  const currentItem = () => {
    if (!batch || !activeItem || !scope.current() || !scanVisible()) return false
    const current = cachedBatch(batch.id)
    if (!current || current.warehouseId !== batch.warehouseId || current.warehouseDeleted
      || !hasInitReviewVersion(current) || (current.status !== 1 && current.status !== 2)) return false
    const item = current.items.find(row => row.id === activeItem.id)
    return !!item && item.batchId === batch.id && item.formalVersion === activeItem.formalVersion
  }

  const handleItemScan = async (raw: string): Promise<PdaScanOutcome> => {
    if (!editable || work.locked || !activeItem || activeItem.batchId !== batch.id || busy || actionRef.current || refreshNotice || !isOnline || confirmZero || reviewOpen || missingTarget) return 'ignored'
    const code = raw.trim().toUpperCase()
    if (!code) return 'rejected'
    if (!currentItem()) return 'ignored'
    actionRef.current = true
    setBusy(true)
    try {
      const newLabel = keptNewScans.find(s => s.barcode.toUpperCase() === code)
      if (newLabel) {
        if (newLabel.labelConfirmedAt) {
          warn(`条码 ${newLabel.barcode} 已复扫`)
          return 'ignored'
        }
        const result = await confirmStockInitScanBarcodeApi(batch.id, newLabel.id, code, scope.config)
        if (!scope.current() || !scanVisible()) return 'ignored'
        const freshItem = await refetchItem(activeItem)
        if (!scope.current() || !scanVisible()) return 'ignored'
        const confirmed = confirmedInitScan(activeItem, freshItem, newLabel, result)
        if (!confirmed || !freshItem) {
          setReloadReason('复扫结果与当前记录不一致，请加载最新记录核对。')
          return 'rejected'
        }
        setActiveItem(freshItem)
        setKeptNewScans(prev => prev.map(s => s.id === newLabel.id ? confirmed : s))
        ok(`期初新建条码 ${newLabel.barcode} 已复扫确认`)
        return 'accepted'
      }

      const box = activeItem.bookContainers?.find(b => b.barcode.toUpperCase() === code)
      if (!box) {
        // 商品清单优先。B-01 等库位码不能仅凭首字母判成库存条码。
        if (/^[IB]\d{6,}$/.test(code)) {
          err(`条码 ${code} 不在当前应核清单，请核对商品或刷新记录`)
          return 'rejected'
        }
        setSelectedLocation(null)
        const loc = await getLocationByCodeApi(code, { ...scope.config, params: { warehouseId: batch.warehouseId } })
        if (!currentItem()) return 'ignored'
        if (!matchesInitLocation(loc, code, batch.warehouseId)) {
          err('未找到本仓匹配的启用库位，请核对后重扫')
          return 'rejected'
        }
        setSelectedLocation({ id: loc.id, code: loc.code })
        ok(`已选库位 ${loc.code}，请确认数量并添加建标箱`)
        return 'accepted'
      }

      const c = await getContainerByBarcodeApi(code, scope.config)
      if (!currentItem()) return 'ignored'
      const message = initBoxIssue(box, c, activeItem, batch.warehouseId)
      if (message) {
        setReloadReason(message)
        err(message)
        return 'rejected'
      }
      if (existingScans.some(s => s.containerId === c.containerId)) {
        warn(`条码 ${c.barcode} 已扫入`)
        return 'ignored'
      }
      setConfirmZero(false)
      setMissingScans(prev => prev.filter(m => m.containerId !== c.containerId))
      setExistingScans(prev => [...prev, {
        containerId: c.containerId, barcode: c.barcode, bookQty: c.remainingQty, qtyInput: String(c.remainingQty), reverified: true,
      }])
      ok(`已扫入已有箱码 ${c.barcode}（账面 ${formatQty(c.remainingQty)}${activeItem.unit}）`)
      return 'accepted'
    } catch (e: unknown) {
      if (!scope.current() || !scanVisible()) return 'ignored'
      err(formatPdaActionError(e, '识别条码失败，请核对后重扫'))
      return 'rejected'
    } finally {
      actionRef.current = false
      setBusy(false)
    }
  }

  const addNewContainerDraft = () => {
    if (!selectedLocation) {
      err('请先扫描目标库位码')
      return
    }
    const q = parseStrictQty(newQtyInput, { allowZero: false })
    if (q == null || (!allowDecimal && !Number.isInteger(q))) {
      err(allowDecimal ? '请输入大于 0 且最多两位小数的建标数量' : '建标数量须为正整数')
      return
    }
    setConfirmZero(false)
    setNewContainers(prev => [...prev, { locationId: selectedLocation.id, locationCode: selectedLocation.code, qty: q }])
    setNewQtyInput('')
    ok(`已添加期初建标箱：库位 ${selectedLocation.code} × ${formatQty(q)}`)
  }

  const confirmMarkMissing = () => {
    if (!missingTarget || !editable || !activeItem || activeItem.batchId !== batch.id) return
    const reason = missingReasonInput.trim()
    if (!reason) {
      err('请填写缺失/盘亏原因')
      return
    }
    const target = missingTarget
    setConfirmZero(false)
    setExistingScans(prev => prev.filter(x => x.containerId !== target.containerId))
    setMissingScans(prev => [
      ...prev.filter(x => x.containerId !== target.containerId),
      {
        containerId: target.containerId,
        barcode: target.barcode,
        bookQty: target.remainingQty,
        reason,
        reverified: true,
      },
    ])
    setMissingTarget(null)
    setMissingReasonInput('')
    ok(`已登记条码 ${target.barcode} 缺失（待保存后提报 ERP 审批）`)
  }

  const toggleConfirmZero = () => {
    // 暂停逐箱录入，取消勾选时恢复草稿。确认保存前不改变保留标签集合。
    setConfirmZero(prev => !prev)
  }

  const keptIds = new Set(confirmZero ? [] : keptNewScans.map(scan => scan.id))
  const removedLabels = activeItem?.scans.filter(scan => scan.entryType === 'new_container' && !keptIds.has(scan.id)) ?? []
  const zeroExplanation = zeroReason.trim() || '现场确认零实盘'

  const handleSaveItemVerify = async (reviewed = false) => {
    if (!editable || work.locked || !activeItem || activeItem.batchId !== batch.id || busy || actionRef.current || !isOnline || refreshNotice) return
    if (!currentItem()) return
    const parsedExisting: Array<{ containerId: number; qty: number; reverified?: boolean }> = []
    for (const s of confirmZero ? [] : existingScans) {
      const q = parseStrictQty(s.qtyInput, { allowZero: true })
      if (q == null || (!allowDecimal && !Number.isInteger(q))) {
        err(`箱码 ${s.barcode} 的实盘数量${allowDecimal ? '须为非负数且最多两位小数' : '须为非负整数'}`)
        return
      }
      parsedExisting.push({ containerId: s.containerId, qty: q, reverified: Boolean(s.reverified) })
    }
    const bookList = activeItem.bookContainers ?? []
    if (!confirmZero && bookList.length > 0) {
      const accounted = new Set([
        ...parsedExisting.map(s => s.containerId),
        ...missingScans.map(m => m.containerId),
      ])
      const unscanned = bookList.filter(b => !accounted.has(b.containerId))
      if (unscanned.length > 0) {
        err(`尚有 ${unscanned.length} 个在库条码（如 ${unscanned[0].barcode}）未核实，请逐箱扫码或登记缺失原因`)
        return
      }
    }
    const hasAnyEntries = parsedExisting.length > 0 || missingScans.length > 0 || keptNewScans.length > 0 || newContainers.length > 0
    if (!hasAnyEntries && !confirmZero) {
      err('请先扫码核实、登记缺失、添加期初建标，或勾选「确认零实盘」后再保存')
      return
    }
    if (confirmZero && bookList.length > 0 && !zeroReason.trim()) {
      err('当前存在在库条码，确认零实盘时请填写盘亏原因')
      return
    }

    if (!reviewed && (confirmZero || removedLabels.length > 0)) {
      setReviewOpen(true)
      return
    }
    setReviewOpen(false)
    actionRef.current = true
    setBusy(true)
    try {
      const res = await work.submit({
        kind: 'verify', batchId: batch.id, batchNo: batch.batchNo, warehouseId: batch.warehouseId,
        itemId: activeItem.id, productCode: activeItem.productCode, unit: activeItem.unit,
        keptQuantities: confirmZero ? [] : keptNewScans.map(scan => scan.qty),
        payload: {
          expectedFormalVersion: activeItem.formalVersion,
          existingScans: parsedExisting,
          missingScans: confirmZero ? [] : missingScans.map(m => ({ containerId: m.containerId, reason: m.reason, reverified: Boolean(m.reverified) })),
          newContainers: confirmZero ? [] : newContainers.map(n => ({ locationId: n.locationId, qty: n.qty })),
          keepScanIds: [...keptIds],
          confirmZero,
          zeroReason: confirmZero ? zeroExplanation : null,
        },
      }, currentItem)
      if (!res || !('itemId' in res) || !scope.current() || !scanVisible()) return
      setNewContainers([])
      ok(res.createdBarcodes.length > 0
        ? '逐箱核实已保存，请核对最新条码和复扫状态'
        : confirmZero
          ? `商品「${activeItem.productName}」已登记零实盘（待 ERP 确认）`
          : `商品「${activeItem.productName}」逐箱核实已保存（实盘 ${formatQty(res.verifiedQty)}${activeItem.unit}）`)
      const freshItem = await refetchItem(activeItem)
      if (!scope.current() || !scanVisible()) return
      if (freshItem) {
        openItem(freshItem)
      } else {
        setReloadReason('已保存，未能刷新核实记录，请重新加载。')
      }
    } catch (e: unknown) {
      if (!scope.current() || !scanVisible()) return
      const code = (e as { code?: string } | null)?.code
      if (code === 'FORMAL_SCANS_CHANGED' || code === 'FORMAL_VERSION_REQUIRED') {
        setReloadReason('本次未保存，期初明细或在库条码已更新，请重新核实。')
        void query.refetch()
        return
      }
      err(formatPdaActionError(e, '保存核实结果失败，请重试'))
    } finally {
      actionRef.current = false
      setBusy(false)
    }
  }

  const progress = batch && !activeItem ? stockInitProgress(batch, canExecute) : null
  const batchBlocked = busy || work.locked || query.isError || query.isFetching || !isOnline
  const reviewChanged = !!batch && progress?.ready && batch.reviewVersion !== reviewedVersion
  const reviewVisible = (displayed: StockInitBatch) => {
    if (!scope.current()) return false
    const current = cachedBatch(displayed.id)
    return sameInitReview(displayed, current) && stockInitProgress(current, canExecute).ready
  }
  const handleBatchAction = async () => {
    if (!canProcess || !progress?.ready || progress.notice || batchBlocked || actionRef.current || reviewChanged) return
    if (!reviewVisible(batch)) return
    if (!editable && !progress.approved) return
    actionRef.current = true
    setBusy(true)
    try {
      if (progress.approved) {
        const result = await work.submit({
          kind: 'complete', batchId: batch.id, batchNo: batch.batchNo, warehouseId: batch.warehouseId,
          expectedReviewVersion: reviewedVersion,
        }, () => reviewVisible(batch))
        if (!result || !scope.current()) return
        ok(`期初批次 ${batch.batchNo} 已按 ERP 确认结果执行落账`)
      } else {
        await requestStockInitApprovalApi(batch.id, reviewedVersion, scope.config)
        if (!scope.current()) return
        ok(`期初批次 ${batch.batchNo} 已提交 ERP 确认，审批通过后再执行落账`)
      }
      setSelection(null)
      setActiveItem(null)
      void qc.invalidateQueries({ queryKey: ['pda-todo-counts'] })
    } catch (e: unknown) {
      if (!scope.current()) return
      err(formatPdaActionError(e, progress.approved
        ? '期初落账失败，请核对 ERP 确认状态或核实依据是否变化'
        : '提交 ERP 确认失败，请核对是否还有未核实商品或未复扫新条码'))
    } finally {
      if (scope.current()) await query.refetch()
      actionRef.current = false
      setBusy(false)
    }
  }

  if (batch && activeItem?.batchId === batch.id) {
    // 原回执只能证明当时建标。同事可能已在提交和重新读取之间作废旧标。
    const printJobIds = keptNewScans
      .map(s => s.printJobId)
      .filter((id): id is number => id != null && id > 0)
    const unconfirmedNew = keptNewScans.filter(s => !s.labelConfirmedAt)
    const withoutPrintJob = unconfirmedNew.filter(scan => !scan.printJobId).length
    const bookList = activeItem.bookContainers ?? []
    const existingById = new Map(existingScans.map(s => [s.containerId, s]))
    const missingById = new Map(missingScans.map(m => [m.containerId, m]))
    const driftedById = new Map((activeItem.driftedBoxes ?? []).map(d => [d.containerId, d]))
    const prevScanById = new Map(
      activeItem.scans
        .filter(s => s.entryType === 'existing' || s.entryType === 'missing')
        .map(s => [s.containerId, s]),
    )
    const unscannedBookCount = confirmZero
      ? 0
      : bookList.filter(b => !existingById.has(b.containerId) && !missingById.has(b.containerId)).length
    const hasEntries = existingScans.length > 0 || missingScans.length > 0 || keptNewScans.length > 0 || newContainers.length > 0
    const canSave = editable && (confirmZero || (hasEntries && unscannedBookCount === 0))

    return (
      <div className="flex min-h-screen flex-1 flex-col bg-background">
        <PdaHeader
          title={editable ? '期初逐箱核实' : '期初核实记录'}
          subtitle={activeItem.productName}
          onBack={() => { if (!busy && !work.confirming) setActiveItem(null) }}
          right={<PdaRefreshButton loading={query.isFetching} onRefresh={() => query.refetch()} />}
        />
        <PdaFlash flash={flash?.msg === refreshNotice ? null : flash} />
        {work.notice && <div className="px-4 pt-3">{work.notice}</div>}
        {batch.warehouseDeleted && (
          <p className="mx-auto w-full max-w-md px-4 pt-3 text-sm text-warning-ink">仓库已删除，仅可查看原核实记录。</p>
        )}
        {!work.locked && !batch.warehouseDeleted && refreshNotice && (
          <div role="alert" className="mx-auto w-full max-w-md space-y-2 border-b border-warning/40 bg-warning/10 px-4 py-3 text-xs text-warning-ink">
            <p className="font-semibold">{refreshNotice}</p>
            <p>本页输入仍保留，加载后将以最新记录替换。</p>
            <Button type="button" variant="outline" size="pda" className="w-full" disabled={busy || !isOnline} onClick={() => { void reloadItem() }}>
              加载最新记录并重新核实
            </Button>
          </div>
        )}
        <fieldset disabled={busy || work.locked || Boolean(refreshNotice)} className="mx-auto w-full min-w-0 max-w-md flex-1 space-y-3 px-4 py-4">
          <div className="rounded-2xl border border-border bg-card p-3.5 text-xs space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono text-sm font-semibold">{activeItem.productCode}</span>
              <SoftStatusLabel label={activeItem.itemMode === 'opening' ? '期初建账' : '已有库存盘差'} tone={activeItem.itemMode === 'opening' ? 'info' : 'warning'} />
            </div>
            <p className="font-medium text-foreground">{activeItem.productName}</p>
            <p className="text-muted-foreground tabular-nums">
              导入目标：{formatQty(activeItem.targetQty)} {activeItem.unit} · 原账面数据：{formatQty(activeItem.bookQtySnapshot)} {activeItem.unit}
            </p>
            {!editable && (
              <p className="font-medium tabular-nums">
                {activeItem.verifiedQty == null
                  ? '尚无实核数量'
                  : `实核 ${formatQty(activeItem.verifiedQty)} ${activeItem.unit}${activeItem.zeroConfirmed ? '（零实盘）' : ''}`}
              </p>
            )}
          </div>

          {!batch.warehouseDeleted && !refreshNotice && !confirmZero && printJobIds.length > 0 && (
            <PdaManualPrintButton jobIds={printJobIds} label="打印新建期初条码标签" />
          )}

          {activeItem.evidenceInvalid && (
            <p role="alert" className="rounded-xl border border-warning/40 bg-warning/10 px-3.5 py-2.5 text-xs text-warning-ink">
              上次核实依据不完整，原记录仅供参考。
              {editable && !refreshNotice && '请按当前清单逐箱重核，核对已建标签。'}
            </p>
          )}

          {(activeItem.driftedBoxes?.length ?? 0) > 0 && (
            <div role="alert" className="rounded-2xl border border-warning/40 bg-warning/10 px-3.5 py-2.5 text-xs text-warning-ink space-y-1">
              <p className="font-semibold">检测到 {activeItem.driftedBoxes!.length} 只原箱在核实后发生变动：</p>
              {activeItem.driftedBoxes!.map(d => (
                <p key={d.containerId} className="font-mono [overflow-wrap:anywhere]">
                  {d.barcode}（原核 {formatQty(d.expectedQty)} · {d.reason}）
                </p>
              ))}
              {editable && !refreshNotice && <p className="text-muted-foreground">请按下方最新本仓在库条码清单重新扫码或登记缺失。</p>}
            </div>
          )}

          {bookList.length > 0 && (
            <PdaSection title={`本仓应核在库条码（共 ${bookList.length} 箱${unscannedBookCount > 0 ? ` · 待核 ${unscannedBookCount}` : ' · 已全核'}）`}>
              <ul className="divide-y divide-border/60 p-3 space-y-2.5 text-xs">
                {bookList.map(box => {
                  const scannedBox = existingById.get(box.containerId)
                  const missingBox = missingById.get(box.containerId)
                  const driftedBox = driftedById.get(box.containerId)
                  const prevScan = prevScanById.get(box.containerId)
                  return (
                    <li key={box.containerId} className="space-y-1.5 pt-2.5 first:pt-0">
                      <div className="flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <p className="font-mono font-semibold text-foreground break-all">{box.barcode}</p>
                          </div>
                          <p className="text-[11px] text-muted-foreground tabular-nums">
                            账面 {formatQty(box.remainingQty)} {activeItem.unit}{box.locationCode ? ` · 库位 ${box.locationCode}` : ''}
                          </p>
                          {driftedBox && !scannedBox && !missingBox && (
                            <p className="mt-0.5 text-[11px] text-warning-ink tabular-nums">
                              上次参考：原账面 {formatQty(driftedBox.expectedQty)}
                              {prevScan ? (prevScan.entryType === 'missing' ? ` · 上次登记缺失（${prevScan.missingReason || '缺失'}）` : ` · 上次实盘 ${formatQty(prevScan.qty)}`) : ''}
                              {editable && !refreshNotice && !confirmZero ? ' → 现已变动，请重新扫码或登记缺失' : ' → 已变动'}
                            </p>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          {confirmZero ? (
                            <SoftStatusLabel label="零实盘" tone="danger" />
                          ) : scannedBox ? (
                            <SoftStatusLabel label="已扫核实" tone="success" />
                          ) : missingBox ? (
                            <SoftStatusLabel label="已登记缺失" tone="danger" />
                          ) : (
                            <>
                              <SoftStatusLabel label={driftedBox ? '待重核' : '待核实'} tone="warning" />
                              {editable && (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  className="h-11 min-w-11 shrink-0 px-2 text-xs"
                                  onClick={() => {
                                    setMissingTarget(box)
                                    setMissingReasonInput('')
                                  }}
                                >
                                  登记缺失
                                </Button>
                              )}
                            </>
                          )}
                        </div>
                      </div>
                      {!confirmZero && scannedBox && editable && (
                        <div className="flex items-center justify-between gap-2 pl-1">
                          <span className="text-muted-foreground">实盘数量</span>
                          <div className="flex items-center gap-1.5">
                            <Input
                              {...pdaQuantityInput(allowDecimal)}
                              min="0"
                              value={scannedBox.qtyInput}
                              aria-label={`箱码 ${box.barcode} 实盘数量`}
                              onChange={e => {
                                const val = e.target.value
                                setExistingScans(prev => prev.map(x => x.containerId === box.containerId ? { ...x, qtyInput: val } : x))
                              }}
                              className="h-11 w-24 font-mono text-xs text-right"
                            />
                            <span className="text-muted-foreground">{activeItem.unit}</span>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="h-11 min-w-11 shrink-0 px-1.5 text-destructive"
                              aria-label={`撤销箱码 ${box.barcode}`}
                              onClick={() => {
                                setExistingScans(prev => prev.filter(x => x.containerId !== box.containerId))
                              }}
                            >
                              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                            </Button>
                          </div>
                        </div>
                      )}
                      {!confirmZero && missingBox && (
                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between gap-2 rounded-lg bg-destructive/10 px-2.5 py-1.5 text-destructive-ink">
                            <span className="[overflow-wrap:anywhere] whitespace-normal">缺失原因：{missingBox.reason}</span>
                            {editable && (
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                className="h-11 min-w-11 shrink-0 px-1.5 text-xs"
                                onClick={() => {
                                  setMissingScans(prev => prev.filter(x => x.containerId !== box.containerId))
                                }}
                              >
                                撤销
                              </Button>
                            )}
                          </div>
                        </div>
                      )}
                    </li>
                  )
                })}
              </ul>
            </PdaSection>
          )}

          {!confirmZero && keptNewScans.length > 0 && (
            <PdaSection title={`已建期初条码（${keptNewScans.length}${unconfirmedNew.length > 0 ? `，待复扫 ${unconfirmedNew.length}` : ''}）`}>
              {!!withoutPrintJob && !batch.warehouseDeleted && !refreshNotice && (
                <p className="px-3 pt-3 text-xs leading-5 text-warning-ink">
                  {withoutPrintJob} 张待复扫标签未关联打印任务，请先核对实物和条码打印记录。
                </p>
              )}
              <ul className="divide-y divide-border/60 p-3 space-y-2 text-xs">
                {keptNewScans.map(s => (
                  <li key={s.id} className="flex items-center justify-between gap-2 pt-2 first:pt-0">
                    <div className="min-w-0">
                      <p className="font-mono font-semibold text-foreground break-all">{s.barcode}</p>
                      <p className="text-muted-foreground tabular-nums">
                        {formatQty(s.qty)} {activeItem.unit}{s.locationCode ? ` · ${s.locationCode}` : ''}
                      </p>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {s.labelConfirmedAt ? (
                        <SoftStatusLabel label="已复扫" tone="success" />
                      ) : (
                        <SoftStatusLabel label="待复扫" tone="warning" />
                      )}
                      {editable && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-11 min-w-11 shrink-0 px-2 text-destructive"
                          aria-label={`移除条码 ${s.barcode}`}
                          onClick={() => {
                            setKeptNewScans(prev => prev.filter(x => x.id !== s.id))
                          }}
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        </Button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            </PdaSection>
          )}

          {editable && !confirmZero && removedLabels.length > 0 && (
            <PdaSection title={`待作废条码（${removedLabels.length}）`}>
              <ul className="divide-y divide-border px-3 text-xs">
                {removedLabels.map(scan => (
                  <li key={scan.id} className="flex items-center justify-between gap-2 py-1.5">
                    <span className="break-all font-mono text-destructive-ink">{scan.barcode}</span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-11 shrink-0"
                      aria-label={`恢复条码 ${scan.barcode}`}
                      onClick={() => {
                        setKeptNewScans(prev => prev.some(s => s.id === scan.id) ? prev : [...prev, scan])
                      }}
                    >恢复</Button>
                  </li>
                ))}
              </ul>
            </PdaSection>
          )}

          {editable && !confirmZero && (
            <PdaSection title="新增期初建标（先扫库位码再填数量）">
              <div className="p-3 space-y-2.5 text-xs">
                <p className="flex items-center gap-1 text-muted-foreground">
                  <MapPin className="h-3.5 w-3.5" aria-hidden="true" />
                  当前已选库位：<strong className="font-mono text-foreground">{selectedLocation ? selectedLocation.code : '未扫描'}</strong>
                </p>
                <div className="flex gap-2">
                  <Input
                    {...pdaQuantityInput(allowDecimal)}
                    min={allowDecimal ? 0.01 : 1}
                    value={newQtyInput}
                    onChange={e => setNewQtyInput(e.target.value)}
                    aria-label="期初每箱数量"
                    placeholder={`每箱数量（${activeItem.unit}）`}
                    className="h-11 font-mono text-xs"
                  />
                  <Button type="button" size="sm" variant="outline" className="h-11 shrink-0" disabled={!selectedLocation} onClick={addNewContainerDraft}>
                    添加一箱
                  </Button>
                </div>
                {newContainers.length > 0 && (
                  <ul className="space-y-1.5 text-muted-foreground tabular-nums">
                    {newContainers.map((n, idx) => (
                      <li key={`${n.locationId}-${idx}`} className="flex items-center justify-between gap-2">
                        <span>• 待保存建标：库位 {n.locationCode} × {formatQty(n.qty)} {activeItem.unit}</span>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-11 min-w-11 shrink-0 px-1.5 text-destructive"
                          onClick={() => {
                            setNewContainers(prev => prev.filter((_, i) => i !== idx))
                          }}
                        >
                          移除
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </PdaSection>
          )}

          {editable && (
            <div className="rounded-2xl border border-border bg-card p-3.5 text-xs space-y-2">
              <label className="flex items-start gap-2.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={confirmZero}
                  onChange={toggleConfirmZero}
                  className="mt-0.5 h-4 w-4 rounded border-border accent-primary"
                />
                <span className="space-y-0.5">
                  <strong className="block text-foreground">确认本商品实物为零（零实盘）</strong>
                  <span className="block text-muted-foreground">
                    {confirmZero
                      ? '取消勾选可恢复逐箱草稿。保存后仍须 ERP 审批并由 PDA 落账。'
                      : '仅在现场确认没有该商品时勾选。'}
                  </span>
                </span>
              </label>
              {confirmZero && removedLabels.length > 0 && (
                <p className="text-destructive-ink">保存将作废本商品的 {removedLabels.length} 个期初条码。</p>
              )}
              {confirmZero && bookList.length > 0 && (
                <Input
                  maxLength={300}
                  value={zeroReason}
                  onChange={e => setZeroReason(e.target.value)}
                  placeholder="请输入整商品零实盘/盘亏原因（必填）"
                  className="h-11 text-xs"
                />
              )}
            </div>
          )}
        </fieldset>

        {editable && !work.locked && (
          <PdaBottomBar>
            <Button
              type="button"
              size="pda"
              className="w-full min-h-12 h-auto whitespace-normal px-3 py-2 disabled:bg-muted disabled:text-foreground disabled:border-border disabled:opacity-100"
              disabled={busy || !isOnline || !canSave || Boolean(refreshNotice)}
              onClick={() => { void handleSaveItemVerify() }}
            >
              {!isOnline ? '请先连接网络' : busy
                ? '处理中…'
                : refreshNotice
                  ? '请先加载最新记录'
                  : unscannedBookCount > 0
                    ? `还有 ${unscannedBookCount} 箱未核实（请扫码或登记缺失）`
                    : !canSave
                      ? '请扫码/建标或勾选零实盘后保存'
                      : '保存本商品逐箱核实'}
            </Button>
            {!confirmZero && (
              <PdaScanner
                onScan={handleItemScan}
                placeholder="扫已有箱码 / 扫库位码建标 / 复扫新条码"
                busy={busy}
                disabled={busy || !isOnline || Boolean(refreshNotice) || reviewOpen || !!missingTarget}
              />
            )}
          </PdaBottomBar>
        )}

        {editable && !work.locked && reviewOpen && !refreshNotice && isOnline && (
          <StockInitSaveReview
            batchNo={batch.batchNo}
            item={activeItem}
            zero={confirmZero}
            reason={zeroExplanation}
            labels={removedLabels}
            onCancel={() => setReviewOpen(false)}
            onConfirm={() => { void handleSaveItemVerify(true) }}
          />
        )}

        {editable && !work.locked && missingTarget && !refreshNotice && (
          <PdaDialog
            title={`登记条码 ${missingTarget.barcode} 缺失`}
            description={`账面余量 ${formatQty(missingTarget.remainingQty)} ${activeItem.unit}。登记缺失后将按 0 实盘提报 ERP 确认审批，不会未经审批直接核销。`}
            onDismiss={() => setMissingTarget(null)}
            footer={
              <div className="flex gap-2">
                <Button type="button" variant="outline" size="pda" className="flex-1" onClick={() => setMissingTarget(null)}>取消</Button>
                <Button type="button" variant="destructive" size="pda" className="flex-1" onClick={() => { void confirmMarkMissing() }}>确认登记缺失</Button>
              </div>
            }
          >
            <Input
              maxLength={300}
              value={missingReasonInput}
              onChange={e => setMissingReasonInput(e.target.value)}
              placeholder="请输入缺失/盘亏原因（必填，如货架核实无此箱）"
              className="h-11 text-xs"
            />
          </PdaDialog>
        )}
      </div>
    )
  }

  if (batch && progress) {
    const { approved, ready, notice } = progress
    const actionLabel = () => {
      if (busy) return approved ? '落账中…' : '提交中…'
      if (!isOnline) return '请先连接网络'
      if (query.isError) return '请先刷新核实进度'
      if (!progress.allVerified) return '请先逐箱核实全部商品'
      if (progress.pending) return `还有 ${progress.pending} 个新建条码未复扫`
      return approved ? 'ERP 已确认 · 执行期初核实落账' : '提交 ERP 差异确认'
    }
    return (
      <div className="flex min-h-screen flex-1 flex-col bg-background">
        <PdaHeader
          title={canProcess ? '期初核实' : '期初进度'}
          subtitle={batch.batchNo}
          onBack={() => { if (!busy && !work.confirming) setSelection(null) }}
          right={<PdaRefreshButton loading={query.isFetching} onRefresh={() => query.refetch()} />}
        />
        <PdaFlash flash={flash} />
        <div className="mx-auto w-full max-w-md flex-1 space-y-3 px-4 py-4">
          {work.notice}
          <div className="rounded-2xl border border-border bg-card p-3.5 text-xs space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold">{batch.warehouseName} · 已核 {progress.verified}/{batch.itemCount} 项</span>
              <SoftStatusLabel label={progress.status} tone={progress.tone} />
            </div>
            {batch.warehouseDeleted && (
              <p className="font-medium text-warning-ink">仓库已删除，仅可查看进度。如需取消批次，请联系 ERP 操作员。</p>
            )}
            {!batch.warehouseDeleted && !notice && progress.awaiting && (
              <p className="text-warning-ink font-medium">已提交 ERP，审批通过后由 PDA 执行落账。</p>
            )}
            {!batch.warehouseDeleted && !notice && batch.approvedByName && approved && (
              <p className="text-success-ink font-medium">ERP 审批人：{batch.approvedByName}</p>
            )}
          </div>
          {query.isError && <PdaQueryError onRetry={() => { void query.refetch() }} />}
          {!work.locked && !notice && reviewChanged && (editable || (canProcess && approved)) && (
            <div role="alert" className="rounded-xl border border-warning/40 bg-warning/10 px-3.5 py-2.5 text-sm text-warning-ink">
              <p className="font-semibold">核实内容或审批轮次已更新</p>
              <p className="mt-1 text-xs">请核对本批明细，再{approved ? '落账' : '送审'}。</p>
            </div>
          )}
          {notice && (
            <div role="alert" className="flex items-start gap-2 rounded-2xl border border-warning/40 bg-warning/10 px-3.5 py-2.5 text-xs text-warning-ink">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{notice}</span>
            </div>
          )}
          {batch.rejectReason && (
            <div role="alert" className="flex items-start gap-2 rounded-2xl border border-destructive/35 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive-ink">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span className="[overflow-wrap:anywhere]">ERP 退回重核：{batch.rejectReason}</span>
            </div>
          )}
          {batch.items.map(it => {
            const { verified: done, pending: pendingLabels, drift: itemDrift } = stockInitItemProgress(it)
            const missingCount = it.scans.filter(s => s.entryType === 'missing').length
            const prior = reviewChanged && !notice ? selection?.quantities.get(it.id) : null
            const comparable = prior?.productId === it.productId && prior.unit === it.unit
            const targetChanged = comparable && prior.target !== it.targetQty
            const verifiedChanged = comparable && prior.verified != null && it.verifiedQty != null && prior.verified !== it.verifiedQty
            return (
              <button
                key={it.id}
                type="button"
                disabled={busy || work.locked}
                onClick={() => openItem(it)}
                className="block w-full rounded-2xl border border-border bg-card p-3.5 text-left space-y-1.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-sm font-semibold">{it.productCode}</span>
                  {it.evidenceInvalid ? (
                    <SoftStatusLabel label="依据异常，需重核" tone="warning" />
                  ) : itemDrift > 0 ? (
                    <SoftStatusLabel label={`${itemDrift} 箱已变动`} tone="warning" />
                  ) : done && pendingLabels === 0 ? (
                    <span className="inline-flex items-center gap-1 text-xs font-semibold text-success-ink">
                      <CircleCheck className="h-4 w-4" aria-hidden="true" />
                      {it.zeroConfirmed ? '已核（零实盘）' : (missingCount > 0 ? `已核（含 ${missingCount} 缺失）` : '已核实')}
                    </span>
                  ) : (
                    <SoftStatusLabel label={pendingLabels > 0 ? `待复扫 ${pendingLabels} 标` : '待核实'} tone="warning" />
                  )}
                </div>
                <p className="text-sm font-medium text-foreground">{it.productName}</p>
                <p className="text-xs text-muted-foreground tabular-nums">
                  <span className={targetChanged ? 'font-semibold text-warning-ink' : undefined}>
                    目标 {targetChanged ? `${formatQty(prior.target)} → ` : ''}{formatQty(it.targetQty)} {it.unit}
                  </span>
                  {' · '}原账面 {formatQty(it.bookQtySnapshot)} {it.unit}
                  {it.verifiedQty != null && !verifiedChanged ? ` · 实核 ${formatQty(it.verifiedQty)} ${it.unit}` : ''}
                </p>
                {verifiedChanged && (
                  <p className="text-sm font-semibold tabular-nums text-warning-ink">
                    实核 {formatQty(prior.verified)} → {formatQty(it.verifiedQty)} {it.unit}
                  </p>
                )}
              </button>
            )
          })}
          {!work.locked && !notice && reviewChanged && (editable || (canProcess && approved)) && (
            <Button
              type="button"
              size="pda"
              variant="outline"
              className="w-full"
              disabled={batchBlocked}
              onClick={() => { if (reviewVisible(batch)) setSelection(captureInitReview(batch)) }}
            >
              已核对最新明细
            </Button>
          )}
        </div>
        {!work.locked && !notice && !reviewChanged && (editable || (canProcess && approved)) && (
          <PdaBottomBar>
            <Button
              type="button"
              size="pda"
              className="w-full"
              disabled={!ready || batchBlocked}
              onClick={() => { void handleBatchAction() }}
            >
              {actionLabel()}
            </Button>
          </PdaBottomBar>
        )}
      </div>
    )
  }

  return (
    <div className="min-h-screen bg-background">
      <PdaHeader
        title={canExecute ? '期初核实' : '期初进度'}
        onBack={() => navigate('/pda')}
        right={<PdaRefreshButton loading={query.isFetching} onRefresh={() => query.refetch()} />}
      />
      <PdaFlash flash={flash} />
      <div className="max-w-md mx-auto px-4 py-4 pb-[max(1.5rem,var(--pda-padding-bottom,0px))] space-y-3">
        {work.notice}
        {query.isLoading && <PdaListSkeleton />}
        {query.isError && <PdaQueryError onRetry={() => { void query.refetch() }} />}
        {!work.pending && !query.isLoading && !query.isError && batches.length === 0 && (
          <PdaEmptyCard
            icon={<ClipboardCheck className="h-12 w-12 text-muted-foreground" />}
            title="暂无待核实的期初导入单"
            description="在 ERP「库存管理」上传库存初始化模板后，待核清单会显示在这里"
          />
        )}
        {!query.isLoading && !query.isError && batches.map(b => {
          const state = stockInitProgress(b, canExecute)
          return (
            <PdaTaskListCard
              key={b.id}
              code={b.batchNo}
              title={b.mode === 'opening' ? '期初建账核实' : '导入盘差核实'}
              meta={[b.warehouseName, b.warehouseDeleted ? '仓库已删除' : null, b.createdByName ? `导入人：${b.createdByName}` : null].filter(Boolean).join(' · ')}
              badges={<SoftStatusLabel label={state.status} tone={state.tone} />}
              actionLabel={state.action}
              progress={{
                summary: `已核 ${state.verified} / ${b.itemCount} 种商品`,
                pct: progressPercent(state.verified, b.itemCount),
                barTone: state.ready && !b.warehouseDeleted ? 'success' : 'primary',
              }}
              time={b.createdAt}
              onClick={() => {
                // 原批次可能由其他设备处理完成或由 ERP 取消，旧明细不能带入下一批。
                setActiveItem(null)
                setSelection(captureInitReview(b))
              }}
            />
          )
        })}
      </div>
    </div>
  )
}
