/**
 * PDA 期初核实页  /pda/stock-init
 *
 * 消费 ERP 库存导入生成的待核清单（stock_init_batches）：
 * - 已有库存盘差：展开到本仓逐只未锁定在库条码，必须逐箱扫码核实或显式登记缺失原因，禁止漏扫静默清零；
 * - 期初建账：扫库位码建标、打印贴标并逐一复扫确认；
 * - 全部核实并复扫后提交 ERP 确认差异（1/2 → 5 → 6），ERP 确认通过后再由本仓 PDA 单事务落账（6 → 3）。
 */
import { progressPercent } from '@/lib/progressPercent'
import { useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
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
import { getLocationByCodeApi } from '@/api/locations'
import { getContainerByBarcodeApi } from '@/api/inventory'
import {
  getPendingStockInitBatchesApi,
  verifyStockInitItemApi,
  confirmStockInitScanBarcodeApi,
  requestStockInitApprovalApi,
  completeStockInitBatchApi,
  type StockInitBatch,
  type StockInitBookContainer,
  type StockInitItem,
  type StockInitScan,
} from '@/api/stock-init'
import { createRequestKey } from '@/lib/requestKey'
import { qty as formatQty } from '@/lib/format'
import { roundQuantity } from '@/lib/qtyStep'
import { formatPdaActionError } from '@/utils/displayFormatters'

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
  const navigate = useNavigate()
  const qc = useQueryClient()
  const isOnline = useNetworkStatus() === 'online'
  const { can } = usePdaRole()
  const canExecute = can(PERMISSIONS.STOCK_INIT_EXECUTE)
  const { flash, ok, err, warn } = usePdaFeedback()

  const [selectedBatchId, setSelectedBatchId] = useState<number | null>(null)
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
  const [confirmZero, setConfirmZero] = useState(false)
  const [zeroReason, setZeroReason] = useState('')
  const [lastPrintJobIds, setLastPrintJobIds] = useState<number[]>([])
  const [busy, setBusy] = useState(false)
  const [verifyKey, setVerifyKey] = useState<string | null>(null)
  const [reloadReason, setReloadReason] = useState<string | null>(null)
  const completeKeyRef = useRef<string | null>(null)

  const query = useQuery({
    queryKey: ['pda-stock-init-pending'],
    queryFn: getPendingStockInitBatchesApi,
    refetchOnMount: 'always',
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    refetchInterval: isOnline ? 15_000 : false,
  })

  const batches = query.data ?? []
  const batch: StockInitBatch | null = selectedBatchId != null
    ? (batches.find(b => b.id === selectedBatchId) ?? null)
    : null

  // 当前编辑内容只绑定打开时的版本。轮询发现新记录时提示核对，不能把新版本套到旧输入上。
  const canProcess = canExecute && !!batch && !batch.warehouseDeleted
  const editable = canProcess && (batch.status === 1 || batch.status === 2)
  const latestItem = batch?.items.find(i => i.id === activeItem?.id)
  const refreshNotice = reloadReason ?? (activeItem && !activeItem.formalVersion
    ? '缺少期初核实版本，请刷新明细。'
    : activeItem && latestItem?.formalVersion !== activeItem.formalVersion
      ? '期初明细或在库条码已更新，请重新核实。'
      : null)

  const openItem = (item: StockInitItem) => {
    setReloadReason(null)
    setVerifyKey(null)
    setActiveItem(item)
    setSelectedLocation(null)
    setNewQtyInput(item.targetQty > 0 ? String(item.targetQty) : '')
    setNewContainers([])
    setKeptNewScans(item.scans.filter(s => s.entryType === 'new_container'))
    const bookById = new Map((item.bookContainers ?? []).map(b => [b.containerId, b]))
    // 发生漂移的原箱绝不预填为「已扫核实」，必须由现场重新扫码或重新登记缺失，旧记录仅作为参考依据展示
    const driftedIdSet = new Set((item.driftedBoxes ?? []).map(d => d.containerId))
    const initExisting: typeof existingScans = item.scans
      .filter(s => s.entryType === 'existing' && !driftedIdSet.has(s.containerId))
      .map(s => ({
        containerId: s.containerId,
        barcode: s.barcode,
        bookQty: bookById.get(s.containerId)?.remainingQty ?? s.qty,
        qtyInput: String(s.qty),
        reverified: false,
      }))
    const initMissing: typeof missingScans = item.scans
      .filter(s => s.entryType === 'missing' && !driftedIdSet.has(s.containerId))
      .map(s => ({
        containerId: s.containerId,
        barcode: s.barcode,
        bookQty: bookById.get(s.containerId)?.remainingQty ?? 0,
        reason: s.missingReason || '现场盘亏缺失',
        reverified: false,
      }))

    setExistingScans(initExisting)
    // 核实后新上架的箱子不在旧快照里，不能沿用上轮的整行零实盘确认。
    const zeroConfirmed = Boolean(item.zeroConfirmed) && driftedIdSet.size === 0
      && initMissing.length === bookById.size && initMissing.every(s => bookById.has(s.containerId))
    setMissingScans(zeroConfirmed ? [] : initMissing)
    setConfirmZero(zeroConfirmed)
    setZeroReason(zeroConfirmed ? (initMissing[0]?.reason ?? '') : '')
    setMissingTarget(null)
    setMissingReasonInput('')
    setLastPrintJobIds([])
  }

  const refetchItem = async (item: StockInitItem) => {
    const refreshed = await query.refetch()
    if (refreshed.isError) return null
    return refreshed.data?.find(b => b.id === item.batchId)?.items.find(i => i.id === item.id) ?? null
  }

  const reloadItem = async () => {
    if (!activeItem || busy) return
    setBusy(true)
    try {
      const freshItem = await refetchItem(activeItem)
      if (freshItem?.formalVersion) openItem(freshItem)
      else err('无法加载最新核实记录，本机输入已保留，请稍后重试')
    } finally {
      setBusy(false)
    }
  }

  const handleItemScan = async (raw: string): Promise<PdaScanOutcome> => {
    if (!editable || !activeItem || activeItem.batchId !== batch.id || busy || refreshNotice) return 'ignored'
    const code = raw.trim().toUpperCase()
    if (!code) return 'rejected'
    setBusy(true)
    try {
      // 1. 优先匹配待复扫的新建期初条码
      const pendingNew = keptNewScans.find(
        s => s.entryType === 'new_container' && !s.labelConfirmedAt && s.barcode.toUpperCase() === code,
      )
      if (pendingNew) {
        const result = await confirmStockInitScanBarcodeApi(batch.id, pendingNew.id, code)
        const freshItem = await refetchItem(activeItem)
        // 仅复扫本标签时可沿用本地修改。其间有其他写入时，保留旧输入供核对。
        if (result.previousFormalVersion === activeItem.formalVersion && freshItem && result.formalVersion === freshItem.formalVersion) {
          setActiveItem(freshItem)
          const confirmedScan = freshItem.scans.find(s => s.id === pendingNew.id)
          if (confirmedScan) setKeptNewScans(prev => prev.map(s => s.id === pendingNew.id ? confirmedScan : s))
          setVerifyKey(null)
          ok(`期初新建条码 ${pendingNew.barcode} 已复扫确认`)
        } else {
          setReloadReason('标签已复扫，其他明细可能有变动，请加载最新记录核对。')
        }
        return 'accepted'
      }

      // 2. 识别为库位码（用于期初建标）
      if (!code.startsWith('I') && !code.startsWith('B')) {
        const loc = await getLocationByCodeApi(code)
        if (loc) {
          if (Number(loc.warehouseId) !== Number(batch.warehouseId)) {
            err(`库位 ${loc.code} 不属于本批次仓库`)
            return 'rejected'
          }
          setSelectedLocation({ id: loc.id, code: loc.code })
          ok(`已选库位 ${loc.code}，请确认数量并添加建标箱`)
          return 'accepted'
        }
      }

      // 3. 识别为已有库存条码
      const c = await getContainerByBarcodeApi(code)
      if (!c) {
        err(`未识别条码或库位 ${code}`)
        return 'rejected'
      }
      if (Number(c.warehouseId) !== Number(batch.warehouseId) || Number(c.productId) !== Number(activeItem.productId)) {
        err(`条码 ${c.barcode} 与当前商品或仓库不匹配`)
        return 'rejected'
      }
      if (existingScans.some(s => s.containerId === c.containerId)) {
        warn(`条码 ${c.barcode} 已扫入`)
        return 'ignored'
      }
      setVerifyKey(null)
      setConfirmZero(false)
      setMissingScans(prev => prev.filter(m => m.containerId !== c.containerId))
      const curQty = roundQuantity(Number(c.remainingQty || 0))
      setExistingScans(prev => [...prev, {
        containerId: c.containerId,
        barcode: c.barcode,
        bookQty: curQty,
        qtyInput: String(curQty),
        reverified: true,
      }])
      ok(`已扫入已有箱码 ${c.barcode}（账面 ${formatQty(curQty)}${activeItem.unit}）`)
      return 'accepted'
    } catch (e: unknown) {
      err(formatPdaActionError(e, '识别条码失败，请核对后重扫'))
      return 'rejected'
    } finally {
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
    setVerifyKey(null)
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
    setVerifyKey(null)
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
    setVerifyKey(null)
    setConfirmZero(prev => {
      const next = !prev
      if (next) {
        setExistingScans([])
        setMissingScans([])
        setNewContainers([])
        setKeptNewScans([])
      }
      return next
    })
  }

  const handleSaveItemVerify = async () => {
    if (!editable || !activeItem || activeItem.batchId !== batch.id || busy || (refreshNotice && !verifyKey)) return
    const parsedExisting: Array<{ containerId: number; qty: number; reverified?: boolean }> = []
    for (const s of existingScans) {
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

    const requestKey = verifyKey ?? createRequestKey(`stock_init_verify.${batch.id}.${activeItem.id}`)
    setVerifyKey(requestKey)
    setBusy(true)
    try {
      const res = await verifyStockInitItemApi(
        batch.id,
        activeItem.id,
        {
          expectedFormalVersion: activeItem.formalVersion,
          existingScans: parsedExisting,
          missingScans: missingScans.map(m => ({ containerId: m.containerId, reason: m.reason, reverified: Boolean(m.reverified) })),
          newContainers: newContainers.map(n => ({ locationId: n.locationId, qty: n.qty })),
          keepScanIds: keptNewScans.map(s => s.id),
          confirmZero,
          zeroReason: confirmZero ? (zeroReason.trim() || '现场确认零实盘') : null,
        },
        requestKey,
      )
      setVerifyKey(null)
      setNewContainers([])
      ok(res.createdBarcodes.length > 0
        ? `已生成 ${res.createdBarcodes.length} 个期初条码，请打印贴标并逐一复扫确认`
        : confirmZero
          ? `商品「${activeItem.productName}」已登记零实盘（待 ERP 确认）`
          : `商品「${activeItem.productName}」逐箱核实已保存（实盘 ${formatQty(res.verifiedQty)}${activeItem.unit}）`)
      const freshItem = await refetchItem(activeItem)
      if (freshItem) {
        openItem(freshItem)
        setLastPrintJobIds(res.printJobIds ?? [])
      } else {
        setReloadReason('已保存，未能刷新核实记录，请重新加载。')
      }
    } catch (e: unknown) {
      const code = (e as { code?: string } | null)?.code
      if (code === 'FORMAL_SCANS_CHANGED' || code === 'FORMAL_VERSION_REQUIRED') {
        setVerifyKey(null)
        setReloadReason('本次未保存，期初明细或在库条码已更新，请重新核实。')
        void query.refetch()
        return
      }
      err(formatPdaActionError(e, '保存核实结果失败，请重试'))
    } finally {
      setBusy(false)
    }
  }

  const handleRequestApproval = async () => {
    if (!editable || busy) return
    setBusy(true)
    try {
      await requestStockInitApprovalApi(batch.id)
      ok(`期初批次 ${batch.batchNo} 已提交 ERP 确认，审批通过后再执行落账`)
      setSelectedBatchId(null)
      setActiveItem(null)
      await query.refetch()
      void qc.invalidateQueries({ queryKey: ['pda-todo-counts'] })
    } catch (e: unknown) {
      err(formatPdaActionError(e, '提交 ERP 确认失败，请核对是否还有未核实商品或未复扫新条码'))
    } finally {
      setBusy(false)
    }
  }

  const handleCompleteBatch = async () => {
    if (!canProcess || batch.status !== 6 || busy) return
    if (!completeKeyRef.current) {
      completeKeyRef.current = createRequestKey(`stock_init.${batch.id}`)
    }
    setBusy(true)
    try {
      await completeStockInitBatchApi(batch.id, completeKeyRef.current)
      completeKeyRef.current = null
      ok(`期初批次 ${batch.batchNo} 已按 ERP 确认结果执行落账`)
      setSelectedBatchId(null)
      setActiveItem(null)
      await query.refetch()
      void qc.invalidateQueries({ queryKey: ['pda-todo-counts'] })
    } catch (e: unknown) {
      err(formatPdaActionError(e, '期初落账失败，请核对 ERP 确认状态或核实依据是否变化'))
    } finally {
      setBusy(false)
    }
  }

  if (batch && activeItem?.batchId === batch.id) {
    const persistedPrintIds = keptNewScans
      .map(s => s.printJobId)
      .filter((id): id is number => id != null && id > 0)
    const allPrintJobIds = [...new Set([...lastPrintJobIds, ...persistedPrintIds])]
    const unconfirmedNew = keptNewScans.filter(s => !s.labelConfirmedAt)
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
          title={batch.warehouseDeleted ? '期初核实记录' : '期初逐箱核实'}
          subtitle={activeItem.productName}
          onBack={() => { if (!busy) setActiveItem(null) }}
          right={<PdaRefreshButton loading={query.isFetching} onRefresh={() => query.refetch()} />}
        />
        <PdaFlash flash={flash} />
        {batch.warehouseDeleted && (
          <p className="mx-auto w-full max-w-md px-4 pt-3 text-sm text-warning-ink">仓库已删除，仅可查看原核实记录。</p>
        )}
        {!batch.warehouseDeleted && refreshNotice && (
          <div role="alert" className="mx-auto w-full max-w-md space-y-2 border-b border-warning/40 bg-warning/10 px-4 py-3 text-xs text-warning-ink">
            <p className="font-semibold">{refreshNotice}</p>
            <p>本页输入仍保留，加载后将以最新记录替换。</p>
            <Button type="button" variant="outline" size="pda" className="w-full" disabled={busy || !isOnline} onClick={() => { void reloadItem() }}>
              加载最新记录并重新核实
            </Button>
          </div>
        )}
        <fieldset disabled={busy || Boolean(refreshNotice)} className="mx-auto w-full min-w-0 max-w-md flex-1 space-y-3 px-4 py-4">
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

          {!batch.warehouseDeleted && !refreshNotice && allPrintJobIds.length > 0 && (
            <PdaManualPrintButton jobIds={allPrintJobIds} label="打印新建期初条码标签" />
          )}

          {(activeItem.driftedBoxes?.length ?? 0) > 0 && (
            <div role="alert" className="rounded-2xl border border-warning/40 bg-warning/10 px-3.5 py-2.5 text-xs text-warning-ink space-y-1">
              <p className="font-semibold">检测到 {activeItem.driftedBoxes!.length} 只原箱在核实后发生变动：</p>
              {activeItem.driftedBoxes!.map(d => (
                <p key={d.containerId} className="font-mono [overflow-wrap:anywhere]">
                  {d.barcode}（原核 {formatQty(d.expectedQty)} · {d.reason}）
                </p>
              ))}
              {editable && <p className="text-muted-foreground">请按下方最新本仓在库条码清单重新扫码或登记缺失。</p>}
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
                              {editable ? ' → 现已变动，请重新扫码或登记缺失' : ' → 已变动'}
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
                      {scannedBox && editable && (
                        <div className="flex items-center justify-between gap-2 pl-1">
                          <span className="text-muted-foreground">实盘数量</span>
                          <div className="flex items-center gap-1.5">
                            <Input
                              {...pdaQuantityInput(allowDecimal)}
                              min="0"
                              value={scannedBox.qtyInput}
                              aria-label={`箱码 ${box.barcode} 实盘数量`}
                              onChange={e => {
                                setVerifyKey(null)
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
                                setVerifyKey(null)
                                setExistingScans(prev => prev.filter(x => x.containerId !== box.containerId))
                              }}
                            >
                              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                            </Button>
                          </div>
                        </div>
                      )}
                      {missingBox && (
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
                                  setVerifyKey(null)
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

          {keptNewScans.length > 0 && (
            <PdaSection title={`已建期初条码（${keptNewScans.length}${unconfirmedNew.length > 0 ? `，待复扫 ${unconfirmedNew.length}` : ''}）`}>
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
                            setVerifyKey(null)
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

          {editable && (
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
                  <Button type="button" size="sm" variant="outline" className="h-11 shrink-0" onClick={addNewContainerDraft}>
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
                            setVerifyKey(null)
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
                    仅当仓库现场确认该商品一件实物都没有时勾选；提交后仍须 ERP 确认审批才会生效。
                  </span>
                </span>
              </label>
              {confirmZero && bookList.length > 0 && (
                <Input
                  value={zeroReason}
                  onChange={e => { setVerifyKey(null); setZeroReason(e.target.value) }}
                  placeholder="请输入整商品零实盘/盘亏原因（必填）"
                  className="h-11 text-xs"
                />
              )}
            </div>
          )}
        </fieldset>

        {editable && (
          <PdaBottomBar>
            <Button
              type="button"
              size="pda"
              className="w-full min-h-12 h-auto whitespace-normal px-3 py-2 disabled:bg-muted disabled:text-foreground disabled:border-border disabled:opacity-100"
              disabled={busy || !canSave || Boolean(refreshNotice && !verifyKey)}
              onClick={() => { void handleSaveItemVerify() }}
            >
              {busy
                ? '保存中…'
                : refreshNotice
                  ? (verifyKey ? '按原请求重试保存' : '请先加载最新记录')
                  : unscannedBookCount > 0
                    ? `还有 ${unscannedBookCount} 箱未核实（请扫码或登记缺失）`
                    : !canSave
                      ? '请扫码/建标或勾选零实盘后保存'
                      : '保存本商品逐箱核实'}
            </Button>
            <PdaScanner
              onScan={handleItemScan}
              placeholder="扫已有箱码 / 扫库位码建标 / 复扫新条码"
              busy={busy}
              disabled={busy || Boolean(refreshNotice)}
            />
          </PdaBottomBar>
        )}

        {editable && missingTarget && (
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

  if (batch) {
    const allVerified = batch.itemCount > 0 && batch.verifiedItemCount >= batch.itemCount
    const unconfirmedCount = batch.items.reduce(
      (sum, it) => sum + it.scans.filter(s => s.entryType === 'new_container' && !s.labelConfirmedAt).length,
      0,
    )
    const isAwaitingErp = batch.status === 5
    const isApproved = batch.status === 6
    const driftedCount = batch.items.reduce((sum, it) => sum + (it.driftedBoxes?.length ?? 0), 0)
    return (
      <div className="flex min-h-screen flex-1 flex-col bg-background">
        <PdaHeader
          title={canProcess ? '期初核实' : '期初进度'}
          subtitle={batch.batchNo}
          onBack={() => { completeKeyRef.current = null; setSelectedBatchId(null) }}
          right={<PdaRefreshButton loading={query.isFetching} onRefresh={() => query.refetch()} />}
        />
        <PdaFlash flash={flash} />
        <div className="mx-auto w-full max-w-md flex-1 space-y-3 px-4 py-4">
          <div className="rounded-2xl border border-border bg-card p-3.5 text-xs space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono text-sm font-semibold">{batch.batchNo}</span>
              <SoftStatusLabel
                label={batch.statusName}
                tone={isApproved ? 'success' : (isAwaitingErp ? 'warning' : (batch.mode === 'opening' ? 'info' : 'warning'))}
              />
            </div>
            <p className="text-muted-foreground">{batch.warehouseName} · 已核 {batch.verifiedItemCount}/{batch.itemCount} 项</p>
            {batch.warehouseDeleted && (
              <p className="font-medium text-warning-ink">仓库已删除，仅可查看进度。如需取消批次，请联系 ERP 操作员。</p>
            )}
            {!batch.warehouseDeleted && isAwaitingErp && (
              <p className="text-warning-ink font-medium">已提交 ERP 差异确认，请等待电脑端 ERP 审核通过后由 PDA 执行落账</p>
            )}
            {!batch.warehouseDeleted && batch.approvedByName && isApproved && (
              <p className="text-success-ink font-medium">ERP 已确认（{batch.approvedByName}），可执行期初落账</p>
            )}
          </div>
          {!batch.warehouseDeleted && driftedCount > 0 && (
            <div role="alert" className="flex items-start gap-2 rounded-2xl border border-warning/40 bg-warning/10 px-3.5 py-2.5 text-xs text-warning-ink">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>
                有 {driftedCount} 只原箱在核实后发生变动
                {isApproved ? '：请先在电脑端 ERP「期初待确认」撤回批准并退回重核，再复扫变动箱。' : '：请点进标有变动的商品重新扫码核实。'}
              </span>
            </div>
          )}
          {batch.rejectReason && (
            <div role="alert" className="flex items-start gap-2 rounded-2xl border border-destructive/35 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive-ink">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span className="[overflow-wrap:anywhere]">ERP 退回重核：{batch.rejectReason}</span>
            </div>
          )}
          {batch.items.map(it => {
            const done = it.status === 2
            const pendingLabels = it.scans.filter(s => s.entryType === 'new_container' && !s.labelConfirmedAt).length
            const missingCount = it.scans.filter(s => s.entryType === 'missing').length
            const itemDrift = it.driftedBoxes?.length ?? 0
            return (
              <button
                key={it.id}
                type="button"
                onClick={() => openItem(it)}
                className="block w-full rounded-2xl border border-border bg-card p-3.5 text-left space-y-1.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-sm font-semibold">{it.productCode}</span>
                  {itemDrift > 0 ? (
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
                  目标 {formatQty(it.targetQty)} {it.unit} · 原账面 {formatQty(it.bookQtySnapshot)} {it.unit}
                  {it.verifiedQty != null ? ` · 实核 ${formatQty(it.verifiedQty)} ${it.unit}` : ''}
                </p>
              </button>
            )
          })}
        </div>
        {(editable || (canProcess && isApproved)) && (
          <PdaBottomBar>
            {isApproved ? (
              <Button
                type="button"
                size="pda"
                className="w-full"
                disabled={!allVerified || unconfirmedCount > 0 || busy}
                onClick={() => { void handleCompleteBatch() }}
              >
                {busy ? '落账中…' : 'ERP 已确认 · 执行期初核实落账'}
              </Button>
            ) : (
              <Button
                type="button"
                size="pda"
                className="w-full"
                disabled={!allVerified || unconfirmedCount > 0 || busy}
                onClick={() => { void handleRequestApproval() }}
              >
                {busy
                  ? '提交中…'
                  : !allVerified
                    ? `请先逐箱核实全部商品（${batch.verifiedItemCount}/${batch.itemCount}）`
                    : unconfirmedCount > 0
                      ? `还有 ${unconfirmedCount} 个新建条码未复扫`
                      : '提交 ERP 差异确认'}
              </Button>
            )}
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
        {query.isLoading && <PdaListSkeleton />}
        {query.isError && <PdaQueryError onRetry={() => { void query.refetch() }} />}
        {!query.isLoading && !query.isError && batches.length === 0 && (
          <PdaEmptyCard
            icon={<ClipboardCheck className="h-12 w-12 text-muted-foreground" />}
            title="暂无待核实的期初导入单"
            description="在 ERP「库存管理」上传库存初始化模板后，待核清单会显示在这里"
          />
        )}
        {!query.isLoading && !query.isError && batches.map(b => (
          <PdaTaskListCard
            key={b.id}
            code={b.batchNo}
            title={b.mode === 'opening' ? '期初建账核实' : '导入盘差核实'}
            meta={[b.warehouseName, b.warehouseDeleted ? '仓库已删除' : null, b.createdByName ? `导入人：${b.createdByName}` : null].filter(Boolean).join(' · ')}
            badges={<SoftStatusLabel label={b.statusName} tone={b.status === 6 ? 'success' : (b.status === 5 ? 'warning' : 'info')} />}
            actionLabel={b.warehouseDeleted || !canExecute ? '查看进度 →'
              : b.status === 6 ? '执行落账 →' : b.status === 5 ? '等待 ERP 确认 →' : '去核实 →'}
            progress={{
              summary: `已核 ${b.verifiedItemCount} / ${b.itemCount} 种商品`,
              pct: progressPercent(b.verifiedItemCount, b.itemCount),
              barTone: b.status === 6 || b.verifiedItemCount >= b.itemCount ? 'success' : 'primary',
            }}
            time={b.createdAt}
            onClick={() => {
              // 原批次可能由其他设备处理完成或由 ERP 取消，旧明细不能带入下一批。
              completeKeyRef.current = null
              setActiveItem(null)
              setSelectedBatchId(b.id)
            }}
          />
        ))}
      </div>
    </div>
  )
}
