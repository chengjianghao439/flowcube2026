import { qty as formatQty } from '@/lib/format'
import PdaProductIdentity from '@/components/pda/PdaProductIdentity'
/**
 * PDA 出库确认  /pda/ship
 * 逐箱扫描物流码或箱码 → 核对每一箱所装商品与数量 → 全部箱核对完成后确认本任务出库
 */
import { useState, useCallback, useEffect } from 'react'
import { Truck, CircleCheck, Package, Ban } from 'lucide-react'
import { useNavigate, useParams } from 'react-router-dom'
import { useMutation, useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import { parseBarcode } from '@/utils/barcode'
import PdaScanner, { type PdaScanOutcome } from '@/components/pda/PdaScanner'
import PdaHeader, { PdaRefreshButton } from '@/components/pda/PdaHeader'
import PdaSection from '@/components/pda/PdaSection'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaDialog from '@/components/pda/PdaDialog'
import PdaFlash from '@/components/pda/PdaFlash'
import PdaManualPrintButton from '@/components/pda/PdaManualPrintButton'
import PdaShipPhotoCapture from '@/components/pda/PdaShipPhotoCapture'
import { PdaEmptyCard, PdaLoading, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { Button } from '@/components/ui/button'
import { isComposingKey } from '@/lib/pdaInput'
import { Input } from '@/components/ui/input'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { getPackageByBarcodeApi, getPackagesApi, verifyPackageShipApi } from '@/api/packages'
import { getTaskByIdApi, shipTaskApi, getReturnOutPendingApi, verifyReturnBarcodeApi, type WarehouseTaskShipPhoto } from '@/api/warehouse-tasks'
import { WT_STATUS, WT_STATUS_NAME, WT_STATUS_TONE } from '@/constants/warehouseTaskStatus'
import type { PackageShipInfo } from '@/api/packages'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { usePdaWriteAccess } from '@/hooks/usePdaWriteAccess'
import { PERMISSIONS } from '@/lib/permission-codes'
import { useCriticalPdaAction } from '@/hooks/useCriticalPdaAction'
import PdaCriticalActionNotice from '@/components/pda/PdaCriticalActionNotice'
import { stateConfirmedMessage, taskReachedStatus } from '@/lib/pdaCriticalState'
import { formatPdaActionError, formatPdaErrorMessage } from '@/utils/displayFormatters'
import { aggregateUnitTotals, formatUnitTotalsCompact, formatUnitTotalsSummary, type UnitTotal } from '@/lib/unitSummary'
import { useAuthStore } from '@/store/authStore'

/** 待出库退货任务每页条数。AGENTS.md §0.2：轮询页面的分页批量不得小于 100
 *  （批量越小，自动取齐按 ceil(总数/批量) 串行请求越多）。本页 15 秒轮询，故取 100。 */
const RETURN_OUT_PAGE_SIZE = 100

function shipVerifiedStorageKey(taskId: number) {
  const uid = useAuthStore.getState().user?.id ?? 0
  return `pda:ship:verified:${uid}:${taskId}`
}

function readStoredVerifiedBarcodes(taskId: number): string[] {
  try {
    const raw = window.sessionStorage.getItem(shipVerifiedStorageKey(taskId))
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string' && v.length > 0) : []
  } catch {
    return []
  }
}

function writeStoredVerifiedBarcodes(taskId: number, barcodes: string[]) {
  try {
    if (barcodes.length) {
      window.sessionStorage.setItem(shipVerifiedStorageKey(taskId), JSON.stringify(barcodes))
    } else {
      window.sessionStorage.removeItem(shipVerifiedStorageKey(taskId))
    }
  } catch { /* ignore storage quota/privacy errors */ }
}

// 这四个是只读参数的纯函数，原先定义在组件体内，于是每次渲染都是新引用，
// handleScan（useCallback）没法把它们写进依赖。提到模块级后既不再是依赖，
// 也不会随渲染重建。
function warehouseStatusName(data: PackageShipInfo) {
  const status = data.warehouseTaskStatus ?? data.taskStatus
  return data.warehouseTaskStatusName || data.taskStatusName || WT_STATUS_NAME[String(status) as keyof typeof WT_STATUS_NAME] || `状态 ${status}`
}

function warehouseStatus(data: PackageShipInfo) {
  return Number(data.warehouseTaskStatus ?? data.taskStatus)
}

function canShip(data: PackageShipInfo) {
  return warehouseStatus(data) === WT_STATUS.SHIPPING && !data.cancelRequestedAt && !data.adjustmentPending
}

function isReturnTaskAdjustmentPending(task: {
  adjustmentPending?: boolean | null
  adjustmentRequestedAt?: string | null
}) {
  return Boolean(task.adjustmentPending || task.adjustmentRequestedAt)
}

function isReturnTaskShipEligible(task: {
  status: number | string
  cancelRequestedAt?: string | null
  adjustmentPending?: boolean | null
  adjustmentRequestedAt?: string | null
}) {
  return (
    Number(task.status) === WT_STATUS.SHIPPING
    && !task.cancelRequestedAt
    && !isReturnTaskAdjustmentPending(task)
  )
}

function shipBlockedMessage(data: PackageShipInfo) {
  const statusName = warehouseStatusName(data)
  if (data.cancelRequestedAt) return '任务正在拣货退回中，不能出库'
  if (data.adjustmentPending) return '任务有待确认的改单，不能出库'
  if (warehouseStatus(data) === WT_STATUS.PACKING) {
    const openPackages = data.packages.filter(pkg => pkg.status !== 2 && pkg.status !== 3).length
    // 工人只需要知道「还差什么、去哪补」，状态名放括注，不做主句
    return openPackages > 0
      ? `还有 ${openPackages} 箱未打包，不能出库`
      : `请先完成打包（当前「${statusName}」）`
  }
  return `当前「${statusName}」，不能出库`
}

function isDirectWaybillBlocked(data: PackageShipInfo) {
  const dw = data.directWaybillSummary
  return Boolean(dw?.requiresClosure && !dw.ready)
}

function directWaybillStatusLabel(status: NonNullable<PackageShipInfo['directWaybillSummary']>['status']) {
  if (status === 'ready') return { label: '已取号', tone: 'success' as const }
  if (status === 'failed') return { label: '取号失败', tone: 'danger' as const }
  if (status === 'missing') return { label: '缺少运单', tone: 'danger' as const }
  if (status === 'pending') return { label: '取号中', tone: 'active' as const }
  return { label: '无需直连', tone: 'draft' as const }
}

function directWaybillBlockedMessage(data: PackageShipInfo) {
  const dw = data.directWaybillSummary
  if (!dw?.requiresClosure || dw.ready) return null
  if (dw.status === 'missing') {
    return `直连快递（${dw.carrierName || dw.platformCode || '快递'}）缺少有效电子面单，无法出库；请先在物流管理页核查或重新生成`
  }
  if (dw.status === 'failed') {
    return `直连快递取号失败${dw.errorMessage ? `（${dw.errorMessage}）` : ''}，无法出库；请先在物流管理页修正后重试`
  }
  return `直连快递电子面单仍在取号中（已取号 ${dw.fetchedCount}/${dw.totalCount} 批），请稍候刷新确认后再出库`
}

export default function PdaShipPage() {
  const { id: routeIdParam } = useParams<{ id?: string }>()
  const routeTaskId = routeIdParam && Number.isInteger(Number(routeIdParam)) && Number(routeIdParam) > 0 ? Number(routeIdParam) : 0
  // 路由切换要同时丢弃旧单的在途读取、扫码状态和照片，不能让旧响应填回新页面。
  return <ShipTaskView key={routeTaskId} routeTaskId={routeTaskId} />
}

function ShipTaskView({ routeTaskId }: { routeTaskId: number }) {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const { flash, ok, err, warn } = usePdaFeedback()
  const canShipWrite = usePdaWriteAccess(PERMISSIONS.WAREHOUSE_TASK_SHIP)
  const [info, setInfo]       = useState<PackageShipInfo | null>(null)
  const [loading, setLoading] = useState(false)
  const [routeLoadError, setRouteLoadError] = useState<string | null>(null)
  const [routeNoPackages, setRouteNoPackages] = useState(false)
  const [routeTaskContext, setRouteTaskContext] = useState<{
    id: number
    taskNo: string
    taskType?: string
    status: number
    statusName: string
    cancelRequestedAt?: string | null
    adjustmentPending?: boolean
    adjustmentRequestedAt?: string | null
    partyName?: string | null
    warehouseName?: string | null
    itemCount: number
    totalRequired: number
    unitTotals?: UnitTotal[]
    lockedBarcodes?: string[]
    verifiedBarcodes?: string[]
    priority?: number
  } | null>(null)
  const [routeReloadNonce, setRouteReloadNonce] = useState(0)
  const [doneTaskId, setDoneTaskId] = useState<number | null>(null)
  const [pendingShipTask, setPendingShipTask] = useState<{
    id: number
    taskNo: string
    partyName?: string | null
    warehouseName?: string | null
    totalRequired: number
    unitTotals?: UnitTotal[]
    lockedBarcodes?: string[]
    verifiedBarcodes?: string[]
  } | null>(null)
  const [returnScanInput, setReturnScanInput] = useState('')
  const [returnVerifiedBarcodes, setReturnVerifiedBarcodes] = useState<string[]>([])
  const [verifyingReturnBarcode, setVerifyingReturnBarcode] = useState(false)
  const [shipPhotos, setShipPhotos] = useState<WarehouseTaskShipPhoto[]>([])
  const [returnShipPhotos, setReturnShipPhotos] = useState<WarehouseTaskShipPhoto[]>([])
  const [verifiedBarcodes, setVerifiedBarcodes] = useState<string[]>([])
  const [lastScannedBarcode, setLastScannedBarcode] = useState<string | null>(null)

  const mergeServerVerified = useCallback((shipInfo: PackageShipInfo, extra: string[] = []) => {
    const validSet = new Set(shipInfo.packages.filter(pkg => pkg.status !== 3).map(pkg => pkg.barcode))
    const serverVerified = shipInfo.packages
      .filter(pkg => pkg.status === 2 && Boolean(pkg.shipVerifiedAt))
      .map(pkg => pkg.barcode)
    const stored = readStoredVerifiedBarcodes(shipInfo.warehouseTaskId)
    return [...new Set([...serverVerified, ...stored, ...extra])].filter(b => validSet.has(b))
  }, [])

  const resetActiveTask = useCallback(() => {
    if (info?.warehouseTaskId) writeStoredVerifiedBarcodes(info.warehouseTaskId, [])
    setInfo(null)
    setDoneTaskId(null)
    setShipPhotos([])
    setVerifiedBarcodes([])
    setLastScannedBarcode(null)
    if (routeTaskId) navigate('/pda/ship', { replace: true })
  }, [info?.warehouseTaskId, navigate, routeTaskId])

  const refreshActiveTask = useCallback(async () => {
    if (!info?.barcode) return
    setLoading(true)
    try {
      const latest = await getPackageByBarcodeApi(info.barcode)
      if (!latest) return
      if (latest.warehouseTaskId !== info.warehouseTaskId) {
        err('箱码与当前任务不一致，请核对任务后重试')
        return
      }
      setInfo(latest)
      setShipPhotos(latest.shipPhotos ?? [])
      setVerifiedBarcodes(prev => {
        const merged = mergeServerVerified(latest, prev)
        writeStoredVerifiedBarcodes(latest.warehouseTaskId, merged)
        return merged
      })
      if (latest.directWaybillSummary?.requiresClosure && latest.directWaybillSummary.ready) {
        ok('直连电子面单已取号，可确认出库')
      }
    } catch (e: unknown) {
      err(formatPdaActionError(e, '刷新任务状态失败，请稍后重试'))
    } finally {
      setLoading(false)
    }
  }, [err, info?.barcode, info?.warehouseTaskId, mergeServerVerified, ok])

  const pendingReturnDetailQuery = useQuery({
    queryKey: ['pda-return-out-detail', pendingShipTask?.id],
    queryFn: () => getTaskByIdApi(pendingShipTask!.id, { skipGlobalError: true }),
    enabled: Boolean(pendingShipTask?.id),
    refetchOnMount: 'always',
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
  })

  useEffect(() => {
    if (!pendingShipTask?.id) {
      setReturnShipPhotos([])
      setReturnVerifiedBarcodes([])
      return
    }
    if (pendingReturnDetailQuery.data && pendingReturnDetailQuery.data.id === pendingShipTask.id) {
      setReturnShipPhotos(pendingReturnDetailQuery.data.shipPhotos ?? [])
      setReturnVerifiedBarcodes(
        Array.isArray(pendingReturnDetailQuery.data.verifiedBarcodes)
          ? pendingReturnDetailQuery.data.verifiedBarcodes
          : (pendingShipTask.verifiedBarcodes ?? []),
      )
    } else if (Array.isArray(pendingShipTask.verifiedBarcodes)) {
      setReturnVerifiedBarcodes(pendingShipTask.verifiedBarcodes)
    }
  }, [pendingShipTask?.id, pendingShipTask?.verifiedBarcodes, pendingReturnDetailQuery.data])

  const reloadRouteTask = useCallback(() => {
    setRouteReloadNonce(n => n + 1)
  }, [])

  // 支持 /pda/ship/:id 路由深链：加载对应任务包裹明细；读取失败时保留目标任务上下文并可重试，绝不串台展示其他退货任务
  useEffect(() => {
    if (!routeTaskId) {
      setRouteLoadError(null)
      setRouteNoPackages(false)
      setRouteTaskContext(null)
      return
    }
    let cancelled = false
    setLoading(true)
    setRouteLoadError(null)
    setRouteNoPackages(false)
    setRouteTaskContext(null)
    void (async () => {
      try {
        const pkgs = await getPackagesApi(routeTaskId, { skipGlobalError: true })
        if (cancelled) return
        const activePkg = pkgs.find(p => p.status !== 3)
        if (activePkg?.barcode) {
          const shipInfo = await getPackageByBarcodeApi(activePkg.barcode)
          if (cancelled) return
          if (shipInfo && shipInfo.warehouseTaskId !== routeTaskId) {
            setRouteLoadError('箱码与指定任务不一致，请核对任务后重试')
            return
          }
          if (shipInfo) {
            setInfo(shipInfo)
            setShipPhotos(shipInfo.shipPhotos ?? [])
            const restored = mergeServerVerified(shipInfo)
            writeStoredVerifiedBarcodes(shipInfo.warehouseTaskId, restored)
            setVerifiedBarcodes(restored)
            setLastScannedBarcode(restored[restored.length - 1] ?? null)
            return
          }
          setRouteLoadError('未读取到物流箱详情，请重试')
          return
        }
        // 无物流箱时按任务真实类型区分：退货出库聚焦当前退货单，普通销售单提示无箱并停留原单
        const task = await getTaskByIdApi(routeTaskId, { skipGlobalError: true })
        if (cancelled) return
        const taskItems = task?.items ?? []
        const unitTotals = aggregateUnitTotals(
          taskItems.map(it => ({ qty: it.pickedQty > 0 ? it.pickedQty : it.requiredQty, unit: it.unit })),
        )
        const ctx = {
          id: task.id,
          taskNo: task.taskNo,
          taskType: task.taskType,
          status: Number(task.status),
          statusName: task.statusName || WT_STATUS_NAME[String(task.status) as keyof typeof WT_STATUS_NAME] || `状态 ${task.status}`,
          cancelRequestedAt: task.cancelRequestedAt ?? null,
          adjustmentPending: isReturnTaskAdjustmentPending(task),
          adjustmentRequestedAt: task.adjustmentRequestedAt ?? null,
          partyName: task.customerName ?? null,
          warehouseName: task.warehouseName ?? null,
          itemCount: taskItems.length || task.itemCount || 0,
          totalRequired: task.totalRequired ?? 0,
          unitTotals,
          lockedBarcodes: Array.isArray(task.lockedBarcodes) ? task.lockedBarcodes : undefined,
          verifiedBarcodes: Array.isArray(task.verifiedBarcodes) ? task.verifiedBarcodes : undefined,
          priority: task.priority,
        }
        setRouteTaskContext(ctx)
        if (task.taskType !== 'purchase_return' && task.taskType !== 'sale_return_out') {
          setRouteNoPackages(true)
        }
      } catch (e: unknown) {
        if (!cancelled) {
          setRouteLoadError(formatPdaActionError(e, '加载出库任务失败，请重试'))
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => { cancelled = true }
  }, [mergeServerVerified, routeReloadNonce, routeTaskId])
  // 待出库的退货任务（采购退货 / 销售退货返货）：这两类跳过了打包，**没有包裹也没有物流箱码**，
  // 上面那条「扫箱码 → 反查包裹」的路径对它们无从下手。没有这个列表，货拣完了也出不了库，
  // 退货单就永远收不了口。列表常驻，扫到箱码时让位给单据详情。
  //
  // 分页：后端按 page/pageSize 返回，逐页翻。不能用「一次多拉一点」——排队量没有上界，
  // 抬上限只是把看不见的那张往后挪。已加载的页累积在前，任意排队长都能翻到底并出库。
  const isOnline = useNetworkStatus() === 'online'
  const returnOutQuery = useInfiniteQuery({
    queryKey: ['return-out-pending'],
    queryFn: ({ pageParam }) => getReturnOutPendingApi({ page: pageParam, pageSize: RETURN_OUT_PAGE_SIZE }),
    initialPageParam: 1,
    getNextPageParam: (_last, allPages) => {
      const loaded = allPages.reduce((n, p) => n + p.list.length, 0)
      return loaded < (allPages[0]?.total ?? 0) ? allPages.length + 1 : undefined
    },
    enabled: routeTaskId === 0,
    refetchInterval: isOnline && routeTaskId === 0 ? 15_000 : false,
  })
  const returnOutTasks = returnOutQuery.data?.pages.flatMap(p => p.list) ?? []
  const returnOutTotal = returnOutQuery.data?.pages[0]?.total ?? 0
  const shipAction = useCriticalPdaAction<{ taskId: number }>({
    action: `warehouse.ship.confirm`,
    requestAction: 'warehouse.ship',
    label: '出库确认',
    onConfirmed: async (data) => {
      const confirmedTaskId = data?.taskId ?? info?.warehouseTaskId ?? null
      if (confirmedTaskId) writeStoredVerifiedBarcodes(confirmedTaskId, [])
      setDoneTaskId(data?.taskId ?? null)
      ok('出库成功！')
      await qc.invalidateQueries({ queryKey: ['return-out-pending'] })
      if (routeTaskId > 0 && !info) {
        reloadRouteTask()
      }
    },
    resolveServerState: async ({ record }) => {
      const taskId = Number(record.metadata?.taskId ?? info?.warehouseTaskId ?? 0)
      if (!taskId) return { effective: false }
      const latest = await getTaskByIdApi(taskId, { skipGlobalError: true })
      if (taskReachedStatus(latest, WT_STATUS.SHIPPED)) {
        return { effective: true, data: { taskId }, message: stateConfirmedMessage('出库确认', latest.statusName) }
      }
      return { effective: false }
    },
  })

  const shipMut = useMutation({
    mutationFn: async ({ taskId }: { taskId: number; fromList?: boolean }) => {
      const result = await shipAction.run((requestKey, config) =>
        (config ? shipTaskApi(taskId, requestKey, config) : shipTaskApi(taskId, requestKey)).then((res) => res as { taskId: number }),
        { taskId },
      )
      return result
    },
    onSuccess: (result, vars) => {
      // 列表出库也要刷新：任务出库后应从待出库列表消失，否则操作员会对着已完成的单重复点。
      // 列表路径不切"出库完成"整页（那是扫箱码流程的落地页），清掉 done 留在列表继续作业。
      if (vars.fromList) {
        setDoneTaskId(null)
      }
      if (result.kind === 'pending') {
        warn('网络中断，出库结果待确认。请先确认结果，避免重复确认出库。')
      }
    },
    onError: (e: unknown) =>
      err(formatPdaErrorMessage((e as { message?: string })?.message, '出库失败，请确认任务状态或联系管理员')),
  })

  // 逐箱扫码核对：绝不扫一箱就自动整单出库，必须逐箱核对每箱所装商品与数量，全部有效箱核对完毕后由操作员点确认出库
  const handleScan = useCallback(async (raw: string): Promise<PdaScanOutcome> => {
    setDoneTaskId(null)
    const parsed = parseBarcode(raw)
    if (parsed.type !== 'box') {
      err(parsed.type === 'unknown'
        ? '条码未识别，请扫描物流条码或箱码（L…/BOX…）'
        : `这是${parsed.label}，请扫描物流条码或箱码（L…/BOX…）`)
      return 'rejected'
    }
    const normalizedCode = raw.trim().toUpperCase()
    setLoading(true)
    try {
      const res  = await getPackageByBarcodeApi(raw)
      const data = res!
      if (warehouseStatus(data) === WT_STATUS.SHIPPED)   { writeStoredVerifiedBarcodes(data.warehouseTaskId, []); err('该任务已完成出库'); return 'rejected' }
      if (warehouseStatus(data) === WT_STATUS.CANCELLED) { writeStoredVerifiedBarcodes(data.warehouseTaskId, []); err('该任务已取消'); return 'rejected' }
      if (data.cancelRequestedAt) {
        writeStoredVerifiedBarcodes(data.warehouseTaskId, [])
        err(`任务 ${data.taskNo} 正在拣货退回中，禁止出库，请先处理退回任务`)
        return 'rejected'
      }
      if (data.adjustmentPending) {
        writeStoredVerifiedBarcodes(data.warehouseTaskId, [])
        err(`任务 ${data.taskNo} 有改单正在等待仓库确认，请先在「改单截停」处理完成后再出库`)
        return 'rejected'
      }

      // 指定任务从第一箱开始就要核对归属，通用入口沿用首箱选单。
      if (info && info.warehouseTaskId !== data.warehouseTaskId && (routeTaskId > 0 || verifiedBarcodes.length > 0)) {
        err(`该箱属于任务 ${data.taskNo}，与当前正在核对的任务 ${info.taskNo} 不一致，请继续扫描当前任务箱码或点击「切换」`)
        return 'rejected'
      }

      const isSameTask = info?.warehouseTaskId === data.warehouseTaskId
      setInfo(data)
      setShipPhotos(prev => (isSameTask && !data.shipPhotos ? prev : (data.shipPhotos ?? [])))
      if (!canShip(data)) {
        writeStoredVerifiedBarcodes(data.warehouseTaskId, [])
        setVerifiedBarcodes([])
        setLastScannedBarcode(null)
        err(shipBlockedMessage(data))
        return 'rejected'
      }

      const activeBoxes = data.packages.filter(pkg => pkg.status !== 3)
      const matched = data.packages.find(
        pkg => pkg.barcode.toUpperCase() === normalizedCode || pkg.barcode === data.barcode,
      )
      if (matched && matched.status === 3) {
        err(`箱 ${matched.barcode} 已作废，请核对有效箱码`)
        return 'rejected'
      }

      // 落库箱码出库核对（跨设备/刷新可续扫，后端出库前强校验 ship_verified_at）
      if (matched && matched.status === 2 && !matched.shipVerifiedAt && typeof verifyPackageShipApi === 'function') {
        await verifyPackageShipApi(matched.id)
      }

      const priorVerified = mergeServerVerified(data, isSameTask ? verifiedBarcodes : [])
      const matchedCode = matched?.barcode ?? data.barcode ?? null
      const alreadyVerified = Boolean(matchedCode && priorVerified.includes(matchedCode))
      const nextVerified = matchedCode && !alreadyVerified
        ? [...priorVerified, matchedCode]
        : priorVerified

      setVerifiedBarcodes(nextVerified)
      writeStoredVerifiedBarcodes(data.warehouseTaskId, nextVerified)
      setLastScannedBarcode(matchedCode)

      if (activeBoxes.length === 0) {
        ok('已加载任务，请核对无误后点击「确认本任务出库」')
        return 'accepted'
      }

      const verifiedActiveCount = activeBoxes.filter(pkg => nextVerified.includes(pkg.barcode)).length
      if (alreadyVerified) {
        warn(`箱 ${matchedCode} 已核对（${verifiedActiveCount}/${activeBoxes.length} 箱），请扫描其余待核对箱码`)
      } else if (verifiedActiveCount >= activeBoxes.length) {
        ok(`全部 ${activeBoxes.length} 箱已核对完成，核对箱内商品无误后请点击「确认本任务出库」`)
      } else {
        ok(`已核对 ${matchedCode}（${verifiedActiveCount}/${activeBoxes.length} 箱），请核对本箱商品并继续扫描下一箱`)
      }
      return 'accepted'
    } catch (e: unknown) {
      err(formatPdaActionError(e, '查询箱码失败，请确认条码或联系管理员'))
      return 'rejected'
    } finally { setLoading(false) }
  }, [err, info, mergeServerVerified, ok, routeTaskId, verifiedBarcodes, warn])

  const recoveryNotice = (
    <PdaCriticalActionNotice
      blockedReason={shipAction.blockedReason}
      pendingRecord={shipAction.pendingRecord}
      confirming={shipAction.confirming}
      phase={shipAction.phase}
      phaseMessage={shipAction.phaseMessage}
      lastErrorMessage={shipAction.lastErrorMessage}
      onConfirm={() => {
        void shipAction.confirmPending().then((status) => {
          if (!status) return
          if (status.status === 'pending') warn(formatPdaErrorMessage(status.message, '系统还未确认结果，请稍后再查'))
          if (status.status === 'state_unconfirmed') warn(formatPdaErrorMessage(status.message, '任务状态还未确认，请稍后再查'))
          if (status.status === 'not_found') warn(formatPdaErrorMessage(status.message, '未找到上次出库记录；请先刷新任务状态再决定是否重试'))
          if (status.status === 'failed') err(formatPdaErrorMessage(status.message, '出库失败，请确认任务状态或联系管理员'))
        })
      }}
      onClear={() => {
        shipAction.clearPending()
      }}
      onDismissError={() => shipAction.clearError()}
    />
  )

  if (info && doneTaskId === info.warehouseTaskId) return (
    <div className="pda-min-h-viewport flex flex-col items-center justify-center bg-background px-6 pt-[max(1.5rem,env(safe-area-inset-top))] pb-[max(1.5rem,env(safe-area-inset-bottom))] text-center">
      {recoveryNotice}
      <Truck className="h-16 w-16 text-primary mb-6" aria-hidden="true" />
      <h2 className="text-2xl font-bold text-foreground">本任务出库完成！</h2>
      <p className="text-muted-foreground mt-2 mb-1">仓库任务 <span className="font-mono font-semibold text-foreground">{info.taskNo}</span></p>
      <p className="text-muted-foreground mb-8">本批已发往 {info.customerName}，整单进度请查看销售单。</p>
      <div className="flex gap-3 w-full max-w-xs">
        <Button size="lg" variant="outline" className="px-3 flex-1" onClick={resetActiveTask}>继续出库</Button>
        <Button size="lg" className="px-3 flex-1" onClick={() => navigate('/pda')}>返回工作台</Button>
      </div>
    </div>
  )

  const activePackages = info ? info.packages.filter(pkg => pkg.status !== 3) : []
  const verifiedSet = new Set(verifiedBarcodes)
  const verifiedCount = activePackages.filter(pkg => verifiedSet.has(pkg.barcode)).length
  const totalBoxes = activePackages.length
  const orderUnitSummary = formatUnitTotalsCompact(
    aggregateUnitTotals(activePackages.flatMap(pkg => pkg.items)),
  )
  const currentWarehouseStatusName = info ? warehouseStatusName(info) : null
  const currentWarehouseStatusTone = info
    ? WT_STATUS_TONE[String(warehouseStatus(info)) as keyof typeof WT_STATUS_TONE] ?? 'draft'
    : 'draft'
  const currentCanShip = info ? canShip(info) : false
  const currentWaybillBlocked = info ? isDirectWaybillBlocked(info) : false
  const currentWaybillMessage = info ? directWaybillBlockedMessage(info) : null
  const allBoxesVerified = currentCanShip && (totalBoxes === 0 || verifiedCount >= totalBoxes)
  const hasShipPhotos = shipPhotos.length > 0
  // BODY_SPLIT
  return (
    <div className="flex min-h-screen flex-col bg-background">
      <PdaHeader
        title={canShipWrite ? '出库确认' : '出库进度'}
        onBack={() => navigate('/pda')}
        right={!info
          ? (routeTaskId > 0
            ? <PdaRefreshButton loading={loading} onRefresh={reloadRouteTask} />
            : <PdaRefreshButton loading={returnOutQuery.isFetching} onRefresh={() => returnOutQuery.refetch()} />)
          : <PdaRefreshButton loading={loading} onRefresh={() => refreshActiveTask()} />}
      />

      <PdaFlash flash={flash} />

      <div className="flex-1 overflow-y-auto">
        <div className="max-w-md mx-auto px-4 pt-5 pb-10 space-y-4">
          {recoveryNotice}
          {/* 扫码区移至底栏，此处保留加载状态 */}
          {loading && <div className="flex items-center justify-center gap-2 py-1"><PdaLoading size={16} /><span className="text-xs text-muted-foreground">查询中…</span></div>}

          {!info && routeTaskId > 0 && !loading && routeLoadError && (
            <div role="alert" className="rounded-2xl border border-destructive/35 bg-destructive/10 p-4 space-y-3">
              <div className="space-y-1">
                <p className="text-sm font-semibold text-destructive-ink">
                  出库任务 #{routeTaskId} 加载失败
                </p>
                <p className="text-xs leading-5 text-destructive-ink">{routeLoadError}</p>
              </div>
              <div className="flex gap-2">
                <Button type="button" size="pda" className="flex-1" onClick={reloadRouteTask}>
                  重试
                </Button>
                <Button type="button" size="pda" variant="outline" className="flex-1" onClick={() => navigate('/pda/ship')}>
                  返回出库列表
                </Button>
              </div>
            </div>
          )}

          {!info && routeTaskId > 0 && !loading && !routeLoadError && routeNoPackages && (
            <div className="rounded-2xl border border-border bg-card p-4 space-y-3">
              <div className="space-y-1">
                <p className="font-mono text-sm font-semibold text-foreground">
                  {routeTaskContext?.taskNo || `任务 #${routeTaskId}`}
                </p>
                <p className="text-xs leading-5 text-muted-foreground">
                  该出库任务暂无有效物流箱，请先完成打包或刷新重试。
                </p>
              </div>
              <div className="flex gap-2">
                <Button type="button" size="pda" className="flex-1" onClick={reloadRouteTask}>
                  刷新重试
                </Button>
                <Button type="button" size="pda" variant="outline" className="flex-1" onClick={() => navigate('/pda/ship')}>
                  返回出库列表
                </Button>
              </div>
            </div>
          )}

          {!info && routeTaskId > 0 && !loading && !routeLoadError && !routeNoPackages
            && routeTaskContext && (routeTaskContext.taskType === 'purchase_return' || routeTaskContext.taskType === 'sale_return_out') && (() => {
            const isCancelledPending = Boolean(routeTaskContext.cancelRequestedAt)
            const isAdjustmentPending = isReturnTaskAdjustmentPending(routeTaskContext)
            const canShipRouteReturn = isReturnTaskShipEligible(routeTaskContext)
            const routeReturnStatusTone =
              WT_STATUS_TONE[String(routeTaskContext.status) as keyof typeof WT_STATUS_TONE] ?? 'draft'
            const blockedText = isCancelledPending
              ? '该退货任务正在取消退回中，不能出库。'
              : isAdjustmentPending
                ? '该退货任务改单挂起中，请先完成改单确认。'
                : Number(routeTaskContext.status) === WT_STATUS.SHIPPED
                  ? '该退货任务已完成出库，无需重复操作。'
                  : Number(routeTaskContext.status) === WT_STATUS.CANCELLED
                    ? '该退货任务已取消，不能出库。'
                    : `当前状态「${routeTaskContext.statusName}」，尚未到达待出库阶段，不能出库。`
            return (
              <PdaSection title="指定退货出库任务">
                <div className="p-3.5 space-y-3">
                  <div className="rounded-xl border border-border bg-background/60 px-3 py-3 space-y-2.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-sm font-semibold text-foreground">{routeTaskContext.taskNo}</span>
                      {routeTaskContext.priority === 1 && <SoftStatusLabel label="加急" tone="danger" />}
                      <SoftStatusLabel
                        label={routeTaskContext.taskType === 'sale_return_out' ? '返货出库' : '采购退货'}
                        tone={routeTaskContext.taskType === 'sale_return_out' ? 'active' : 'draft'}
                      />
                      <SoftStatusLabel label={routeTaskContext.statusName} tone={routeReturnStatusTone} />
                    </div>
                    <p className="text-xs text-muted-foreground tabular-nums">
                      {[
                        routeTaskContext.partyName || routeTaskContext.warehouseName,
                        `${routeTaskContext.itemCount} 种商品`,
                        formatUnitTotalsSummary(routeTaskContext.unitTotals, routeTaskContext.totalRequired),
                      ].filter(Boolean).join(' · ')}
                    </p>
                    {canShipRouteReturn ? (
                      canShipWrite ? (
                        <Button
                          size="pda"
                          className="w-full"
                          disabled={shipMut.isPending || shipAction.submitBlocked}
                          onClick={() => {
                            setReturnScanInput('')
                            setReturnVerifiedBarcodes(routeTaskContext.verifiedBarcodes ?? [])
                            setReturnShipPhotos([])
                            setPendingShipTask(routeTaskContext)
                          }}
                        >
                          {shipMut.isPending ? '出库中…' : '确认出库'}
                        </Button>
                      ) : (
                        <p className="rounded-xl border border-border bg-muted/40 px-3 py-2 text-center text-xs text-muted-foreground">
                          当前账号仅具本仓查看权限，无出库操作权限
                        </p>
                      )
                    ) : (
                      <div className="space-y-2.5">
                        <div role="status" className="rounded-xl border border-warning/30 bg-warning/10 px-3 py-2 text-xs leading-5 text-warning-ink">
                          {blockedText}
                        </div>
                        <Button
                          type="button"
                          size="pda"
                          variant="outline"
                          className="w-full"
                          onClick={() => navigate('/pda/ship')}
                        >
                          返回出库列表
                        </Button>
                      </div>
                    )}
                  </div>
                </div>
              </PdaSection>
            )
          })()}

          {!info && routeTaskId === 0 && returnOutQuery.isError && (
            <PdaQueryError onRetry={() => { void returnOutQuery.refetch() }} />
          )}

          {!info && routeTaskId === 0 && !loading && !returnOutQuery.isLoading && !returnOutQuery.isError && returnOutTasks.length === 0 && (
            <PdaEmptyCard
              icon={<Truck className="h-12 w-12 text-muted-foreground" />}
              title={canShipWrite ? '扫描物流码或箱码出库' : '暂无待出库的退货任务'}
              description={canShipWrite ? '请逐箱扫描本任务全部物流码或箱码，核对每箱所装商品后再确认出库。退货出库任务会自动显示在这里' : undefined}
            />
          )}

          {/* 待出库的退货任务：没有包裹/物流箱码，只能从这里出库。扫到箱码后让位给单据详情。 */}
          {!info && routeTaskId === 0 && returnOutTasks.length > 0 && (
            <PdaSection title={`待出库的退货任务（${returnOutTotal}）`}>
              <div className="p-3.5 space-y-3">
                {canShipWrite && (
                  <p className="text-xs leading-5 text-muted-foreground">
                    退货出库没有物流箱码，请核对单据后点击确认出库。
                  </p>
                )}
                <div className="space-y-2.5">
                  {returnOutTasks.map(t => {
                    const unitText = formatUnitTotalsSummary(t.unitTotals, t.totalRequired)
                    return (
                    <div key={t.id} className="rounded-xl border border-border bg-background/60 px-3 py-3">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono text-sm font-semibold text-foreground">{t.taskNo}</span>
                            {t.priority === 1 && <SoftStatusLabel label="加急" tone="danger" />}
                            <SoftStatusLabel
                              label={t.taskType === 'sale_return_out' ? '返货出库' : '采购退货'}
                              tone={t.taskType === 'sale_return_out' ? 'active' : 'draft'}
                            />
                          </div>
                          <p className="mt-1 text-xs text-muted-foreground tabular-nums">
                            {[t.partyName || t.warehouseName, `${t.itemCount} 种商品`, unitText].filter(Boolean).join(' · ')}
                          </p>
                        </div>
                      </div>
                      {canShipWrite && (
                        <Button
                          size="pda"
                          className="mt-3 w-full"
                          disabled={shipMut.isPending || shipAction.submitBlocked}
                          onClick={() => {
                            setReturnScanInput('')
                            setReturnVerifiedBarcodes(t.verifiedBarcodes ?? [])
                            setReturnShipPhotos([])
                            setPendingShipTask(t)
                          }}
                        >
                          {shipMut.isPending ? '出库中…' : '确认出库'}
                        </Button>
                      )}
                    </div>
                  )})}
                </div>
                {returnOutQuery.hasNextPage && (
                  <Button
                    variant="outline"
                    size="pda"
                    className="w-full"
                    disabled={returnOutQuery.isFetchingNextPage}
                    onClick={() => void returnOutQuery.fetchNextPage()}
                  >
                    {returnOutQuery.isFetchingNextPage
                      ? '加载中…'
                      : `加载更多（已显示 ${returnOutTasks.length} / 共 ${returnOutTotal}）`}
                  </Button>
                )}
              </div>
            </PdaSection>
          )}

          {info && (
            <>
              {/* 单据摘要 */}
              <div className="rounded-2xl border border-border bg-card p-3.5 space-y-2.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-mono text-base font-semibold text-foreground break-all">{info.taskNo}</span>
                      {info.priority === 1 && <SoftStatusLabel label="加急" tone="danger" />}
                      <SoftStatusLabel label={currentWarehouseStatusName ?? '—'} tone={currentWarehouseStatusTone} className={currentWarehouseStatusTone === 'active' ? 'text-info-ink' : undefined} />
                    </div>
                    <p className="text-xs text-muted-foreground tabular-nums break-words">
                      {[
                        info.customerName,
                        info.warehouseName,
                        orderUnitSummary ? `${totalBoxes}箱 / ${orderUnitSummary}` : `${totalBoxes}箱`,
                      ].filter(Boolean).join(' · ')}
                    </p>
                  </div>
                  {canShipWrite && (
                    <button
                      type="button"
                      className="min-h-11 min-w-11 shrink-0 rounded-lg px-2 text-xs font-medium text-info-ink hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      disabled={loading || shipMut.isPending || shipAction.submitBlocked}
                      onClick={resetActiveTask}
                    >
                      切换
                    </button>
                  )}
                </div>
                {!currentCanShip ? (
                  <div role="status" className="rounded-xl border border-warning/30 bg-warning/10 px-3 py-2 text-xs leading-5 text-warning-ink">
                    {shipBlockedMessage(info)}
                  </div>
                ) : null}
                {info.directWaybillSummary?.isDirectCarrier ? (() => {
                  const dw = info.directWaybillSummary
                  const badge = directWaybillStatusLabel(dw.status)
                  return (
                    <div className={`rounded-xl border px-3 py-2.5 space-y-2 ${
                      currentWaybillBlocked
                        ? dw.status === 'failed' || dw.status === 'missing'
                          ? 'border-destructive/30 bg-destructive/10'
                          : 'border-warning/30 bg-warning/10'
                        : 'border-success/30 bg-success/5'
                    }`}>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-foreground">
                          直连电子面单{dw.carrierName ? ` · ${dw.carrierName}` : ''}
                        </span>
                        <SoftStatusLabel label={badge.label} tone={badge.tone} />
                      </div>
                      {dw.trackingNos.length > 0 ? (
                        <p className="font-mono text-xs text-foreground break-all">
                          运单号：{dw.trackingNos.join('、')}
                        </p>
                      ) : null}
                      {currentWaybillMessage ? (
                        <p role="status" className={`text-xs leading-5 ${
                          dw.status === 'failed' || dw.status === 'missing' ? 'text-destructive-ink' : 'text-warning-ink'
                        }`}>
                          {currentWaybillMessage}
                        </p>
                      ) : null}
                      {currentWaybillBlocked ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="min-h-11 px-3 text-xs"
                          disabled={loading || shipMut.isPending}
                          onClick={() => { void refreshActiveTask() }}
                        >
                          刷新运单状态
                        </Button>
                      ) : null}
                    </div>
                  )
                })() : null}
                {info.waybillPrintJobIds && info.waybillPrintJobIds.length > 0 ? (
                  <div className="rounded-xl border border-primary/30 bg-primary/5 p-3 space-y-2">
                    <p className="text-xs font-semibold text-foreground">
                      本单还有 {info.waybillPrintJobIds.length} 张电子面单待打印
                    </p>
                    <PdaManualPrintButton
                      compact
                      jobIds={info.waybillPrintJobIds}
                      label="打印电子面单"
                      onPrinted={() => { void refreshActiveTask() }}
                    />
                  </div>
                ) : null}
              </div>

              {/* 逐箱核对：合并进度与每箱商品明细 */}
              <div className={`rounded-2xl border p-4 ${
                currentCanShip && totalBoxes > 0 && allBoxesVerified
                  ? 'border-success/40 bg-success/5'
                  : 'border-border bg-card'
              }`}>
                <div className="flex items-center justify-between gap-2 mb-3">
                  <span className="text-sm font-semibold text-foreground">逐箱核对</span>
                  {totalBoxes > 0 && (
                    <SoftStatusLabel
                      label={allBoxesVerified ? `全部 ${totalBoxes} 箱已核对` : `已核对 ${verifiedCount} / ${totalBoxes} 箱`}
                      tone={allBoxesVerified ? 'success' : 'active'}
                      className={allBoxesVerified ? undefined : 'text-info-ink'}
                    />
                  )}
                </div>
                {info.packages.length === 0 ? (
                  <p className="text-sm text-muted-foreground text-center py-4">暂无装箱明细</p>
                ) : (
                  <div className="space-y-3">
                    {info.packages.map(pkg => {
                      const isVoided = pkg.status === 3
                      const isVerified = !isVoided && verifiedSet.has(pkg.barcode)
                      const isCurrent = pkg.barcode === lastScannedBarcode
                      const boxUnitSummary = formatUnitTotalsSummary(aggregateUnitTotals(pkg.items))
                      return (
                        <div
                          key={pkg.id}
                          className={`rounded-xl border p-3 ${
                            isCurrent
                              ? 'border-primary/50 bg-primary/5'
                              : isVerified
                                ? 'border-success/40 bg-success/5'
                                : 'border-border bg-muted/15'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2 min-w-0">
                              {isVoided ? (
                                <><Ban className="h-4 w-4 shrink-0 text-muted-foreground" /><SoftStatusLabel label="已作废" tone="draft" /></>
                              ) : isVerified ? (
                                <><CircleCheck className="h-4 w-4 shrink-0 text-success-ink" /><SoftStatusLabel label="已核对" tone="success" /></>
                              ) : pkg.status === 2 ? (
                                <><Package className="h-4 w-4 shrink-0 text-muted-foreground" /><SoftStatusLabel label="待扫描" tone="draft" /></>
                              ) : (
                                <><Package className="h-4 w-4 shrink-0 text-muted-foreground" /><SoftStatusLabel label="打包中" tone="draft" /></>
                              )}
                              <p className="font-mono text-sm font-semibold text-foreground break-all">{pkg.barcode}</p>
                              {isCurrent && <SoftStatusLabel label="当前" tone="active" />}
                            </div>
                            {boxUnitSummary ? (
                              <p className="text-xs font-medium text-muted-foreground shrink-0 tabular-nums">{boxUnitSummary}</p>
                            ) : null}
                          </div>
                          <div className="mt-2 pt-2 border-t border-border/50 space-y-1.5">
                            {pkg.items.length === 0 ? (
                              <p className="text-xs text-muted-foreground">暂无商品明细</p>
                            ) : pkg.items.map(item => (
                              <div key={`${pkg.id}-${item.id}-${item.labelBarcode ?? ''}`} className="flex items-center justify-between text-xs">
                                <div className="min-w-0">
                                  <PdaProductIdentity code={item.productCode} name={item.productName} view="detail" />
                                  {item.labelBarcode && <p className="font-mono text-xs text-muted-foreground">标签：{item.labelBarcode}</p>}
                                </div>
                                <span className="font-semibold text-foreground shrink-0 ml-2">
                                  {formatQty(item.qty)}<span className="text-muted-foreground ml-0.5">{item.unit}</span>
                                </span>
                              </div>
                            ))}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>

              {/* 出库前强制拍照留证（每单至少 1 张，出库后永久锁定；只读查看模式下锁定不可上传/删除） */}
              {currentCanShip && (
                <PdaShipPhotoCapture
                  taskId={info.warehouseTaskId}
                  photos={shipPhotos}
                  disabled={loading || shipMut.isPending || shipAction.submitBlocked}
                  locked={warehouseStatus(info) >= WT_STATUS.SHIPPED || !canShipWrite}
                  onPhotosChange={setShipPhotos}
                  onUploaded={() => ok('出库留证照片已上传')}
                  onDeleted={() => ok('已删除该张照片')}
                  onError={err}
                />
              )}
            </>
          )}
        </div>
      </div>

      {canShipWrite ? (routeTaskId === 0 || currentCanShip) && (
        <PdaBottomBar>
          {info && currentCanShip ? (
            <Button
              size="pda"
              className="w-full"
              disabled={!allBoxesVerified || !hasShipPhotos || currentWaybillBlocked || loading || shipMut.isPending || shipAction.submitBlocked}
              onClick={() => shipMut.mutate({ taskId: info.warehouseTaskId })}
            >
              {shipMut.isPending
                ? '出库中…'
                : currentWaybillBlocked
                  ? '直连面单未就绪，暂不可出库'
                  : !allBoxesVerified
                    ? `请先逐箱扫码核对（已核对 ${verifiedCount}/${totalBoxes} 箱）`
                    : !hasShipPhotos
                      ? '请先拍照上传出库留证（至少 1 张）'
                      : totalBoxes > 0
                        ? `全部 ${totalBoxes} 箱已核对 · 确认本任务出库`
                        : '确认本任务出库'}
            </Button>
          ) : null}
          {shipMut.isPending && <div className="flex items-center justify-center gap-2 py-1"><PdaLoading size={16} /><span className="text-xs text-muted-foreground">出库中…</span></div>}
          <PdaScanner onScan={handleScan} placeholder="扫描物流码或箱码" busy={loading || shipMut.isPending} disabled={loading || shipMut.isPending || shipAction.submitBlocked} />
        </PdaBottomBar>
      ) : (
        <div className="mx-auto w-full max-w-md px-4 pb-6">
          <p className="rounded-xl border border-border bg-muted/40 px-3 py-2 text-center text-xs text-muted-foreground">
            当前为同仓只读查看模式，具备出库权限的仓员可扫码核对并确认出库。
          </p>
        </div>
      )}

      {pendingShipTask && (() => {
        const detailTask = pendingReturnDetailQuery.data
        const lockedBarcodes = Array.isArray(detailTask?.lockedBarcodes)
          ? detailTask.lockedBarcodes
          : (Array.isArray(pendingShipTask.lockedBarcodes) ? pendingShipTask.lockedBarcodes : null)
        const lockedBarcodesPending = lockedBarcodes === null && pendingReturnDetailQuery.isLoading
        const effectiveLockedBarcodes = lockedBarcodes ?? []
        const requiresScanLock = effectiveLockedBarcodes.length > 0
        const verifiedUpperSet = new Set(returnVerifiedBarcodes.map(b => b.trim().toUpperCase()))
        const verifiedLockedCount = effectiveLockedBarcodes.filter(b => verifiedUpperSet.has(b.trim().toUpperCase())).length
        const allReturnBoxesVerified = !requiresScanLock || verifiedLockedCount >= effectiveLockedBarcodes.length
        const detailReady = !pendingReturnDetailQuery.isLoading && !pendingReturnDetailQuery.isError && Boolean(detailTask)
        const detailShipEligible = !detailTask || isReturnTaskShipEligible(detailTask)
        const hasReturnPhotos = returnShipPhotos.length > 0
        const canConfirmReturnShip =
          detailReady
          && detailShipEligible
          && !lockedBarcodesPending
          && !verifyingReturnBarcode
          && allReturnBoxesVerified
          && hasReturnPhotos
          && !shipMut.isPending
          && !shipAction.submitBlocked
        const verifyReturnBarcode = async (rawCode: string) => {
          const clean = rawCode.trim().toUpperCase()
          if (!clean || verifyingReturnBarcode) return
          const hit = effectiveLockedBarcodes.find(b => b.toUpperCase() === clean)
          if (!hit) {
            err(`条码 ${rawCode.trim()} 不属于本退货任务，请核对实物后重扫`)
            return
          }
          if (verifiedUpperSet.has(hit.toUpperCase())) {
            setReturnScanInput('')
            warn(`实物条码 ${hit} 已核对过，请继续扫描其他待核对箱码`)
            return
          }
          setVerifyingReturnBarcode(true)
          try {
            const res = await verifyReturnBarcodeApi(pendingShipTask.id, hit)
            const nextVerified = Array.isArray(res?.verifiedBarcodes)
              ? res.verifiedBarcodes
              : [...new Set([...returnVerifiedBarcodes, hit])]
            setReturnVerifiedBarcodes(nextVerified)
            setReturnScanInput('')
            void qc.invalidateQueries({ queryKey: ['pda-return-out-detail', pendingShipTask.id] })
            void qc.invalidateQueries({ queryKey: ['return-out-pending'] })
            void qc.invalidateQueries({ queryKey: ['pda-purchase-return-queue'] })
            const doneAll = res?.allVerified ?? nextVerified.length >= effectiveLockedBarcodes.length
            if (doneAll) {
              ok(hasReturnPhotos
                ? `全部 ${effectiveLockedBarcodes.length} 箱实物已核对，可确认出库`
                : `实物码 ${hit} 已核对（全部 ${effectiveLockedBarcodes.length} 箱齐），请拍照留证`)
            } else {
              ok(`已核对实物条码 ${hit}（${nextVerified.length}/${effectiveLockedBarcodes.length}），请继续扫下一箱`)
            }
          } catch (e: unknown) {
            err(formatPdaActionError(e, '实物条码核对失败，请重试'))
          } finally {
            setVerifyingReturnBarcode(false)
          }
        }
        return (
          <PdaDialog
            title="确认退货任务出库"
            description="出库后不可撤回，请逐箱核对实物条码并拍照留证后再确认。"
            onDismiss={() => setPendingShipTask(null)}
            footer={
              <div className="flex gap-2">
                <Button variant="outline" size="pda" className="flex-1" onClick={() => setPendingShipTask(null)}>取消</Button>
                <Button
                  size="pda"
                  className="flex-1"
                  disabled={!canConfirmReturnShip}
                  onClick={() => {
                    const targetId = pendingShipTask.id
                    setPendingShipTask(null)
                    shipMut.mutate({ taskId: targetId, fromList: true })
                  }}
                >
                  {pendingReturnDetailQuery.isLoading
                    ? '加载明细中…'
                    : !detailShipEligible
                      ? '当前状态不可出库'
                      : requiresScanLock && !allReturnBoxesVerified
                        ? `请逐箱核对实物（${verifiedLockedCount}/${effectiveLockedBarcodes.length}）`
                        : !hasReturnPhotos
                          ? '请先拍照留证'
                          : '确认出库'}
                </Button>
              </div>
            }
          >
            <div className="space-y-2.5">
              {(() => {
                const detailUnits = pendingReturnDetailQuery.data?.items?.length
                  ? aggregateUnitTotals(pendingReturnDetailQuery.data.items.map(it => ({
                      qty: it.pickedQty > 0 ? it.pickedQty : it.requiredQty,
                      unit: it.unit,
                    })))
                  : pendingShipTask.unitTotals
                const modalQtyText = formatUnitTotalsSummary(detailUnits, pendingShipTask.totalRequired)
                return (
                  <p className="text-sm text-foreground">
                    任务 <span className="font-mono font-semibold">{pendingShipTask.taskNo}</span>（{pendingShipTask.partyName || pendingShipTask.warehouseName || '—'}{modalQtyText ? <>，<span className="tabular-nums font-semibold">{modalQtyText}</span></> : null}）
                  </p>
                )
              })()}
              {pendingReturnDetailQuery.isLoading ? (
                <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
                  <PdaLoading size={14} />
                  <span>正在加载退货明细…</span>
                </div>
              ) : pendingReturnDetailQuery.isError ? (
                <div className="rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive-ink space-y-1.5">
                  <p>退货明细加载失败，核对明细前禁止确认出库。</p>
                  <Button type="button" size="sm" variant="outline" onClick={() => { void pendingReturnDetailQuery.refetch() }}>
                    重新加载明细
                  </Button>
                </div>
              ) : pendingReturnDetailQuery.data?.items?.length ? (
                <div className="max-h-48 space-y-1.5 overflow-y-auto rounded-xl border border-border bg-muted/30 p-2.5">
                  {pendingReturnDetailQuery.data.items.map(it => (
                    <div key={it.id} className="flex items-center justify-between gap-2 text-xs border-b border-border/40 pb-1.5 last:border-0 last:pb-0">
                      <div className="min-w-0">
                        <PdaProductIdentity code={it.productCode} name={it.productName} view="detail" />
                      </div>
                      <span className="shrink-0 font-semibold tabular-nums text-foreground">
                        {formatQty(it.pickedQty > 0 ? it.pickedQty : it.requiredQty)}{it.unit}
                      </span>
                    </div>
                  ))}
                </div>
              ) : null}

              {detailReady && !detailShipEligible && (
                <div role="status" className="rounded-xl border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning-ink">
                  任务状态已变更（{detailTask?.statusName || `状态 ${detailTask?.status}`}），当前不可执行出库。
                </div>
              )}

              {requiresScanLock && (
                <div className={`rounded-xl border p-2.5 space-y-2 text-xs ${allReturnBoxesVerified ? 'border-success/40 bg-success/10' : 'border-primary/30 bg-primary/5'}`}>
                  <div className="flex items-center justify-between gap-2">
                    <span className={`font-semibold ${allReturnBoxesVerified ? 'text-success-ink' : 'text-foreground'}`}>
                      {allReturnBoxesVerified
                        ? `✓ 全部 ${effectiveLockedBarcodes.length} 箱实物已逐箱核对`
                        : `逐箱核对实物条码（已核 ${verifiedLockedCount} / 应核 ${effectiveLockedBarcodes.length}）`}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {effectiveLockedBarcodes.map(bc => {
                      const done = verifiedUpperSet.has(bc.trim().toUpperCase())
                      return (
                        <span
                          key={bc}
                          className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-xs ${
                            done
                              ? 'border-success/40 bg-success/15 text-success-ink font-semibold'
                              : 'border-border bg-background text-muted-foreground'
                          }`}
                        >
                          {done ? '✓' : '待核'} {bc}
                        </span>
                      )
                    })}
                  </div>
                  {!allReturnBoxesVerified && (
                    <div className="flex gap-1.5">
                      <Input
                        value={returnScanInput}
                        inputMode="text"
                        enterKeyHint="done"
                        autoComplete="off"
                        autoCorrect="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        onChange={e => setReturnScanInput(e.target.value)}
                        onKeyDown={e => {
                          if (e.key === 'Enter' && !isComposingKey(e) && !e.repeat) {
                            e.preventDefault()
                            void verifyReturnBarcode(returnScanInput)
                          }
                        }}
                        data-scanner-manual="true"
                        placeholder="输入或扫入待核 I… 条码"
                        className="h-11 font-mono text-xs"
                        disabled={verifyingReturnBarcode}
                      />
                      <Button
                        type="button"
                        size="sm"
                        className="h-11 shrink-0 px-3"
                        disabled={verifyingReturnBarcode}
                        onClick={() => { void verifyReturnBarcode(returnScanInput) }}
                      >
                        {verifyingReturnBarcode ? '核对中…' : '核对'}
                      </Button>
                    </div>
                  )}
                </div>
              )}
              {detailReady && (
                <PdaShipPhotoCapture
                  compact
                  taskId={pendingShipTask.id}
                  photos={returnShipPhotos}
                  disabled={shipMut.isPending || shipAction.submitBlocked}
                  onPhotosChange={setReturnShipPhotos}
                  onUploaded={() => ok('出库留证照片已上传')}
                  onDeleted={() => ok('已删除该张照片')}
                  onError={err}
                />
              )}
            </div>
          </PdaDialog>
        )
      })()}

    </div>
  )
}
