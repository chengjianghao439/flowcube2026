import PdaProductIdentity from '@/components/pda/PdaProductIdentity'
import PdaOverviewText from '@/components/pda/PdaOverviewText'
/**
 * PDA 分拣作业 — Put Wall
 * 路由：/pda/sort
 *
 * 无感操作：
 *  1. 扫商品码 → 自动显示目标分拣格
 *  2. 扫分拣格码 → 自动确认，无需点击按钮
 */
import { useState, useRef, useEffect } from 'react'
import { ClipboardList } from 'lucide-react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { autoAssignSortingBinsApi, getSortingBinsApi, scanProductForSortApi } from '@/api/sorting-bins'
import type { SortingBin } from '@/api/sorting-bins'
import { BIN_CODE_NOTICE, canAssignSortingBin, needsBinCodeReview } from '@/lib/sortingBinCode'
import { getPendingSortingBinTasksApi, getTaskByIdApi, sortDoneApi } from '@/api/warehouse-tasks'
import PdaHeader, { PdaRefreshButton } from '@/components/pda/PdaHeader'
import PdaCard from '@/components/pda/PdaCard'
import PdaFlowSteps from '@/components/pda/PdaFlowSteps'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaScanner, { type PdaScanOutcome, type PdaScanResolution } from '@/components/pda/PdaScanner'
import PdaFlash from '@/components/pda/PdaFlash'
import { PdaEmptyCard, PdaLoading, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { useCriticalPdaAction } from '@/hooks/useCriticalPdaAction'
import PdaCriticalActionNotice from '@/components/pda/PdaCriticalActionNotice'
import { WT_STATUS } from '@/constants/warehouseTaskStatus'
import { stateConfirmedMessage, taskReachedStatus } from '@/lib/pdaCriticalState'
import { formatPdaActionError, formatPdaErrorMessage } from '@/utils/displayFormatters'
import PdaNextStep from '@/components/pda/PdaNextStep'
import PdaSegmentedControl from '@/components/pda/PdaSegmentedControl'
import SortCheckPanel from './SortCheckPanel'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { PERMISSIONS } from '@/lib/permission-codes'
import { createRequestKey } from '@/lib/requestKey'
import { usePdaRole } from '@/hooks/usePdaRole'
import { useAuthStore } from '@/store/authStore'

type Step = 'scan-product' | 'confirm-bin'

interface BinHint {
  binCode: string
  productCode: string
  productName: string
  qty: number
  unit: string
  taskNo: string
  priority?: number
  customerName: string
  taskId: number
  itemId: number
  /** 扫的是取货码（整件 I 码）时为 true —— 提交形态与服务端归属都不同 */
  isPickCode?: boolean
  containerId?: number
  /** 最初扫到的那个码（商品码或取货码）——冻结记录要能还原「原目标是哪个码」 */
  scannedCode?: string
}

export default function PdaSortPage() {
  const nav = useNavigate()
  const [params, setParams] = useSearchParams()
  const authUser = useAuthStore(s => s.user)
  const { canAll } = usePdaRole()
  const canSort = canAll([PERMISSIONS.SORTING_BIN_VIEW, PERMISSIONS.WAREHOUSE_TASK_SORT])
  const canCheck = canAll([PERMISSIONS.WAREHOUSE_TASK_VIEW, PERMISSIONS.WAREHOUSE_TASK_CHECK])
  const canViewCheck = canAll([PERMISSIONS.WAREHOUSE_TASK_VIEW])
  const canViewSort = canAll([PERMISSIONS.SORTING_BIN_VIEW])
  const canSortWrite = !authUser || canSort
  const requestedMode = params.get('mode')
  const defaultMode = canCheck && !canSort ? 'check' : 'sort'
  const workMode = !canViewSort && canViewCheck ? 'check'
    : !canViewCheck ? 'sort'
    : requestedMode === 'check' || requestedMode === 'sort' ? requestedMode : defaultMode
  const requestedTaskId = Number(params.get('taskId'))
  const validTaskParam = Number.isSafeInteger(requestedTaskId) && requestedTaskId > 0 ? requestedTaskId : null
  const checkTaskId = workMode === 'check' ? validTaskParam : null
  const [step, setStep]     = useState<Step>('scan-product')
  const [hint, setHint]     = useState<BinHint | null>(null)
  const [scanning, setScanning] = useState(false)
  const [nextTask, setNextTask] = useState<{ id: number; taskNo: string; status: number } | null>(null)
  const [pendingScanKey, setPendingScanKey] = useState<string | null>(null)
  const [scanResolution, setScanResolution] = useState<PdaScanResolution | null>(null)
  const scanGeneration = useRef(0)
  const submittedSort = useRef<{
    requestKey: string
    metadata: Record<string, unknown>
    generation: number
    unverifiedOwner?: boolean
  } | null>(null)
  const { flash, ok, err, warn, clear }  = usePdaFeedback()
  const sortAction = useCriticalPdaAction<{ allSorted: boolean; status?: number; statusName?: string; progress?: string; warning?: string | null }>({
    action: 'warehouse.sort',
    requestAction: 'warehouse.sort',
    label: '分拣复核确认',
    retryExecutor: (record, key, config) => {
      const body = record.metadata?.requestBody as {
        taskId?: number
        items?: Array<{ containerId: number; binCode: string } | { itemId: number; sortedQty: number }>
      } | undefined
      if (!body?.taskId || !Array.isArray(body.items) || body.items.length === 0) {
        throw Error('原分拣数据不完整，请刷新任务核对')
      }
      return sortDoneApi(body.taskId, body.items, key, config)
        .then((res) => res as { allSorted: boolean; status?: number; statusName?: string; progress?: string; warning?: string | null })
    },
    onConfirmed: async (data, ctx) => {
      // 只有「查回执」的恢复路径在这里提示；正常提交的提示由 handleBinScan 按任务真实状态给出，
      // 否则会双发。恢复也必须**按回执区分部分进度与整任务完成**——查到回执 ≠ 任务分拣完成。
      if (!ctx.recovered) return
      setScanResolution({ requestKey: ctx.requestKey, outcome: 'accepted' })
      // run 的即时兜底仍使用提交前闭包（pendingRecord 可能为空），原提交定位另绑原键。
      // 不推进扫码代次，否则同一次 run 返回后的正常收尾也会被误当迟到结果。
      const submission = submittedSort.current?.requestKey === ctx.requestKey ? submittedSort.current : null
      const generation = submission?.generation ?? scanGeneration.current
      if (scanGeneration.current === generation) {
        setNextTask(null)
        // 先执行既有恢复收尾；随后只读核对不能迟到清掉员工新扫出的提示。
        setStep('scan-product')
        setHint(null)
      }
      void refetch()
      if (data?.allSorted) {
        ok(data.status === WT_STATUS.PACKING ? '分拣复核已成功，任务已进入待打包' : '分拣已成功，任务已进入待复核')
        // 只读交接使用本次原回执的冻结定位；当前 hint 可能属于另一任务。
        const record = sortAction.pendingRecord?.requestKey === ctx.requestKey ? sortAction.pendingRecord : submission
        const meta = record?.metadata
        const taskId = Number(meta?.taskId)
        const itemId = Number(meta?.itemId)
        const binCode = typeof meta?.binCode === 'string' ? meta.binCode.trim() : ''
        if (record && record.requestKey === ctx.requestKey && !record.unverifiedOwner && Number.isSafeInteger(taskId) && taskId > 0 && Number.isSafeInteger(itemId) && itemId > 0 && binCode) {
          try {
            const latest = await getTaskByIdApi(taskId, { skipGlobalError: true })
            if (scanGeneration.current === generation && latest.id === taskId && (latest.status === WT_STATUS.PACKING || latest.status === WT_STATUS.CHECKING)) {
              setNextTask({ id: latest.id, taskNo: latest.taskNo, status: latest.status })
            }
          } catch { /* 恢复提示保持；服务端读取失败时不给交接入口。 */ }
        }
      } else {
        warn(`本次分拣已确认（${data?.progress ?? '部分进度'}），任务尚未全部分拣完成，请继续扫其余商品`)
      }
    },
  })

  const { data: bins, isLoading, isFetching, isError, refetch } = useQuery({
    queryKey: ['sorting-bins-occupied'],
    queryFn: () => getSortingBinsApi().then(r => r ?? []),
    staleTime: 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: 'always',
    refetchOnReconnect: true,
    refetchInterval: sortAction.networkStatus === 'online' ? 15_000 : false,
  })

  const awaitingBinQuery = useQuery({
    queryKey: ['pda-sort-awaiting-bin'],
    queryFn: () => (
      typeof getPendingSortingBinTasksApi === 'function'
        ? getPendingSortingBinTasksApi({ page: 1, pageSize: 100 })
        : Promise.resolve(null)
    ),
    staleTime: 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    refetchInterval: sortAction.networkStatus === 'online' ? 15_000 : false,
    retry: false,
  })
  const awaitingBinTasks = Array.isArray(awaitingBinQuery.data?.list) ? awaitingBinQuery.data.list : []
  const queueTotal = Number(awaitingBinQuery.data?.pagination?.total)
  const awaitingBinTotal = Number.isSafeInteger(queueTotal) && queueTotal >= awaitingBinTasks.length
    ? queueTotal : awaitingBinTasks.length

  async function handleProductScan(raw: string): Promise<PdaScanOutcome> {
    // 待确认期间冻结：不能再扫新的商品/取货码，否则会把「原目标」换掉、与冻结记录不一致
    if (sortAction.submitBlocked) { err(sortAction.blockedReason || '上次分拣结果待确认，请先确认后再扫商品'); return 'rejected' }
    if (sortAction.networkStatus !== 'online') { err('网络已断开，分拣作业已阻断，请恢复网络后再继续'); return 'rejected' }
    const code = raw.trim()
    if (!code) return 'ignored'
    setPendingScanKey(null)
    setScanResolution(null)
    scanGeneration.current += 1
    setNextTask(null)
    setScanning(true)
    try {
      const res = await scanProductForSortApi(code)
      const result = res
      if (!result) {
        err('未找到可分拣的商品或取货码，请核对条码后重试')
        return 'rejected'
      }
      if (!result.sortingBinCode) { err(`任务 ${result.taskNo} 当前暂无空闲分拣格，打包释放空格后系统将自动分配，请稍后刷新重试`); return 'rejected' }
      const binCode = result.sortingBinCode
      if (needsBinCodeReview(binCode)) {
        err(`任务 ${result.taskNo} 的${BIN_CODE_NOTICE}`)
        return 'rejected'
      }
      const isPickCode = Boolean(result.isPickCode)
      const resolvedQty = isPickCode ? Number(result.qty ?? 0) : Number(result.sortableQty ?? result.pickedQty ?? 0)
      if (!isPickCode && !(resolvedQty > 0)) {
        err('该商品的已拣货品均带有取货码，请改扫取货标签（I 码）进行分拣')
        return 'rejected'
      }
      clear()
      setHint({
        binCode, productCode: result.productCode, productName: result.productName,
        // 取货码的量是「这张取货码的有效取货量」；商品码路径只能报**未被取货标签覆盖**的
        // 剩余已拣量（sortableQty），否则会与标签份额重复计算
        qty: resolvedQty,
        unit: result.unit, taskNo: result.taskNo, priority: result.priority,
        customerName: result.customerName, taskId: result.taskId, itemId: result.itemId,
        isPickCode,
        containerId: isPickCode && result.containerId ? Number(result.containerId) : undefined,
        scannedCode: code,
      })
      setStep('confirm-bin')
      if (!bins?.some(bin => bin.currentTaskId === result.taskId && bin.code.toUpperCase() === binCode.toUpperCase())) void refetch({ cancelRefetch: false })
      return 'accepted'
    } catch (error) { err(formatPdaActionError(error, '查询失败，请重试')); return 'rejected' }
    finally { setScanning(false) }
  }

  async function handleBinScan(raw: string): Promise<PdaScanOutcome> {
    if (sortAction.submitBlocked) { err(sortAction.blockedReason || '当前不可提交'); return 'rejected' }
    const code = raw.trim()
    if (!code || !hint) return 'ignored'
    if (code.toUpperCase() !== hint.binCode.toUpperCase()) {
      err(`放错格：请放 ${hint.binCode}`)
      return 'rejected'
    }
    const generation = scanGeneration.current
    setScanning(true)
    try {
      // 取货码走 `{ containerId, binCode }`，由服务端在同一事务内解析归属与份额；
      // 商品码保持原 `{ itemId, sortedQty }`。两条路都走同一个 sort-done，不新增平行接口。
      const items = hint.isPickCode && hint.containerId
        ? [{ containerId: hint.containerId, binCode: hint.binCode }]
        : [{ itemId: hint.itemId, sortedQty: hint.qty, binCode: hint.binCode }]
      // 同一快照用于原持久记录与 mounted 提交定位；恢复不能读取当前 hint 猜原任务。
      const metadata = {
        taskId: hint.taskId,
        itemId: hint.itemId,
        containerId: hint.containerId ?? null,
        barcode: hint.scannedCode ?? null,
        binCode: hint.binCode,
        qty: hint.qty,
        requestBody: { taskId: hint.taskId, items },
      }
      const submitted = await sortAction.run((requestKey, config) => {
        submittedSort.current = { requestKey, metadata, generation }
        return (config ? sortDoneApi(metadata.taskId, items, requestKey, config) : sortDoneApi(metadata.taskId, items, requestKey))
          .then((res) => res as { allSorted: boolean; progress?: string; warning?: string | null })
      }, metadata)
      if (submitted.kind === 'pending') {
        setPendingScanKey(submitted.requestKey)
        warn('网络中断，分拣结果待确认。请先确认结果，再决定是否重扫。')
        return { kind: 'pending', requestKey: submitted.requestKey }
      }
      const result = submitted.data
      // 原写入已确认；后续只读失败不能变成原码可重发的写失败。
      try {
        const latest = await getTaskByIdApi(metadata.taskId, { skipGlobalError: true })
        if (scanGeneration.current !== generation) return 'ignored'
        if (latest.id === metadata.taskId && (latest.status === WT_STATUS.PACKING || latest.status === WT_STATUS.CHECKING)) {
          setNextTask({ id: latest.id, taskNo: latest.taskNo, status: latest.status })
        }
        if (taskReachedStatus(latest, WT_STATUS.CHECKING)) {
          ok(stateConfirmedMessage(`任务 ${latest.taskNo} 分拣复核`, latest.statusName))
        } else if (result?.allSorted) {
          warn(`分拣请求已返回完成，但系统里的任务状态仍为「${latest.statusName ?? latest.status}」。请稍后刷新确认，暂勿重复扫码。`)
        } else if (result?.warning) {
          warn(`已放入 ${hint.binCode}（${result?.progress ?? '?'}）· ${result.warning}`)
        } else {
          ok(`已放入 ${hint.binCode}（${result?.progress ?? '?'}）`)
        }
      } catch (error) {
        if (scanGeneration.current !== generation) return 'ignored'
        warn(`本次分拣已确认，${formatPdaActionError(error, '暂时无法读取任务状态')}，请刷新核对后继续。`)
      }
      if (scanGeneration.current === generation) {
        setStep('scan-product')
        setHint(null)
      }
      return 'accepted'
    } catch (error: unknown) {
      err(formatPdaErrorMessage((error as { message?: string })?.message, '分拣失败，请刷新任务后重试'))
      return 'rejected'
    }
    finally { if (scanGeneration.current === generation) setScanning(false) }
  }

  const occupiedBins = (bins ?? []).filter(b => b.status === 2)
  const freeBins = (bins ?? []).filter(canAssignSortingBin)
  const reviewCount = (bins ?? []).filter(bin => needsBinCodeReview(bin.code)).length
  const lastAttempt = useRef<{ queue: string; updatedAt: number; key: string; pending: boolean } | null>(null)
  const [failedQueue, setFailedQueue] = useState('')
  const queue = awaitingBinTasks.length && freeBins.length
    ? `${awaitingBinTasks.map(t => t.id).join(',')}|${freeBins.map(b => b.id).join(',')}`
    : ''
  const { refetch: refreshQueue, dataUpdatedAt: queueUpdatedAt, isFetching: loadingQueue, isError: queueError } = awaitingBinQuery
  useEffect(() => {
    if (!canSort || workMode !== 'sort' || sortAction.networkStatus !== 'online') return
    if (isFetching || loadingQueue || isError || queueError || lastAttempt.current?.pending) return
    if (!queue) {
      lastAttempt.current = null
      return
    }
    // 同一轮查询只尝试一次。失败等下一次手动刷新或轮询，结果未知时保留原请求键。
    const previous = lastAttempt.current
    if (previous?.queue === queue && previous.updatedAt === queueUpdatedAt) return
    const key = (previous?.queue === queue && previous.key) || createRequestKey('warehouse.autoAssignSortingBins')
    const attempt = { queue, updatedAt: queueUpdatedAt, key, pending: true }
    lastAttempt.current = attempt
    void autoAssignSortingBinsApi(key).then(async result => {
      attempt.key = ''
      setFailedQueue('')
      if (result.assignedCount > 0) {
        const [, refreshed] = await Promise.all([refetch(), refreshQueue()])
        // 补分后的自刷新若暂时读到旧队列，不应立即开启下一轮写入。
        attempt.updatedAt = refreshed.dataUpdatedAt
      }
    }).catch(() => {
      setFailedQueue(queue)
    }).finally(() => { attempt.pending = false })
  }, [canSort, workMode, sortAction.networkStatus, isFetching, loadingQueue, isError, queueError, queue, queueUpdatedAt, refetch, refreshQueue])
  const doneBinsCount = occupiedBins.filter(b => b.pickStage === 'done').length
  const partialBinsCount = occupiedBins.filter(b => !b.pickStage || b.pickStage === 'partial').length
  const notStartedBinsCount = occupiedBins.filter(b => b.pickStage === 'not_started').length
  const checkingBinsCount = occupiedBins.filter(b => b.taskStatus === WT_STATUS.CHECKING).length
  const assignedBinMissing = hint && !bins?.some(bin => bin.currentTaskId === hint.taskId && bin.code.toUpperCase() === hint.binCode.toUpperCase())

  const switchWorkMode = (nextMode: 'sort' | 'check', taskId?: number | null) => {
    if (nextMode === 'check' && sortAction.submitBlocked) {
      err(sortAction.blockedReason || '上次分拣结果待确认，请先确认后再切换')
      return
    }
    const next = new URLSearchParams(params)
    next.set('mode', nextMode)
    if (taskId != null && taskId > 0) next.set('taskId', String(taskId))
    else next.delete('taskId')
    clear()
    setParams(next, { replace: true })
  }

  return (
    <div className="flex min-h-screen flex-col bg-background">
      <PdaHeader
        title="分拣复核"
        onBack={() => {
          if (workMode === 'check' && checkTaskId !== null) {
            switchWorkMode('check', null)
            return
          }
          nav('/pda')
        }}
        right={<PdaRefreshButton loading={isFetching || awaitingBinQuery.isFetching} onRefresh={() => Promise.all([refetch(), awaitingBinQuery.refetch()])} />}
      />
      {(canViewSort && canViewCheck) && (
        <div className="max-w-md mx-auto w-full px-4 pt-3 pb-1">
          <PdaSegmentedControl
            value={workMode}
            onChange={(m) => switchWorkMode(m)}
            disabled={sortAction.submitBlocked}
            ariaLabel="分拣复核工作模式"
            options={[
              { value: 'sort', label: canSort ? '分拣入格' : '分拣进度' },
              { value: 'check', label: !canCheck ? '复核进度' : checkingBinsCount > 0 ? `复核确认 (${checkingBinsCount}格)` : '复核确认' },
            ]}
          />
        </div>
      )}

      {workMode === 'check' ? (
        <SortCheckPanel
          selectedTaskId={checkTaskId}
          onSelectTask={(tid) => switchWorkMode('check', tid)}
          onAfterCheckMutation={() => { void refetch() }}
        />
      ) : (
      <>
      {canSortWrite && (
        <PdaFlowSteps
          steps={[
            { id: 'scan-product', label: '扫货品码' },
            { id: 'confirm-bin', label: '扫描分拣格条码' },
          ]}
          currentId={step}
        />
      )}
      <div className="max-w-md mx-auto flex-1 px-4 pb-8 space-y-4 py-4 w-full">
        <PdaCriticalActionNotice
          blockedReason={sortAction.blockedReason}
          pendingRecord={sortAction.pendingRecord}
          confirming={sortAction.confirming}
          phase={sortAction.phase}
          phaseMessage={sortAction.phaseMessage}
          lastErrorMessage={sortAction.lastErrorMessage}
          onConfirm={() => {
            void sortAction.confirmPending().then((status) => {
              if (!status) return
              if (status.status === 'pending') warn(formatPdaErrorMessage(status.message, '系统还未确认结果，请稍后再查'))
              if (status.status === 'state_unconfirmed') warn(formatPdaErrorMessage(status.message, '任务状态还未确认，请稍后再查'))
              if (status.status === 'not_found') warn(formatPdaErrorMessage(status.message, '未找到上次分拣确认记录；请先刷新任务状态后再决定是否重扫'))
              if (status.status === 'failed') err(formatPdaErrorMessage(status.message, '分拣失败，请刷新任务后重试'))
            })
          }}
          onRetry={sortAction.canRetry ? () => { void sortAction.retryPending() } : undefined}
          onClear={() => sortAction.clearPending()}
          onDismissError={() => sortAction.clearError()}
        />

        {nextTask && <PdaCard>
          <p className="font-mono text-sm font-semibold text-foreground mb-3">
            {nextTask.status === WT_STATUS.PACKING
              ? `任务 ${nextTask.taskNo} 已分拣复核完成，进入待打包`
              : `任务 ${nextTask.taskNo} 已进入待复核`}
          </p>
          {nextTask.status === WT_STATUS.PACKING ? (
            <PdaNextStep
              enabled={!scanning && !sortAction.submitBlocked && sortAction.networkStatus === 'online'}
              required={[PERMISSIONS.WAREHOUSE_TASK_VIEW, PERMISSIONS.WAREHOUSE_TASK_PACK]}
              to={`/pda/pack/${nextTask.id}`} label="去打包"
              hint="也可留在本页继续扫描其他商品。"
            />
          ) : (
            <PdaNextStep
              enabled={!scanning && !sortAction.submitBlocked && sortAction.networkStatus === 'online'}
              required={[PERMISSIONS.WAREHOUSE_TASK_VIEW, PERMISSIONS.WAREHOUSE_TASK_CHECK]}
              to={`/pda/sort?mode=check&taskId=${nextTask.id}`} label="去复核"
              hint="也可留在本页继续扫描其他商品。"
            />
          )}
        </PdaCard>}

        {/* 待确认期间的**原提交定位**：取自冻结记录而非当前 hint——页面重挂后 hint 已为 null，
            只有这份记录还能说明「上次提交的是哪一件」，并据此核对恢复结果。 */}
        {sortAction.pendingRecord && (
          <PdaCard>
            <div className="space-y-2">
              <p className="text-xs text-muted-foreground">上次分拣提交（结果待确认）</p>
              <div className="grid grid-cols-2 gap-3 text-sm">
                <div><p className="text-xs text-muted-foreground">任务</p><p className="font-mono text-xs">{String(sortAction.pendingRecord.metadata?.taskId ?? '—')}</p></div>
                <div><p className="text-xs text-muted-foreground">分拣格</p><p className="font-mono text-xs">{String(sortAction.pendingRecord.metadata?.binCode ?? '—')}</p></div>
                <div className="min-w-0"><p className="text-xs text-muted-foreground">条码</p><p className="font-mono text-xs min-w-0 whitespace-normal [overflow-wrap:anywhere]">{String(sortAction.pendingRecord.metadata?.barcode ?? '—')}</p></div>
                <div><p className="text-xs text-muted-foreground">数量</p><p className="font-bold text-primary">{String(sortAction.pendingRecord.metadata?.qty ?? '—')}</p></div>
              </div>
            </div>
          </PdaCard>
        )}

        {/* 分拣提示卡 */}
        {hint && step==='confirm-bin' && (
          <PdaCard>
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs text-muted-foreground">请将以下商品放入指定分拣格</p>
                {hint.priority === 1 && <SoftStatusLabel label="加急" tone="danger" />}
              </div>
              <div className="rounded-xl bg-primary/5 border border-primary/20 p-4 text-center">
                <p className="font-mono text-4xl font-black text-primary [overflow-wrap:anywhere]">{hint.binCode}</p>
                <p className="text-xs text-muted-foreground mt-1">分拣格编号</p>
              </div>
              <div className="grid grid-cols-2 gap-3 text-sm">
                <div className="min-w-0"><p className="text-xs text-muted-foreground">商品</p><PdaProductIdentity code={hint.productCode} name={hint.productName} view="detail" /></div>
                <div><p className="text-xs text-muted-foreground">数量</p><p className="font-bold text-primary">{hint.qty} {hint.unit}</p></div>
                <div><p className="text-xs text-muted-foreground">任务号</p><p className="font-mono text-xs min-w-0 whitespace-normal [overflow-wrap:anywhere]">{hint.taskNo}</p></div>
                <div><p className="text-xs text-muted-foreground">客户</p><p className="text-xs min-w-0 whitespace-normal [overflow-wrap:anywhere]">{hint.customerName}</p></div>
              </div>
              <button type="button" className="min-h-11 rounded-md text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                disabled={sortAction.submitBlocked}
                onClick={() => {
                  // 待确认期间冻结原目标：这时清掉提示会让工人误以为可以换一件重扫
                  if (sortAction.submitBlocked) { err(sortAction.blockedReason || '上次分拣结果待确认，请先确认后再继续'); return }
                  setStep('scan-product'); setHint(null)
                }}
              >← 取消，重新扫商品</button>
            </div>
          </PdaCard>
        )}

        {awaitingBinTasks.length > 0 && (
          <PdaCard padding="sm" className="border-warning/40 bg-warning/10 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-semibold text-warning-ink">
                {freeBins.length ? '等待分配分拣格' : '等待空闲分拣格'}（{awaitingBinTotal} 单）
              </p>
              <SoftStatusLabel label="排队中" tone="warning" />
            </div>
            <p className="text-xs text-foreground/80">
              {!freeBins.length ? '当前没有可分配的格位，有可用格位后系统将自动分配。'
                : !canSort ? '可查看排队进度，等待仓库作业员补分。'
                  : failedQueue === queue ? '补分失败，点刷新重试，也可等待系统自动重试。'
                    : '系统将按顺序分配空格，请稍候。'}
            </p>
            {awaitingBinTotal > awaitingBinTasks.length && (
              <p className="text-xs text-muted-foreground">仅显示前 {awaitingBinTasks.length} 单</p>
            )}
            <div className="space-y-1.5">
              {awaitingBinTasks.map(t => (
                <div key={t.id} className="flex items-center justify-between gap-2 rounded-lg border border-warning/30 bg-background/80 px-2.5 py-1.5 text-xs">
                  <span className="font-mono font-semibold text-foreground break-all">{t.taskNo}</span>
                  <span className="text-muted-foreground [overflow-wrap:anywhere] text-right">{t.customerName || t.warehouseName}</span>
                </div>
              ))}
            </div>
          </PdaCard>
        )}

        {/* 分拣格状态总览 */}
        {isLoading && <PdaLoading className="h-24" />}
        {isError && <PdaQueryError onRetry={() => { void refetch() }} />}
        {!isLoading && !isError && assignedBinMissing && (
          <p className="text-xs text-muted-foreground">分拣格总览尚未显示当前分配，请按上方格号扫码确认。</p>
        )}
        {!isLoading && !isError && !assignedBinMissing && (
          (bins ?? []).length === 0 ? (
            <PdaEmptyCard icon={<ClipboardList className="h-12 w-12 text-muted-foreground" />} title="暂无分拣格" description="请在仓库管理后台创建分拣格" />
          ) : (
            <>
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">分拣格状态 · 点占用格看明细</p>
                  <span className="text-xs tabular-nums text-muted-foreground">可分配 {freeBins.length}</span>
                </div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs tabular-nums">
                  {doneBinsCount > 0 && (
                    <span className="inline-flex items-center gap-1 text-success-ink">
                      <span className="h-2 w-2 rounded-full bg-success" aria-hidden="true" />
                      已拣齐 {doneBinsCount}
                    </span>
                  )}
                  {partialBinsCount > 0 && (
                    <span className="inline-flex items-center gap-1 text-warning-ink">
                      <span className="h-2 w-2 rounded-full bg-warning" aria-hidden="true" />
                      拣货中 {partialBinsCount}
                    </span>
                  )}
                  {notStartedBinsCount > 0 && (
                    <span className="inline-flex items-center gap-1 text-destructive-ink">
                      <span className="h-2 w-2 rounded-full bg-destructive" aria-hidden="true" />
                      未开始 {notStartedBinsCount}
                    </span>
                  )}
                </div>
              </div>
              {reviewCount > 0 && (
                <p role="status" className="text-xs text-warning-ink">{reviewCount} 个{BIN_CODE_NOTICE}这些格位不参与新分配。</p>
              )}
              <div className="grid grid-cols-3 gap-2">
                {(bins ?? []).map((bin: SortingBin) => {
                  if (bin.status !== 2) {
                    return (
                      <div key={bin.id} className="min-w-0 rounded-xl border border-border bg-card p-3 text-center">
                        <p className="font-mono text-lg font-black text-muted-foreground [overflow-wrap:anywhere]">{bin.code}</p>
                        <PdaOverviewText className="mt-0.5">{canAssignSortingBin(bin) ? '空闲' : '待核对'}</PdaOverviewText>
                      </div>
                    )
                  }
                  const stage = bin.pickStage ?? 'partial'
                  const tileTone = stage === 'done'
                    ? 'border-success/35 bg-success/10 hover:border-success/60 hover:bg-success/15'
                    : stage === 'not_started'
                      ? 'border-destructive/30 bg-destructive/10 hover:border-destructive/55 hover:bg-destructive/15'
                      : 'border-warning/35 bg-warning/10 hover:border-warning/60 hover:bg-warning/15'
                  const codeTone = stage === 'done'
                    ? 'text-success-ink'
                    : stage === 'not_started'
                      ? 'text-destructive-ink'
                      : 'text-warning-ink'
                  const isUrgent = bin.currentTaskPriority === 1
                  return (
                    <button
                      key={bin.id}
                      type="button"
                      data-pick-stage={stage}
                      data-urgent={isUrgent ? 'true' : undefined}
                      aria-label={`查看分拣格 ${bin.code} 明细`}
                      onClick={() => nav(`/pda/sort/bin/${bin.id}`)}
                      className={`relative min-w-0 rounded-xl border p-3 text-center transition-all motion-reduce:transition-none motion-safe:active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${tileTone}`}
                    >
                      {isUrgent && (
                        <span className="absolute right-1.5 top-1.5 rounded bg-destructive px-1 py-0.5 text-xs font-bold leading-none text-destructive-foreground">
                          急
                        </span>
                      )}
                      <p className={`font-mono text-lg font-black [overflow-wrap:anywhere] ${codeTone}`}>{bin.code}</p>
                      {needsBinCodeReview(bin.code) && <p className="text-xs text-warning-ink">格号待核对</p>}
                      <PdaOverviewText className="mt-0.5 text-foreground/80">
                        {bin.customerName ?? bin.currentTaskNo ?? '占用中'}
                      </PdaOverviewText>
                    </button>
                  )
                })}
              </div>
            </>
          )
        )}
      </div>
      {canSortWrite ? (
        <PdaBottomBar>
          {flash && <div><PdaFlash flash={flash} inline /></div>}
          <PdaScanner
            onScan={step === 'scan-product' ? handleProductScan : handleBinScan}
            resolution={pendingScanKey && sortAction.phase === 'failed'
              ? { requestKey: pendingScanKey, outcome: 'rejected' } : scanResolution}
            placeholder={step === 'scan-product'
              ? '扫描整箱码、取货码或商品条码'
              : '扫描分拣格条码'}
            disabled={scanning || sortAction.submitBlocked || isError}
            busy={scanning}
            onDuplicate={() => err('重复扫码，请稍候')}
          />
        </PdaBottomBar>
      ) : (
        <div className="max-w-md mx-auto w-full px-4 pb-6">
          <p className="rounded-xl border border-border bg-muted/40 px-3 py-2 text-center text-xs text-muted-foreground">
            当前为同仓只读查看模式，具备分拣权限的仓员可扫码入格。
          </p>
        </div>
      )}
      </>
      )}
    </div>
  )
}
