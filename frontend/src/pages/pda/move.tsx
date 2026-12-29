/**
 * PDA 库内移库（同仓双扫复核移库）
 * 路由：/pda/move
 *
 * 三步双扫闭环：
 * 1. 移前核验：扫商品条码 + 扫齐本次要搬运的所有库存条码（I… / B…，同商品同仓）；
 * 2. 扫目标库位：扫描或输入同仓目标库位；
 * 3. 移后复核：搬到位后再把商品条码和全部库存条码复扫一遍，扫齐后自动批量提交移库。
 *    仅调整库位，不改变库存数量；权限由 INVENTORY_CONTAINER_MOVE 与后端仓库范围守卫。
 */
import { progressPercent } from '@/lib/progressPercent'
import { ArrowRight, CircleCheck, MapPin, Package, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import PdaHeader from '@/components/pda/PdaHeader'
import PdaCard from '@/components/pda/PdaCard'
import PdaDialog from '@/components/pda/PdaDialog'
import PdaFlowSteps from '@/components/pda/PdaFlowSteps'
import { PdaEmptyCard } from '@/components/pda/PdaEmptyState'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaScanner, { type PdaScanOutcome } from '@/components/pda/PdaScanner'
import PdaFlash from '@/components/pda/PdaFlash'
import PdaProductIdentity from '@/components/pda/PdaProductIdentity'
import PdaCriticalActionNotice from '@/components/pda/PdaCriticalActionNotice'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { Button } from '@/components/ui/button'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import { useCriticalPdaAction } from '@/hooks/useCriticalPdaAction'
import { useAuthStore } from '@/store/authStore'
import { getDeviceSession } from '@/lib/pdaDeviceBinding'
import { ApiClientError } from '@/api/client'
import {
  batchMoveContainersApi,
  getContainerByBarcodeApi,
  getInventoryProductByBarcodeApi,
  type BatchMoveContainersBody,
  type BatchMoveContainersResult,
} from '@/api/inventory'
import { getLocationByCodeApi } from '@/api/locations'
import { parseBarcode } from '@/utils/barcode'
import { formatPdaActionError, formatPdaInventoryError, PDA_TRANSFER_IN_TRANSIT } from '@/utils/displayFormatters'
import { qty as formatQty } from '@/lib/format'
import { roundQuantity } from '@/lib/qtyStep'

type MoveStep = 'before' | 'location' | 'after'

interface MoveProductInfo {
  productId: number
  productCode: string
  productName: string
  productBarcode: string | null
  unit: string
}

interface MoveContainerItem {
  containerId: number
  barcode: string
  warehouseId: number
  warehouseName: string
  locationId: number | null
  locationCode: string | null
  remainingQty: number
  unit: string
  containerKind?: 'inventory' | 'plastic_box'
}

interface TargetLocationInfo {
  id: number
  code: string
}

interface LastMoveRecord {
  productCode: string
  productName: string
  movedCount: number
  totalQty: number
  unit: string
  fromLocations: string
  toLocation: string
  barcodes: string[]
}

const MOVE_STEPS = [
  { id: 'before', label: '移前核验' },
  { id: 'location', label: '目标库位' },
  { id: 'after', label: '移后复核' },
] as const

interface MoveDraftSnapshot {
  productCheckedOnline?: boolean
  step: MoveStep
  product: MoveProductInfo | null
  beforeProductVerified: boolean
  containers: MoveContainerItem[]
  targetLocation: TargetLocationInfo | null
  afterProductVerified: boolean
  afterVerifiedIds: number[]
}

function readMoveDraft(storageKey: string): MoveDraftSnapshot | null {
  try {
    const raw = sessionStorage.getItem(storageKey)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<MoveDraftSnapshot>
    if (!parsed || typeof parsed !== 'object') return null
    const step: MoveStep = parsed.step === 'location' || parsed.step === 'after' ? parsed.step : 'before'
    return {
      step,
      product: parsed.product ?? null,
      beforeProductVerified: parsed.productCheckedOnline === true && Boolean(parsed.beforeProductVerified),
      containers: Array.isArray(parsed.containers) ? parsed.containers : [],
      targetLocation: parsed.targetLocation ?? null,
      afterProductVerified: parsed.productCheckedOnline === true && Boolean(parsed.afterProductVerified),
      afterVerifiedIds: Array.isArray(parsed.afterVerifiedIds) ? parsed.afterVerifiedIds.map(Number).filter(n => Number.isFinite(n)) : [],
    }
  } catch {
    return null
  }
}

export default function PdaMovePage() {
  const navigate = useNavigate()
  const networkStatus = useNetworkStatus()
  const { flash, ok, err, warn } = usePdaFeedback()
  const userId = useAuthStore(s => s.user?.id ?? 'anon')
  const deviceWh = getDeviceSession()?.warehouseId ?? 'all'
  const draftKey = `pda_move_draft_v1:${userId}:${deviceWh}`
  const initialDraft = useMemo(() => readMoveDraft(draftKey), [draftKey])

  const [step, setStep] = useState<MoveStep>(() => initialDraft?.step ?? 'before')
  const [product, setProduct] = useState<MoveProductInfo | null>(() => initialDraft?.product ?? null)
  const [beforeProductVerified, setBeforeProductVerified] = useState(() => initialDraft?.beforeProductVerified ?? false)
  const [containers, setContainers] = useState<MoveContainerItem[]>(() => initialDraft?.containers ?? [])
  const [targetLocation, setTargetLocation] = useState<TargetLocationInfo | null>(() => initialDraft?.targetLocation ?? null)
  const [afterProductVerified, setAfterProductVerified] = useState(() => initialDraft?.afterProductVerified ?? false)
  const [afterVerifiedIds, setAfterVerifiedIds] = useState<Set<number>>(() => new Set(initialDraft?.afterVerifiedIds ?? []))
  const [commitError, setCommitError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [lastMove, setLastMove] = useState<LastMoveRecord | null>(null)
  const [leaveConfirmOpen, setLeaveConfirmOpen] = useState(false)

  const inFlightRef = useRef(false)
  const resetAllRef = useRef<() => void>(() => {})

  useEffect(() => {
    try {
      if (!product && containers.length === 0 && !targetLocation) {
        sessionStorage.removeItem(draftKey)
        return
      }
      const snapshot: MoveDraftSnapshot = {
        productCheckedOnline: true,
        step,
        product,
        beforeProductVerified,
        containers,
        targetLocation,
        afterProductVerified,
        afterVerifiedIds: [...afterVerifiedIds],
      }
      sessionStorage.setItem(draftKey, JSON.stringify(snapshot))
    } catch { /* ignore storage quota errors */ }
  }, [draftKey, step, product, beforeProductVerified, containers, targetLocation, afterProductVerified, afterVerifiedIds])

  const moveAction = useCriticalPdaAction<BatchMoveContainersResult>({
    action: 'inventory.batch-move',
    requestAction: 'inventory.batch-move',
    label: '库内移库提交',
    onConfirmed: (res, ctx) => {
      if (!ctx.recovered) return
      resetAllRef.current()
      ok(`移库已确认完成：${res?.movedCount ?? 0} 箱已移至 ${res?.locationCode ?? '目标库位'}`)
    },
    retryExecutor: (record, requestKey, config) => {
      const body = record.metadata?.requestBody as BatchMoveContainersBody | undefined
      if (!body || !Array.isArray(body.containerIds) || body.containerIds.length === 0 || !body.locationId) {
        throw Error('原移库数据不完整，请核对库存位置后重新操作')
      }
      return batchMoveContainersApi(body, requestKey, config)
    },
  })

  const totalQty = useMemo(
    () => roundQuantity(containers.reduce((sum, item) => sum + item.remainingQty, 0)),
    [containers],
  )
  const sourceLocationsSummary = useMemo(() => {
    const locs = [...new Set(containers.map(c => c.locationCode || '无库位'))]
    return locs.length ? locs.join('、') : '无库位'
  }, [containers])

  const beforeReady = Boolean(product && beforeProductVerified && containers.length > 0)
  const afterTotalCount = containers.length + 1
  const afterDoneCount = (afterProductVerified ? 1 : 0) + afterVerifiedIds.size
  const allAfterVerified = Boolean(
    step === 'after' && product && targetLocation && afterProductVerified && containers.length > 0 && afterVerifiedIds.size === containers.length,
  )
  const afterPct = progressPercent(afterDoneCount, afterTotalCount)

  const resetAll = useCallback(() => {
    setStep('before')
    setProduct(null)
    setBeforeProductVerified(false)
    setContainers([])
    setTargetLocation(null)
    setAfterProductVerified(false)
    setAfterVerifiedIds(new Set())
    setCommitError(null)
    try { sessionStorage.removeItem(draftKey) } catch { /* ignore */ }
  }, [draftKey])
  resetAllRef.current = resetAll

  const hasUnsavedProgress = Boolean(product || containers.length > 0 || targetLocation)

  const handleBackNavigation = useCallback(() => {
    if (moveAction.submitBlocked || busy) {
      warn(moveAction.blockedReason || '移库提交处理中或结果待确认，暂不能退出')
      return
    }
    if (step === 'after') {
      setStep('location')
      setAfterProductVerified(false)
      setAfterVerifiedIds(new Set())
      setCommitError(null)
      return
    }
    if (step === 'location') {
      setStep('before')
      return
    }
    if (hasUnsavedProgress) {
      setLeaveConfirmOpen(true)
      return
    }
    navigate('/pda')
  }, [busy, hasUnsavedProgress, moveAction.blockedReason, moveAction.submitBlocked, navigate, step, warn])

  useEffect(() => {
    const onHardwareBack = (event: Event) => {
      if (leaveConfirmOpen) {
        event.preventDefault()
        setLeaveConfirmOpen(false)
        return
      }
      if (moveAction.submitBlocked || busy || step !== 'before' || hasUnsavedProgress) {
        event.preventDefault()
        handleBackNavigation()
      }
    }
    window.addEventListener('pda:hardware-back', onHardwareBack)
    return () => window.removeEventListener('pda:hardware-back', onHardwareBack)
  }, [busy, handleBackNavigation, hasUnsavedProgress, leaveConfirmOpen, moveAction.submitBlocked, step])

  const submitBatchMove = useCallback(async (
    prod: MoveProductInfo,
    list: MoveContainerItem[],
    loc: TargetLocationInfo,
  ): Promise<boolean> => {
    if (inFlightRef.current || moveAction.submitBlocked) return false
    if (networkStatus !== 'online') {
      const msg = '网络中断，请恢复网络后点击下方「重试提交移库」'
      setCommitError(msg)
      warn(msg)
      return false
    }
    inFlightRef.current = true
    setBusy(true)
    setCommitError(null)
    try {
      const requestBody: BatchMoveContainersBody = {
        containerIds: list.map(c => c.containerId),
        locationId: loc.id,
        productId: prod.productId,
      }
      const submitted = await moveAction.run(
        (requestKey, config) => batchMoveContainersApi(requestBody, requestKey, config),
        { locationId: loc.id, locationCode: loc.code, count: list.length, requestBody },
      )
      if (submitted.kind === 'pending') {
        const msg = '网络中断，移库结果待确认，请先点击上方「确认上次结果」核对后再决定是否重试'
        setCommitError(msg)
        warn(msg)
        return false
      }
      const res = submitted.data
      const toCode = res.locationCode || loc.code
      const movedQty = roundQuantity(list.reduce((sum, item) => sum + item.remainingQty, 0))
      const fromLocs = [...new Set(list.map(c => c.locationCode || '无库位'))].join('、')
      setLastMove({
        productCode: prod.productCode,
        productName: prod.productName,
        movedCount: list.length,
        totalQty: movedQty,
        unit: prod.unit || list[0]?.unit || '',
        fromLocations: fromLocs,
        toLocation: toCode,
        barcodes: list.map(c => c.barcode),
      })
      resetAll()
      ok(`移库完成：${list.length} 箱已移至 ${toCode}`)
      return true
    } catch (e: unknown) {
      const msg = formatPdaActionError(e, '移库提交失败，请核对后重试')
      setCommitError(msg)
      err(msg)
      return false
    } finally {
      inFlightRef.current = false
      setBusy(false)
    }
  }, [err, moveAction, networkStatus, ok, resetAll, warn])

  // 编码的数字后缀不代表商品主键，移前与移后都以服务端的唯一匹配为准。
  const productRead = useRef<AbortController | null>(null)
  useLayoutEffect(() => () => {
    productRead.current?.abort()
    productRead.current = null
  }, [draftKey])

  const readProduct = useCallback(async (code: string) => {
    if (productRead.current) return null
    const controller = new AbortController()
    productRead.current = controller
    setBusy(true)
    try {
      const found = await getInventoryProductByBarcodeApi(code, { signal: controller.signal })
      if (controller.signal.aborted) return null
      if (product && found.productId !== product.productId) {
        err(`扫描的条码与当前商品「${product.productName}」不符，请核对实物标签`)
        return null
      }
      return found
    } catch (e: unknown) {
      if (controller.signal.aborted) return null
      if (e instanceof ApiClientError && e.status === 404) {
        err('未识别到该商品条码，请扫描商品条码（或商品编码）及库存条码（I… / B…）')
      } else {
        err(formatPdaActionError(e, '识别商品条码失败，请重试'))
      }
      return null
    } finally {
      if (productRead.current === controller) {
        productRead.current = null
        setBusy(false)
      }
    }
  }, [err, product])

  /** 第一步（移前核验）：扫描商品条码 + 全部待移库存条码 */
  const handleScanBefore = useCallback(async (raw: string): Promise<PdaScanOutcome> => {
    const trimmed = raw.trim()
    if (!trimmed || busy) return 'ignored'
    const parsed = parseBarcode(trimmed)

    // 1. 扫库存条码或散件盒条码（I… / B…）
    if (parsed.type === 'container') {
      if (containers.some(c => c.barcode.toUpperCase() === trimmed.toUpperCase())) {
        warn(`库存条码 ${trimmed} 已在移库清单中，请扫下一个`)
        return 'ignored'
      }
      setBusy(true)
      try {
        const c = await getContainerByBarcodeApi(trimmed, { skipGlobalError: true })
        if (c.containerStatus === 'waiting_putaway') {
          err(c.transferOrderId != null ? PDA_TRANSFER_IN_TRANSIT : '该条码尚未上架，请使用「扫码上架」完成首次上架')
          return 'rejected'
        }
        if (c.lockedByTaskId != null) {
          err(`该条码已被拣货任务${c.lockedByTaskNo ? `（${c.lockedByTaskNo}）` : ''}锁定，无法移库`)
          return 'rejected'
        }
        if (product && c.productId !== product.productId) {
          err(`条码 ${c.barcode} 属于「${c.productName}」，与当前商品「${product.productName}」不符`)
          return 'rejected'
        }
        if (containers.length > 0 && c.warehouseId !== containers[0].warehouseId) {
          err(`条码 ${c.barcode} 属于「${c.warehouseName}」，跨仓库条码不可同批移库`)
          return 'rejected'
        }
        if (containers.some(item => item.containerId === c.containerId)) {
          warn(`库存条码 ${c.barcode} 已在移库清单中，请扫下一个`)
          return 'ignored'
        }
        const nextProduct: MoveProductInfo = product
          ? {
              ...product,
              productBarcode: product.productBarcode || c.productBarcode || null,
              unit: product.unit || c.unit || '',
            }
          : {
              productId: c.productId,
              productCode: c.productCode,
              productName: c.productName,
              productBarcode: c.productBarcode || null,
              unit: c.unit || '',
            }
        setProduct(nextProduct)
        setLastMove(null)
        const nextCount = containers.length + 1
        setContainers(prev => [...prev, {
          containerId: c.containerId,
          barcode: c.barcode,
          warehouseId: c.warehouseId,
          warehouseName: c.warehouseName,
          locationId: c.locationId,
          locationCode: c.locationCode,
          remainingQty: roundQuantity(c.remainingQty),
          unit: c.unit,
          containerKind: c.containerKind,
        }])
        ok(
          beforeProductVerified
            ? `已加入 ${c.barcode}（共 ${nextCount} 箱），可继续扫箱码或选目标库位`
            : `已加入 ${c.barcode}，还需扫一次商品条码核对品名`,
        )
        return 'accepted'
      } catch (e: unknown) {
        err(formatPdaInventoryError(e))
        return 'rejected'
      } finally {
        setBusy(false)
      }
    }

    // 2. 扫商品条码（P… / 商品条码 / 商品编码）
    const p = await readProduct(trimmed)
    if (!p) return 'rejected'
    if (beforeProductVerified) {
      warn('商品条码已核验，请继续扫描库存条码或进入下一步')
      return 'ignored'
    }
    if (!product) {
      setProduct({
        productId: p.productId,
        productCode: p.productCode,
        productName: p.productName,
        productBarcode: p.productBarcode || null,
        unit: p.unit || '',
      })
      setLastMove(null)
    }
    setBeforeProductVerified(true)
    ok(product ? `商品条码核验通过：${p.productName}` : `商品已核验：${p.productName}，请扫描本次要移的所有库存条码`)
    return 'accepted'
  }, [beforeProductVerified, busy, containers, err, ok, product, readProduct, warn])

  /** 第二步（目标库位）：扫描或输入同仓目标库位 */
  const handleScanLocation = useCallback(async (raw: string): Promise<PdaScanOutcome> => {
    const trimmed = raw.trim()
    if (!trimmed || busy || !containers.length) return 'ignored'
    setBusy(true)
    try {
      const loc = await getLocationByCodeApi(trimmed).catch((error: unknown) => {
        if (error instanceof ApiClientError && error.status === 404) return null
        throw error
      })
      if (!loc?.id) {
        err('未找到该库位，请扫描本仓库位条码或输入库位编码')
        return 'rejected'
      }
      if (loc.warehouseId != null && Number(loc.warehouseId) !== containers[0].warehouseId) {
        err(`库位 ${loc.code} 不属于当前仓库（${containers[0].warehouseName}），请扫描本仓库位`)
        return 'rejected'
      }
      if (containers.every(c => c.locationId != null && c.locationId === loc.id)) {
        warn(`待移条码当前均已在库位 ${loc.code}，无需重复移库`)
        return 'rejected'
      }
      setTargetLocation({ id: loc.id, code: loc.code })
      setAfterProductVerified(false)
      setAfterVerifiedIds(new Set())
      setCommitError(null)
      setStep('after')
      ok(`已选定目标库位 ${loc.code}，货到位后再扫一遍商品条码和全部库存条码`)
      return 'accepted'
    } catch (e: unknown) {
      err(formatPdaActionError(e, '查询库位失败，请重试'))
      return 'rejected'
    } finally {
      setBusy(false)
    }
  }, [busy, containers, err, ok, warn])

  /** 第三步（移后复核）：再扫一遍商品条码 + 全部库存条码，扫齐即自动提交 */
  const handleScanAfter = useCallback(async (raw: string): Promise<PdaScanOutcome> => {
    const trimmed = raw.trim()
    if (!trimmed || busy || !product || !targetLocation) return 'ignored'

    // 清单内的库存码按原箱复核，不能被同名商品条码截走。
    const matched = containers.find(c => c.barcode.toUpperCase() === trimmed.toUpperCase())
    if (matched) {
      if (afterVerifiedIds.has(matched.containerId)) {
        warn(`库存条码 ${matched.barcode} 已复核，请复扫下一个`)
        return 'ignored'
      }
      const nextIds = new Set(afterVerifiedIds)
      nextIds.add(matched.containerId)
      setAfterVerifiedIds(nextIds)
      const doneNow = afterProductVerified && nextIds.size === containers.length
      if (doneNow) {
        const committed = await submitBatchMove(product, containers, targetLocation)
        return committed ? 'accepted' : 'rejected'
      }
      const remainBoxes = containers.length - nextIds.size
      ok(
        remainBoxes === 0
          ? `已复核 ${matched.barcode}，请再补扫商品条码完成移库`
          : `已复核 ${matched.barcode}（${nextIds.size}/${containers.length} 箱），请继续复扫`,
      )
      return 'accepted'
    }

    if (parseBarcode(trimmed).type === 'container') {
      err(`条码 ${trimmed} 不匹配商品条码或本次移库清单，请核对实物标签`)
      return 'rejected'
    }
    const checked = await readProduct(trimmed)
    if (!checked) return 'rejected'
    if (afterProductVerified) {
      warn('商品条码已复核，请继续复扫剩余库存条码')
      return 'ignored'
    }
    setAfterProductVerified(true)
    if (afterVerifiedIds.size === containers.length) {
      const committed = await submitBatchMove(product, containers, targetLocation)
      return committed ? 'accepted' : 'rejected'
    }
    ok(`商品条码已复核，还剩 ${containers.length - afterVerifiedIds.size} 个库存条码待复扫`)
    return 'accepted'
  }, [afterProductVerified, afterVerifiedIds, busy, containers, err, ok, product, readProduct, submitBatchMove, targetLocation, warn])

  const beforeScannerPlaceholder = !product
    ? '先扫商品条码，再扫库存条码（I…/B…）'
    : !beforeProductVerified
      ? '请补扫商品条码，或继续扫库存条码'
      : containers.length === 0
        ? '扫描本次要移的所有库存条码（I…/B…）'
        : '继续扫库存条码，或点上方选库位'

  return (
    <div className="flex min-h-screen flex-1 flex-col bg-background">
      <PdaHeader
        title="库内移库"
        onBack={handleBackNavigation}
        right={containers.length > 0 ? (
          <span className="rounded-full bg-primary/10 px-2.5 py-1 text-xs font-semibold tabular-nums text-primary">
            {containers.length} 箱
          </span>
        ) : undefined}
      />
      <PdaFlash flash={flash} />
      <PdaFlowSteps steps={MOVE_STEPS} currentId={step} />

      <div className="max-w-md mx-auto flex-1 w-full px-4 py-4 space-y-3 overflow-y-auto">
        <PdaCriticalActionNotice
          blockedReason={moveAction.blockedReason}
          pendingRecord={moveAction.pendingRecord}
          confirming={moveAction.confirming}
          phase={moveAction.phase}
          phaseMessage={moveAction.phaseMessage}
          lastErrorMessage={moveAction.lastErrorMessage}
          onConfirm={() => {
            void moveAction.confirmPending().then((status) => {
              if (!status) return
              if (status.status === 'pending') warn(status.message || '系统还未确认移库结果，请稍后再查')
              if (status.status === 'not_found') warn(status.message || '未找到上次移库记录，请核对库位后再决定是否重试')
              if (status.status === 'failed') err(status.message || '上次移库未成功，请核对后重试')
            })
          }}
          onRetry={moveAction.canRetry ? () => { void moveAction.retryPending().catch(e => err(e instanceof Error ? e.message : '重试失败')) } : undefined}
          onClear={() => moveAction.clearPending()}
          onDismissError={() => moveAction.clearError()}
        />
        {/* 第一步：移前核验 */}
        {step === 'before' && (
          <>
            {!product && containers.length === 0 ? (
              <PdaEmptyCard
                icon={<MapPin className="h-12 w-12 text-muted-foreground" />}
                title="移前核验：扫商品码与库存条码"
                description="① 移前先扫商品条码，再扫齐本次要移的所有库存条码（I… / B…）；② 扫描目标库位；③ 搬到位后再把商品条码和全部库存条码复扫一遍，扫齐自动完成移库。"
              />
            ) : (
              <>
                {product && (
                  <PdaCard padding="sm" className={`space-y-2.5 ${beforeProductVerified ? 'border-success/40' : 'border-warning/50'}`}>
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <PdaProductIdentity code={product.productCode} name={product.productName} view="detail" />
                        {product.productBarcode && product.productBarcode !== product.productCode && (
                          <p className="mt-0.5 font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">
                            商品条码：{product.productBarcode}
                          </p>
                        )}
                      </div>
                      {beforeProductVerified ? (
                        <SoftStatusLabel label="商品已核验" tone="success" />
                      ) : (
                        <SoftStatusLabel label="待扫商品码" tone="warning" />
                      )}
                    </div>
                    {!beforeProductVerified && (
                      <p className="rounded-xl bg-warning/10 px-3 py-2 text-xs text-warning-ink">
                        请扫一次该商品的商品条码核对品名，核验通过后才可进入下一步。
                      </p>
                    )}
                    <div className="grid grid-cols-3 gap-2 border-t border-border/60 pt-2.5 text-center tabular-nums">
                      <div className="rounded-xl bg-muted/50 px-2 py-1.5">
                        <p className="text-xs text-muted-foreground">已扫箱数</p>
                        <p className="mt-0.5 text-sm font-bold text-foreground">{containers.length}</p>
                      </div>
                      <div className="rounded-xl bg-primary/10 px-2 py-1.5">
                        <p className="text-xs text-primary/80">合计数量</p>
                        <p className="mt-0.5 text-sm font-bold text-primary">
                          {formatQty(totalQty)}{product.unit ? ` ${product.unit}` : ''}
                        </p>
                      </div>
                      <div className="rounded-xl bg-muted/50 px-2 py-1.5">
                        <p className="text-xs text-muted-foreground">原库位</p>
                        <p className="mt-0.5 break-all font-mono text-xs font-bold leading-5 text-foreground">
                          {sourceLocationsSummary}
                        </p>
                      </div>
                    </div>
                  </PdaCard>
                )}

                <PdaCard padding="sm" className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-sm font-semibold text-foreground">
                      本次待移库存条码（{containers.length}）
                    </p>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={resetAll}
                      className="text-xs text-muted-foreground hover:text-destructive-ink disabled:opacity-40"
                    >
                      清空重扫
                    </button>
                  </div>
                  {containers.length === 0 ? (
                    <p className="rounded-xl border border-dashed border-border bg-muted/20 px-3 py-4 text-center text-xs text-muted-foreground">
                      请逐一扫描本次要移的所有库存条码（I… / B…）
                    </p>
                  ) : (
                    <div className="space-y-2">
                      {containers.map((box, idx) => (
                        <div
                          key={box.containerId}
                          className="flex items-center justify-between gap-2 rounded-xl border border-border bg-muted/20 px-3 py-2"
                        >
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground tabular-nums">
                                #{idx + 1}
                              </span>
                              <span className="font-mono text-sm font-bold text-foreground [overflow-wrap:anywhere]">
                                {box.barcode}
                              </span>
                              <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                                {box.containerKind === 'plastic_box' ? '散件盒' : '整件'}
                              </span>
                            </div>
                            <p className="inline-flex items-center gap-1 font-mono text-xs text-muted-foreground">
                              <MapPin className="h-3 w-3 shrink-0" aria-hidden="true" />
                              <span>{box.locationCode ?? '无库位'}</span>
                            </p>
                          </div>
                          <div className="flex shrink-0 items-center gap-2">
                            <span className="text-sm font-bold tabular-nums text-primary">
                              {formatQty(box.remainingQty)} {box.unit}
                            </span>
                            <button
                              type="button"
                              aria-label={`移除 ${box.barcode}`}
                              disabled={busy}
                              onClick={() => setContainers(prev => prev.filter(x => x.containerId !== box.containerId))}
                              className="flex min-h-9 min-w-9 items-center justify-center rounded-lg text-muted-foreground hover:bg-destructive/10 hover:text-destructive-ink disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            >
                              <Trash2 className="h-4 w-4" aria-hidden="true" />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </PdaCard>
              </>
            )}

            {lastMove && (
              <div className="rounded-2xl border border-success/30 bg-success/10 px-4 py-3 text-xs text-success-ink space-y-1">
                <p className="font-semibold">最近一次移库已完成（双扫核验通过）</p>
                <p className="[overflow-wrap:anywhere]">
                  {lastMove.productName} · 共 {lastMove.movedCount} 箱（{formatQty(lastMove.totalQty)}{lastMove.unit ? ` ${lastMove.unit}` : ''}）
                </p>
                <p className="flex items-center gap-1.5 font-mono">
                  <span>{lastMove.fromLocations}</span>
                  <ArrowRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span className="font-semibold">{lastMove.toLocation}</span>
                </p>
                <p className="font-mono text-success-ink/80 [overflow-wrap:anywhere]">
                  条码：{lastMove.barcodes.join('、')}
                </p>
              </div>
            )}
          </>
        )}

        {/* 第二步：扫描目标库位 */}
        {step === 'location' && product && (
          <>
            <PdaCard padding="sm" className="space-y-2.5 border-primary/35">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <PdaProductIdentity code={product.productCode} name={product.productName} view="detail" />
                </div>
                <SoftStatusLabel label="移前已核验" tone="success" />
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2 text-xs text-muted-foreground tabular-nums">
                <span>待移 {containers.length} 箱 · 共 {formatQty(totalQty)}{product.unit ? ` ${product.unit}` : ''}</span>
                <span className="font-mono">原库位：{sourceLocationsSummary}</span>
              </div>
              <p className="font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">
                条码：{containers.map(c => c.barcode).join('、')}
              </p>
              <Button
                type="button"
                variant="outline"
                size="pda"
                className="w-full"
                disabled={busy}
                onClick={() => setStep('before')}
              >
                返回增减待移条码
              </Button>
            </PdaCard>

            <PdaEmptyCard
              icon={<MapPin className="h-12 w-12 text-primary" />}
              title="请扫描目标库位"
              description="扫描同仓目标库位条码或手动输入库位编码；选定后把货搬到位，再复扫商品条码与全部库存条码完成移库。"
            />
          </>
        )}

        {/* 第三步：移后复核 */}
        {step === 'after' && product && targetLocation && (
          <>
            <PdaCard padding="sm" className="space-y-2.5 border-primary/40">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-xs text-muted-foreground">目标库位</p>
                  <p className="flex items-center gap-1.5 font-mono text-base font-bold text-primary">
                    <MapPin className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span>{targetLocation.code}</span>
                  </p>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setStep('location')
                    setAfterProductVerified(false)
                    setAfterVerifiedIds(new Set())
                    setCommitError(null)
                  }}
                  className="min-h-9 rounded-lg border border-border px-2.5 text-xs font-medium text-muted-foreground hover:text-foreground disabled:opacity-40"
                >
                  更换库位
                </button>
              </div>
              <div className="space-y-1.5 border-t border-border/60 pt-2">
                <div className="flex items-center justify-between text-xs tabular-nums">
                  <span className="font-semibold text-foreground">移后复核进度（商品码 + 全部库存条码）</span>
                  <span className="font-semibold text-primary">{afterDoneCount} / {afterTotalCount}</span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                  <div
                    className={`h-full transition-all duration-200 ${allAfterVerified ? 'bg-success' : 'bg-primary'}`}
                    style={{ width: `${afterPct}%` }}
                  />
                </div>
              </div>
            </PdaCard>

            {commitError && (
              <p role="alert" className="rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive-ink">
                {commitError}
              </p>
            )}

            <PdaCard padding="sm" className="space-y-2">
              <p className="text-xs text-muted-foreground">
                货已搬至 <span className="font-mono font-semibold text-foreground">{targetLocation.code}</span> 后，请再扫一遍下方全部条码，扫齐即自动完成移库：
              </p>
              <ul className="divide-y divide-border/60 rounded-xl border border-border/70 bg-background/60">
                {/* 商品条码复核项 */}
                <li className="flex items-center justify-between gap-2 px-3 py-2.5">
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex items-center gap-1.5">
                      <Package className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
                      <span className="text-xs font-semibold text-primary">商品条码</span>
                      <span className="font-mono text-sm font-bold text-foreground [overflow-wrap:anywhere]">
                        {product.productBarcode || product.productCode}
                      </span>
                    </div>
                    <p className="break-words text-xs text-muted-foreground">{product.productName}</p>
                  </div>
                  {afterProductVerified ? (
                    <span className="inline-flex shrink-0 items-center gap-1 text-xs font-semibold text-success-ink">
                      <CircleCheck className="h-4 w-4" aria-hidden="true" />
                      <span>已复核</span>
                    </span>
                  ) : (
                    <SoftStatusLabel label="待复扫" tone="warning" />
                  )}
                </li>

                {/* 全部库存条码复核项 */}
                {containers.map((box) => {
                  const verified = afterVerifiedIds.has(box.containerId)
                  return (
                    <li key={box.containerId} className="flex items-center justify-between gap-2 px-3 py-2.5">
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono text-sm font-bold text-foreground [overflow-wrap:anywhere]">
                            {box.barcode}
                          </span>
                          <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                            {box.containerKind === 'plastic_box' ? '散件盒' : '整件'}
                          </span>
                        </div>
                        <p className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
                          <span>{formatQty(box.remainingQty)} {box.unit}</span>
                          <span className="font-mono">{box.locationCode ?? '无库位'} → {targetLocation.code}</span>
                        </p>
                      </div>
                      {verified ? (
                        <span className="inline-flex shrink-0 items-center gap-1 text-xs font-semibold text-success-ink">
                          <CircleCheck className="h-4 w-4" aria-hidden="true" />
                          <span>已复核</span>
                        </span>
                      ) : (
                        <SoftStatusLabel label="待复扫" tone="warning" />
                      )}
                    </li>
                  )
                })}
              </ul>
            </PdaCard>
          </>
        )}
      </div>

      {/* 统一底部操作栏：按钮在上、扫码框始终固定在最底部 */}
      <PdaBottomBar>
        {step === 'before' && (product || containers.length > 0) && (
          <Button
            type="button"
            size="pda"
            className="w-full font-semibold tabular-nums"
            disabled={busy || !beforeReady}
            onClick={() => setStep('location')}
          >
            {!beforeProductVerified
              ? '请先扫描商品条码完成核验'
              : containers.length === 0
                ? '请扫描本次要移的库存条码'
                : `下一步：扫目标库位（${containers.length} 箱 · ${formatQty(totalQty)}${product?.unit ? ` ${product.unit}` : ''}）`}
          </Button>
        )}

        {step === 'after' && allAfterVerified && product && targetLocation && (
          <Button
            type="button"
            size="pda"
            className="w-full font-semibold"
            disabled={busy}
            onClick={() => { void submitBatchMove(product, containers, targetLocation) }}
          >
            {busy ? '提交移库中…' : '重试提交移库'}
          </Button>
        )}

        {!(step === 'after' && allAfterVerified) && (
          <PdaScanner
            key={`move-scanner-${step}`}
            onScan={
              step === 'before'
                ? handleScanBefore
                : step === 'location'
                  ? handleScanLocation
                  : handleScanAfter
            }
            placeholder={
              step === 'before'
                ? beforeScannerPlaceholder
                : step === 'location'
                  ? '扫描目标库位条码或输入库位编码'
                  : '复扫商品条码或本次移库库存条码'
            }
            disabled={busy || moveAction.submitBlocked}
            busy={busy}
          />
        )}
      </PdaBottomBar>
      {leaveConfirmOpen && (
        <PdaDialog
          title="移库尚未完成，确定离开吗？"
          description={`已核验 ${containers.length} 个库存条码。离开将清空当前移库草稿，需重新扫码。`}
          onDismiss={() => setLeaveConfirmOpen(false)}
          footer={(
            <div className="flex gap-2">
              <Button type="button" variant="outline" className="min-h-11 flex-1" onClick={() => setLeaveConfirmOpen(false)}>
                继续移库
              </Button>
              <Button
                type="button"
                variant="destructive"
                className="min-h-11 flex-1"
                onClick={() => {
                  setLeaveConfirmOpen(false)
                  resetAll()
                  navigate('/pda')
                }}
              >
                清空并离开
              </Button>
            </div>
          )}
        />
      )}
    </div>
  )
}
