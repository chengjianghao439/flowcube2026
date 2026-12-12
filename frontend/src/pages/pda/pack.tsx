/**
 * PDA 打包作业
 * 路由：/pda/pack
 */
import { CircleCheck, Package as PackageIcon } from 'lucide-react'
import { useState, useCallback, useEffect, useMemo, useRef } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { parseBarcode } from '@/utils/barcode'
import type { PdaScanOutcome } from '@/components/pda/PdaScanner'
import PdaHeader, { PdaRefreshButton } from '@/components/pda/PdaHeader'
import PdaFlash from '@/components/pda/PdaFlash'
import PdaSegmentedControl from '@/components/pda/PdaSegmentedControl'
import { PdaEmptyCard, PdaLoading, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { getTaskByIdApi, packDoneApi } from '@/api/warehouse-tasks'
import { WT_STATUS } from '@/constants/warehouseTaskStatus'
import { getPackagesApi, createPackageApi, addPackageItemApi, removePackageItemApi, voidPackageApi, finishPackageApi, printPackageLabelApi } from '@/api/packages'
import type { AddPackageItemPayload, PackageItem, RemovePackageItemResult } from '@/api/packages'
import { getOperationRequestStatusApi } from '@/api/operation-requests'
import type { Package, PackagePrintJob } from '@/api/packages'
import type { WarehouseTask } from '@/api/warehouse-tasks'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { usePdaRole } from '@/hooks/usePdaRole'
import { useAuthStore } from '@/store/authStore'
import { PERMISSIONS } from '@/lib/permission-codes'
import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import { triggerPrintPoll } from '@/lib/printQueue'
import { useCriticalPdaAction } from '@/hooks/useCriticalPdaAction'
import { usePendingRequests } from '@/hooks/usePendingRequests'
import { resolvePackPendingSpec } from '@/lib/pdaPackRecovery'
import { DoneBoxDetail, DoneBoxList, LastFinishedPrintCard, PackedInBoxCard, PackSkuProgressCard, UnprintedBoxesNotice, VoidPackageDialog } from './pack/PackComponents'
import { PackRecoveryNotice, RemovePackageItemDialog } from './pack/PackRecoveryCard'
import { PackBottomActions } from './pack/PackBottomActions'
import { PackDoneScreen } from './pack/PackDoneScreen'
import { renderPackPreconditionView } from './pack/PackStateViews'
import { computeSkuPackProgress, isPackFrozenRecordTrusted, packageLabelTraceMessage, readPositiveId, resolveScanPackQty } from './pack/packHelpers'

export default function PdaPackPage() {
  const navigate = useNavigate()
  const routeParams = useParams()
  const [params] = useSearchParams()
  const qc       = useQueryClient()
  const authUser = useAuthStore(s => s.user)
  const { can } = usePdaRole()
  const canPack = !authUser || can(PERMISSIONS.WAREHOUSE_TASK_PACK)
  const isOnline = useNetworkStatus() === 'online'
  const { flash, ok, err, warn } = usePdaFeedback()
  const routeTaskId = readPositiveId(routeParams.id) || readPositiveId(params.get('taskId'))

  const [task, setTask]                       = useState<WarehouseTask | null>(null)
  const [activeTab, setActiveTab]             = useState<'pack' | 'done'>('pack')
  const [selectedDoneBoxId, setSelectedDoneBoxId] = useState<number | null>(null)
  const [completedTaskId, setCompletedTaskId] = useState<number | null>(null)
  const [shipTaskId, setShipTaskId]           = useState<number | null>(null)
  const [voidConfirmPkg, setVoidConfirmPkg]   = useState<Package | null>(null)
  const [removeConfirmTarget, setRemoveConfirmTarget] = useState<{ pkg: Package; item: PackageItem } | null>(null)
  const autoCreateKeyRef = useRef<string | null>(null)

  // 路由切换任务或返回任务列表（routeTaskId===0）时清空上一任务的选中箱子与状态，防止跨任务串箱或返回键卡死
  useEffect(() => {
    if (!routeTaskId) {
      setTask(null)
      setCompletedTaskId(null)
      setShipTaskId(null)
    } else {
      setTask(prev => (prev && prev.id !== routeTaskId ? null : prev))
    }
    setActiveTab('pack')
    setSelectedDoneBoxId(null)
    setVoidConfirmPkg(null)
    setRemoveConfirmTarget(null)
    autoCreateKeyRef.current = null
  }, [routeTaskId])

  const taskId = routeTaskId || task?.id || 0
  const currentTaskId = useRef(taskId)
  currentTaskId.current = taskId
  const allDone = completedTaskId === taskId
  const goSelectTask = useCallback(() => {
    setTask(null)
    setActiveTab('pack')
    setSelectedDoneBoxId(null)
    setCompletedTaskId(null)
    setShipTaskId(null)
    autoCreateKeyRef.current = null
    navigate('/pda/pack')
  }, [navigate])

  const {
    data: taskDetail,
    isLoading: taskLoading,
    isError: taskError,
    refetch: refetchTask,
  } = useQuery({
    queryKey: ['pda-pack-task', taskId],
    queryFn: () => getTaskByIdApi(taskId),
    enabled: taskId > 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    refetchInterval: isOnline && taskId > 0 ? 15_000 : false,
  })

  // ── 兼容**旧版本已经落盘**的 finish pending ────────────────────────────────────
  // 更早的版本把 finish 的 action 写成 `package.finish.<taskId>`。那些记录已经存进 localStorage，
  // 若这里直接换成 base，它们就**再也匹配不上** —— 等于把原问题换了个形式（记录还在、人看不见，
  // 也没有「确认上次结果」入口）。因此：**页面层**识别到旧记录就**继续沿用它的 action**
  // （因而沿用原 key 与原 metadata），**新操作**才用 base。
  // **不改公共 pending 框架、也不静默清除旧记录**；旧记录仍由用户显式「清除」或在确认成功时自然消失。
  const { records: pendingRecords } = usePendingRequests()
  // 只**定位**旧记录：只要有 `package.finish.<数字>` 的旧 action 就沿用它的 action ——
  // 这样 hook 能匹配到它、**继续阻断**（旧记录不会因为换了 action 名而"消失"）。
  const legacyFinishRecord = useMemo(
    () => pendingRecords.find((r) => /^package\.finish\.\d+$/.test(String(r.action || ''))) ?? null,
    [pendingRecords],
  )
  // 箱贴打印 / 完成打包与 finish 同源：旧版 action 都绑了 taskId，换成 base 后旧记录会永久失联。
  // 同样只**定位**，沿用原 action 让记录继续阻断；是否据以恢复另有严格校验（见各自 resolveServerState）。
  // 后缀 `none` 是旧版在 taskId 缺失时写的（`package.print.${taskId || 'none'}`）：
  // 同样**沿用原 action** 让它继续阻断（不静默消失）；后缀不是数字时 resolver 不据以恢复。
  const legacyPrintRecord = useMemo(
    () => pendingRecords.find((r) => /^package\.print\.(\d+|none)$/.test(String(r.action || ''))) ?? null,
    [pendingRecords],
  )
  const legacyFinalizeRecord = useMemo(
    () => pendingRecords.find((r) => /^warehouse\.pack-done\.(\d+|none)$/.test(String(r.action || ''))) ?? null,
    [pendingRecords],
  )
  // 「是否**据以恢复内容**」的严格校验在下面两处（都不满足就只阻断、不恢复）：
  //   · `frozenRecordTrusted` —— 决定冻结卡片**展不展示原内容**（归属不明时只提示人工核对）；
  //   · `resolveServerState` —— 决定能不能把查询结果判成「本次成功」。
  // 三道条件：① scoped action 后缀 === `metadata.taskId`；② `packageId` 为正整数；③ owner 可信。
  // 任一条不满足 ⇒ **仍然沿用旧 action 让记录继续阻断**（不静默消失），但**不据其 metadata 恢复**，
  // 由用户显式「清除记录」收场 —— **不静默抛弃**。

  const [lastFinishedPrint, setLastFinishedPrint] = useState<{ packageId: number; printJobId: number } | null>(null)
  const finishAction = useCriticalPdaAction<{
    id: number
    allPackagesDone?: boolean
    printJobId?: number | null
    awaitingPrint?: boolean
    printJob?: PackagePrintJob
    /** 回执自带原任务 id：用来判断「所有箱完成」是不是**当前任务**的结论 */
    warehouseTaskId?: number
  }>({
    // 有旧版 scoped 记录 ⇒ 沿用原 action（不绑 taskId 的新写法见下）；
    // 否则用 base：`usePendingRequests` 按 action 名存/找记录，带 taskId 会让「换任务重挂」
    // 后匹配不上，冻结定位与「确认」入口一起消失。服务端幂等 action 仍是 scoped
    // `package.finish.<箱id>`，具体绑定由 `resolveServerState` 里的 scoped 查询完成。
    action: legacyFinishRecord?.action ?? 'package.finish',
    requestAction: 'package.finish',
    label: '完成箱子',
    onConfirmed: async (data) => {
      await refetch()
      const jobId = Number(data?.printJobId ?? data?.printJob?.id)
      if (Number.isInteger(jobId) && jobId > 0) {
        setLastFinishedPrint({ packageId: Number(data?.id || 0), printJobId: jobId })
      }
      ok(`箱子已完成（#${data?.id ?? '—'}），请点击「打印箱贴」出纸`)
      // 「所有箱子都完成了」只对当前任务说：可能是在**别的任务**的页面上查回**原任务**的原箱回执，
      // 直接说「所有箱完成」会被当成当前任务的结论。回执自带 `warehouseTaskId`，据此判断；
      // 该字段缺失 / 非法时不能拼出 `#NaN`，退回一句中文说明。
      const originalTaskId = Number(data?.warehouseTaskId)
      const hasOriginalTaskId = Number.isInteger(originalTaskId) && originalTaskId > 0
      const isCurrentTask = hasOriginalTaskId && originalTaskId === Number(taskId)
      if (data.allPackagesDone && isCurrentTask) {
        ok('本任务所有箱子已完成。请确认箱贴打印完成后，再结束打包进入待出库。')
      } else if (data.allPackagesDone) {
        warn(
          hasOriginalTaskId
            ? `这是原任务 #${originalTaskId} 的箱子，该任务箱子已全部完成；当前任务以本页列表为准。`
            : '这是其它任务的箱子（结果里没有任务号），当前任务以本页列表为准。',
          5000,
        )
      }
    },
    resolveServerState: async ({ record }) => {
      const spec = resolvePackPendingSpec(record, 'package.finish')
      if (!spec || spec.blockedMessage || !spec.expectedPackageId) return { effective: false }
      const packageId = spec.expectedPackageId
      const st = await getOperationRequestStatusApi(record.requestKey, spec.queryAction)
      if (st?.status !== 'success') return { effective: false }
      if (st.resourceId != null && Number(st.resourceId) !== packageId) return { effective: false }
      return {
        effective: true,
        data: st.data as { id: number; allPackagesDone?: boolean },
        message: '本次完成箱已确认',
      }
    },
  })
  const printAction = useCriticalPdaAction<{
    queued: boolean
    job?: PackagePrintJob | unknown
  }>({
    // 与 finish 同源的问题：action 绑 `taskId` 会让「换任务重挂」后原 pending 匹配不上。
    // 有旧版 scoped 记录就沿用原 action（继续阻断、不静默消失），否则用 base。
    action: legacyPrintRecord?.action ?? 'package.print-label',
    requestAction: 'package.print-label',
    label: '箱贴打印',
    onConfirmed: async (data) => {
      // **三种成功路径都走这里**（正常提交 / 恢复确认 / hook 兜底确认）——所以轮询唤醒、刷新、
      // 离线提示、未绑定提示**全部放这一处**。只放 mutation 会让「查回执恢复」那条路静默：
      // 恢复不走 `mutation.onSuccess`，用户确认完什么提示都看不到。
      const job = (data?.job && typeof data.job === 'object' ? data.job : null) as
        (PackagePrintJob & { id?: number; refCode?: string }) | null
      if (data?.queued === true) {
        // PDA 自身不打印，箱贴由仓库里的桌面打印客户端领取执行；此处唤醒仅在桌面端生效
        triggerPrintPoll()
        refetch()
        const hint = job?.dispatchHint
        if (hint?.clientOnline === false) warn(packageLabelTraceMessage(job), 5000)
        // 回执带的是**原快照**（原箱条码），换任务后也不会说成「当前箱已打印」；
        // 措辞点明「只是排队」——这张提示不代表现场已经出纸。
        else ok(`箱贴已加入打印队列（打印任务 #${job?.id ?? '—'}${job?.refCode ? `，箱 ${job.refCode}` : ''}）——仅表示已排队，不代表已出纸`)
      } else {
        // 未绑定打印机：泛指「本次打印记录」，**不**拿当前界面上的箱去补旧 payload 里缺的信息
        warn('本次打印记录已保留，但未排队、未出纸；请先绑定打印机，再到「打印记录」页补打', 5000)
      }
    },
    resolveServerState: async ({ record }) => {
      const spec = resolvePackPendingSpec(record, 'package.print-label')
      if (!spec || spec.blockedMessage || !spec.expectedPackageId) return { effective: false }
      const packageId = spec.expectedPackageId
      const st = await getOperationRequestStatusApi(record.requestKey, spec.queryAction)
      if (st?.status !== 'success') return { effective: false }
      if (st.resourceId != null && Number(st.resourceId) !== packageId) return { effective: false }
      const job = (st.data as { job?: { refId?: number } } | null)?.job
      if (job && job.refId != null && Number(job.refId) !== packageId) return { effective: false }
      return {
        effective: true,
        data: st.data as { queued: boolean; job?: PackagePrintJob | unknown },
        message: '本次箱贴打印已确认',
      }
    },
  })
  const finalizeAction = useCriticalPdaAction<{ taskId: number }>({
    action: legacyFinalizeRecord?.action ?? 'warehouse.pack-done',
    requestAction: 'warehouse.pack-done',
    label: '完成打包',
    onConfirmed: async (data) => {
      // 「本任务已打包完成」只对**回执里那个任务**说：可能是在别的任务页面上确认回原任务的回执，
      // 那时把当前页切成「打包完成！」就是在骗人。
      const origTaskId = Number(data?.taskId)
      void Promise.all([qc.invalidateQueries({ queryKey: ['pda-pack-tasks'] }), qc.invalidateQueries({ queryKey: ['return-out-pending'] }), ...(Number.isInteger(origTaskId) && origTaskId > 0 ? [qc.invalidateQueries({ queryKey: ['pda-pack-task', origTaskId] })] : [])])
      if (Number.isInteger(origTaskId) && origTaskId === Number(taskId)) {
        if (currentTaskId.current !== taskId) return
        setCompletedTaskId(origTaskId)
        setShipTaskId(null)
        try {
          const latest = await getTaskByIdApi(origTaskId, { skipGlobalError: true })
          if (currentTaskId.current === origTaskId && latest.id === origTaskId && latest.status === WT_STATUS.SHIPPING) setShipTaskId(origTaskId)
        } catch { /* 原完成回执保留；读取失败不提供出库入口。 */ }
      } else if (Number.isInteger(origTaskId) && origTaskId > 0) {
        warn(`原任务 #${origTaskId} 的「完成打包」已确认；当前任务以本页状态为准。`, 5000)
      }
    },
    resolveServerState: async ({ record }) => {
      const spec = resolvePackPendingSpec(record, 'warehouse.pack-done')
      if (!spec || spec.blockedMessage || !spec.expectedTaskId) return { effective: false }
      const origTaskId = spec.expectedTaskId
      const st = await getOperationRequestStatusApi(record.requestKey, spec.queryAction)
      if (st?.status !== 'success') return { effective: false }
      if (st.resourceId != null && Number(st.resourceId) !== origTaskId) return { effective: false }
      return { effective: true, data: { taskId: origTaskId }, message: '本次完成打包已确认' }
    },
  })

  const { data: packages = [], isLoading: pkgLoading, isFetching: pkgFetching, isError: pkgError, refetch: refetchPackages } = useQuery({
    queryKey: ['pda-packages', taskId],
    queryFn:  () => getPackagesApi(taskId),
    enabled:  taskId > 0 && !taskLoading,
    refetchOnMount: 'always',
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    refetchInterval: (query) => {
      if (!isOnline) return false
      const list = (query.state.data ?? []) as Package[]
      return list.some(p => p.status === 2 && p.printStatus?.key !== 'success') ? 5_000 : 15_000
    },
  })

  const activeBoxes = useMemo(() => packages.filter(p => p.status !== 3), [packages])
  const openBox = useMemo(() => activeBoxes.find(p => p.status === 1) ?? null, [activeBoxes])
  const doneBoxesList = useMemo(() => activeBoxes.filter(p => p.status === 2), [activeBoxes])
  const voidedCount = useMemo(() => packages.filter(p => p.status === 3).length, [packages])
  const selectedDoneBox = useMemo(
    () => (selectedDoneBoxId ? doneBoxesList.find(p => p.id === selectedDoneBoxId) ?? null : null),
    [doneBoxesList, selectedDoneBoxId],
  )
  const progress = useMemo(
    () => computeSkuPackProgress(taskDetail?.items, activeBoxes),
    [taskDetail?.items, activeBoxes],
  )
  const scanTargetBox = activeTab === 'done' ? selectedDoneBox : openBox

  // 若正在查看的已装箱已作废或不存在，回到已装箱列表
  useEffect(() => {
    if (selectedDoneBoxId != null && !doneBoxesList.some(p => p.id === selectedDoneBoxId)) {
      setSelectedDoneBoxId(null)
    }
  }, [doneBoxesList, selectedDoneBoxId])

  // 用**函数声明**而不是 const 箭头：`printAction.onConfirmed` 定义在它之前，
  // 而「查回执恢复」那条路径同样要刷新箱子列表（不刷新就看不到打印状态变化）。
  function refetch() { return qc.invalidateQueries({ queryKey: ['pda-packages', taskId] }) }
  const onlineBlocked = finishAction.networkStatus !== 'online'

  const createAction = useCriticalPdaAction<NonNullable<Awaited<ReturnType<typeof createPackageApi>>>>({
    action: 'package.create',
    label: '新建箱子',
    retryExecutor: (record, key, config) => {
      const original = record.metadata?.requestBody as { warehouseTaskId?: number } | undefined
      const originalTaskId = original?.warehouseTaskId
      if (!originalTaskId || !Number.isSafeInteger(originalTaskId) || originalTaskId < 1 || originalTaskId !== record.metadata?.taskId) {
        throw new Error('原建箱任务无法确认，请保留记录并核对')
      }
      return createPackageApi(originalTaskId, key, config).then(result => result!)
    },
    onConfirmed: ({ warehouseTaskId, barcode }, { recovered }) => {
      if (recovered) ok(`已确认任务 #${warehouseTaskId} 的箱子 ${barcode}`)
      return qc.invalidateQueries({ queryKey: ['pda-packages', warehouseTaskId] })
    },
  })

  const createMut = useMutation({
    mutationFn: () => {
      if (!taskDetail) throw new Error('任务数据仍在加载，请稍后重试')
      if (taskDetail.status !== WT_STATUS.PACKING) throw new Error('当前任务不是待打包状态，不能新建箱子')
      return createAction.run(
        (key, config) => createPackageApi(taskId, key, config).then(result => result!),
        { taskId, taskNo: taskDetail.taskNo, requestBody: { warehouseTaskId: taskId } },
      )
    },
    onError: (e: unknown) => err((e as { message?: string; response?: { data?: { message?: string } } })?.response?.data?.message ?? (e as { message?: string })?.message ?? '创建失败'),
  })

  // 装箱走关键操作：未确认期间冻结**原目标**（箱 / 条码 / 数量），恢复不用当前 activePackageId
  const addAction = useCriticalPdaAction<PackageItem>({
    // 与服务端幂等 action 对齐：服务端落库的 scopedAction 是 `package.add.<箱id>`，
    // 这里给 base，具体绑定由 `resolveServerState` 里的 scoped action 完成
    action: 'package.add',
    requestAction: 'package.add',
    label: '装箱确认',
    // **成功反馈的唯一出路**：正常提交、查回执恢复、以及「非传输错误被
    // `confirmByServerState` 兜底确认」三条路径最终都会走到这里。
    // 之前的写法让 submitAdd 在 kind=success 也发一次，第三条路径会**双提示**
    //（hook 先 recovered:true 回调、run 再返回 success）——所以收敛到这一个回调里发。
    onConfirmed: async (data) => {
      if (data?.reopened) {
        warn('已向已封箱补装商品，本箱已退回「打包中」并作废原箱贴，请重新封箱并打印新箱贴', 5000)
        setLastFinishedPrint(null)
        setActiveTab('pack')
        setSelectedDoneBoxId(null)
      } else if (data) {
        ok(`本次装箱 ${data.addedQty ?? data.qty} ${data.unit}（该来源累计 ${data.qty} ${data.unit}）`)
      }
      refetch()
    },
    resolveServerState: async ({ record }) => {
      // 装箱**不改变**箱子/任务状态，所以只能靠**原键回执**定位本次提交；
      // **不能**凭「列表里已经有该取货码的那一行」判本次成功——那可能是先前的部分装入。
      //
      // 正常路径由 hook 自己用 `requestAction='package.add'`（base）查：服务端
      // `getScopedOperationRequestStatus` 支持 base 匹配**唯一** scoped 行。
      // 这里只是 base 查不到（同键对应多资源时服务端保守返回 not_found）时的兜底：
      // 用**冻结记录里的原箱 id** 组成 scoped action 再查一次，服务端会按 resource_id 过滤，
      // 从而**只接受原箱**的回执，不会把别的箱子的结果算到这次头上。
      const meta = record.metadata ?? {}
      const packageId = Number(meta.packageId)
      if (!Number.isInteger(packageId) || packageId <= 0) return { effective: false }
      const st = await getOperationRequestStatusApi(record.requestKey, `package.add.${packageId}`)
      if (st?.status !== 'success') return { effective: false }
      // 再自查一次资源归属：回执必须绑定**原箱**
      if (st.resourceId != null && Number(st.resourceId) !== packageId) return { effective: false }
      return { effective: true, data: st.data as PackageItem, message: '本次装箱已确认' }
    },
  })

  // 移出也走关键操作：未确认期间冻结**原目标**（箱 / 明细），恢复只认**原键回执**
  const removeAction = useCriticalPdaAction<RemovePackageItemResult>({
    // 与服务端幂等 action 对齐：服务端落库的 scopedAction 是 `package.remove-item.<箱id>`
    action: 'package.remove-item',
    requestAction: 'package.remove-item',
    label: '移出确认',
    onConfirmed: async (data) => {
      if (data?.reopened) {
        warn('已移出已封箱明细，本箱已退回「打包中」并作废原箱贴，请重新封箱并打印新箱贴', 5000)
        setLastFinishedPrint(null)
        setActiveTab('pack')
        setSelectedDoneBoxId(null)
      } else if (data) {
        ok(data.removed ? `已移出 ${data.productName}，已退回未装明细` : `${data.productName} 数量已调整为 ${data.qty}`)
      }
      refetch()
    },
    resolveServerState: async ({ record }) => {
      // 移出会**真的删行或改数量**，所以只能靠**原键回执**定位本次提交；
      // **不能**凭列表里该明细还在不在判本次成功——部分移出与整行移出的行状态不同，
      // 而且原明细可能已被整行删掉（那正是必须靠回执才能确认的场景）。
      const meta = record.metadata ?? {}
      const packageId = Number(meta.packageId)
      if (!Number.isInteger(packageId) || packageId <= 0) return { effective: false }
      const st = await getOperationRequestStatusApi(record.requestKey, `package.remove-item.${packageId}`)
      if (st?.status !== 'success') return { effective: false }
      // 回执必须绑定**原箱**
      if (st.resourceId != null && Number(st.resourceId) !== packageId) return { effective: false }
      return { effective: true, data: st.data as RemovePackageItemResult, message: '本次移出已确认' }
    },
  })

  // 作废同样走关键操作：作废是终态，同键重放必须回**首次回执**，而不是再报「已作废」
  const voidAction = useCriticalPdaAction<{ id: number }>({
    action: 'package.void',
    requestAction: 'package.void',
    label: '作废确认',
    onConfirmed: async (data) => {
      if (data) {
        ok('箱子已作废，箱内商品已退回未装明细')
        setSelectedDoneBoxId(prev => (prev === Number(data.id) ? null : prev))
        setLastFinishedPrint(prev => (prev && prev.packageId === Number(data.id) ? null : prev))
      }
      refetch()
    },
    resolveServerState: async ({ record }) => {
      const meta = record.metadata ?? {}
      const packageId = Number(meta.packageId)
      if (!Number.isInteger(packageId) || packageId <= 0) return { effective: false }
      const st = await getOperationRequestStatusApi(record.requestKey, `package.void.${packageId}`)
      if (st?.status !== 'success') return { effective: false }
      if (st.resourceId != null && Number(st.resourceId) !== packageId) return { effective: false }
      return { effective: true, data: st.data as { id: number }, message: '本次作废已确认' }
    },
  })

  // 待确认入口优先展示原操作，其余写操作继续冻结。
  // **完成箱子（finishAction）必须保留在位**：旧版链里就有它，漏掉会让「完成箱」待确认时
  // frozenRecord 变 null、查询/清除落到 finalizeAction，等于把既有的恢复入口改回归了。
  // 任一未确认都冻结换箱 / 换目标 / 新增等操作，别让原目标的恢复入口消失。
  const noticePendingAction =
    createAction.pendingRecord ? createAction
      : addAction.pendingRecord ? addAction
        : removeAction.pendingRecord ? removeAction
          : voidAction.pendingRecord ? voidAction
            : finishAction.pendingRecord ? finishAction
              : printAction.pendingRecord ? printAction
                : finalizeAction.pendingRecord ? finalizeAction
                  : null
  const frozenRecord = noticePendingAction?.pendingRecord ?? null
  const creatingBox = frozenRecord?.action === 'package.create'
  const frozenRecordTrusted = useMemo(() => isPackFrozenRecordTrusted(frozenRecord), [frozenRecord])
  // 未确认原箱结果期间，本页的**换箱 / 扫码 / 新建箱 / 移出 / 作废 / 完成箱子 / 完成打包**都要被冻结 ——
  // 否则「原目标恢复入口」虽然还在，工人却已经能在别的箱上继续动手，定位就失去了意义。
  // finish 的 `submitBlocked` 只覆盖「有待确认记录」，**提交中**（`phase === 'submitting'`）也要算进来。
  // print / finalize 已随本批 C4 一并纳入（它们的待确认来源与 finish 同类）。
  const anySubmitBlocked = createAction.submitBlocked || createMut.isPending || createAction.phase === 'submitting'
    || addAction.submitBlocked || removeAction.submitBlocked || voidAction.submitBlocked
    || finishAction.submitBlocked || finishAction.phase === 'submitting'
    // 打印 / 完成打包同样纳入本页冻结：它们也是「未确认原目标结果」的来源，
    // 只挡别的入口会让工人一边等着确认、一边在别的箱上继续动手，定位就失去意义。
    || printAction.submitBlocked || printAction.phase === 'submitting'
    || finalizeAction.submitBlocked || finalizeAction.phase === 'submitting'
  const anyBlockedReason = createAction.blockedReason || addAction.blockedReason || removeAction.blockedReason || voidAction.blockedReason
    || finishAction.blockedReason

  // 提示卡片的 phase/lastErrorMessage 来源：优先未确认的 pendingRecord，
  // 其次正在提交/刚失败的。放在这些 action 之后定义，避免提前引用。
  const packNoticeAction =
    noticePendingAction
      ?? (createAction.phase !== 'idle' || createAction.lastErrorMessage ? createAction
        : addAction.phase !== 'idle' || addAction.lastErrorMessage ? addAction
          : removeAction.phase !== 'idle' || removeAction.lastErrorMessage ? removeAction
            : voidAction.phase !== 'idle' || voidAction.lastErrorMessage ? voidAction
              : finishAction.phase !== 'idle' || finishAction.lastErrorMessage ? finishAction
                : printAction.phase !== 'idle' || printAction.lastErrorMessage ? printAction
                  : finalizeAction.phase !== 'idle' || finalizeAction.lastErrorMessage ? finalizeAction
                    : null)

  // 移出走关键操作：未确认期间冻结**原目标**（箱 / 明细），恢复只认**原键回执**
  const runRemoveItem = async (pkg: Package, item: PackageItem) => {
    if (!taskDetail) { err('任务数据仍在加载，请稍后重试'); return }
    if (taskDetail.status !== WT_STATUS.PACKING) { err('当前任务不是待打包状态，不能移出商品'); return }
    try {
      await removeAction.run(
        (requestKey, config) => removePackageItemApi(pkg.id, item.id, undefined, requestKey, config),
        {
          // 冻结**原目标与原货**：恢复定位与展示只用这份快照，不读当前 activePackageId 或列表状态。
          // 只留 itemId 认不出是哪件货——**整行移出后原明细行会被删掉**，
          // 待确认卡片必须能显示原条码 / 原商品名，否则工人对不上账。
          taskId, taskNo: taskDetail.taskNo, packageId: pkg.id, packageBarcode: pkg.barcode,
          itemId: item.id,
          labelBarcode: item.labelBarcode ?? null,
          productCode: item.productCode ?? null,
          productName: item.productName ?? null,
          // 本批前端只走**整份移出**（不传 qty）；卡片据此显示「整份」而不是某个数字
          qty: null,
        },
      )
    } catch (e) {
      err((e as { message?: string })?.message ?? '移出失败')
    }
  }

  const runVoid = async (pkg: Package) => {
    if (!taskDetail) { err('任务数据仍在加载，请稍后重试'); return }
    if (taskDetail.status !== WT_STATUS.PACKING) { err('当前任务不是待打包状态，不能作废箱子'); return }
    try {
      await voidAction.run(
        (requestKey, config) => voidPackageApi(pkg.id, requestKey, config),
        { taskId, taskNo: taskDetail.taskNo, packageId: pkg.id, packageBarcode: pkg.barcode },
      )
    } catch (e) {
      err((e as { message?: string })?.message ?? '作废失败')
    }
  }

  const printLabelMut = useMutation({
    mutationFn: async (pkgId: number) => {
      if (!taskDetail) throw new Error('任务数据仍在加载，请稍后重试')
      if (taskDetail.status !== WT_STATUS.PACKING) throw new Error('当前任务不是待打包状态，不能打印箱贴')
      const pkg = (packages ?? []).find(p => Number(p.id) === pkgId)
      const result = await printAction.run((requestKey, config) =>
        printPackageLabelApi(pkgId, requestKey, config),
        // 冻结**原目标**：任务号 + 箱条码。只存 ID 时，换任务 / 重挂之后待确认卡片
        // 说不清「上次要补打的是哪只箱」，认不出原货，也无法判断旧 scoped 记录是否自洽。
        { taskId, taskNo: taskDetail.taskNo, packageId: pkgId, packageBarcode: pkg?.barcode ?? null },
      )
      return result
    },
    onSuccess: (d) => {
      // **只**处理待确认。成功 / 未绑定的用户可见提示 + 轮询唤醒 + 刷新统一由
      // `printAction.onConfirmed` 发出（正常、恢复、兜底三条路径共用），这里再发一次会重复。
      if (d.kind === 'pending') warn('网络中断，打印结果待确认')
    },
    onError: (e: unknown) => err((e as { message?: string })?.message ?? '打印失败'),
  })

  const finishMut = useMutation({
    mutationFn: async (pkgId: number) => {
      if (!taskDetail) throw new Error('任务数据仍在加载，请稍后重试')
      if (taskDetail.status !== WT_STATUS.PACKING) throw new Error('当前任务不是待打包状态，不能完成箱子')
      const pkg = (packages ?? []).find(p => Number(p.id) === pkgId)
      const result = await finishAction.run((requestKey, config) =>
        finishPackageApi(pkgId, requestKey, config).then((res) => res!),
        {
          // 冻结**原目标**：任务号 + 箱条码。只存 taskId/pkgId 时，换目标 / 重挂之后
          // 待确认卡片说不清「上次要完成的到底是哪个箱」，也认不出原货。
          taskId, taskNo: taskDetail.taskNo,
          packageId: pkgId, packageBarcode: pkg?.barcode ?? null,
        },
      )
      return result
    },
    onSuccess: (res) => {
      if (res.kind === 'pending') {
        warn('网络中断，装箱结果待确认。请先确认刚才那次是否成功，再决定是否重试。')
        return
      }
      const awaitingManualPrint = Boolean(res.data.awaitingPrint || res.data.printJob?.status === 4)
      if (!awaitingManualPrint) {
        const job = res.data.printJob
        if (job?.dispatchHint?.clientOnline === false) warn(packageLabelTraceMessage(job), 5000)
        else ok(packageLabelTraceMessage(job), 4000)
      }
      if (progress.remainingTotalQty === 0) {
        setActiveTab('done')
        setSelectedDoneBoxId(null)
      }
      refetch()
    },
    onError: (e: unknown) => err((e as { message?: string })?.message ?? '操作失败'),
  })
  const finalizeMut = useMutation({
    mutationFn: async () => {
      if (!taskDetail) throw new Error('任务数据仍在加载，请稍后重试')
      if (taskDetail.status !== WT_STATUS.PACKING) throw new Error('当前任务不是待打包状态，不能完成打包')
      const result = await finalizeAction.run((requestKey, config) =>
        packDoneApi(taskId, requestKey, config).then((res) => res as { taskId: number }),
        // 冻结**原任务**：只存 taskId 时，换任务 / 重挂后待确认卡片只能说「任务 1207」，
        // 现场认不出那是哪个作业单，也没法跟单据核对。补 taskNo。
        { taskId, taskNo: taskDetail.taskNo },
      )
      return result
    },
    onSuccess: (result) => {
      if (result.kind === 'pending') {
        warn('网络中断，完成打包的结果待确认。请先确认是否已进入待出库。')
      }
    },
    onError: (e: unknown) => err((e as { message?: string })?.message ?? '完成打包失败'),
  })

  // 装箱页默认自动新建一个箱（仅当具备打包执行权限、尚有未装商品且当前无进行中箱时触发一次，失败不死循环）
  const autoCreateKey = `${taskId}:${doneBoxesList.length}:${voidedCount}`
  useEffect(() => {
    if (!canPack) return
    if (activeTab !== 'pack') return
    if (taskId <= 0 || allDone || taskLoading || taskDetail?.status !== WT_STATUS.PACKING) return
    if (pkgLoading || pkgError || openBox) return
    if (anySubmitBlocked || onlineBlocked || createMut.isPending) return
    const hasUnpacked = progress.remainingTotalQty > 0 || (activeBoxes.length === 0 && (taskDetail.items?.length ?? 0) > 0)
    if (!hasUnpacked) return
    if (autoCreateKeyRef.current === autoCreateKey) return
    autoCreateKeyRef.current = autoCreateKey
    createMut.mutate()
  }, [
    canPack,
    activeTab,
    taskId,
    allDone,
    taskLoading,
    taskDetail?.status,
    taskDetail?.items?.length,
    pkgLoading,
    pkgError,
    openBox,
    anySubmitBlocked,
    onlineBlocked,
    createMut,
    progress.remainingTotalQty,
    activeBoxes.length,
    autoCreateKey,
  ])

  const submitAdd = useCallback(async (payload: AddPackageItemPayload): Promise<PdaScanOutcome> => {
    const targetBox = scanTargetBox
    if (!targetBox) { err('请先创建或选择一个箱子'); return 'rejected' }
    const targetPackageId = targetBox.id
    try {
      const submitted = await addAction.run(
        (requestKey, config) => addPackageItemApi(targetPackageId, payload, requestKey, config),
        // 冻结**原目标**：箱 id/箱码、任务 id/任务号、条码、数量。重挂后按这份记录定位与核对，
        // 不取当前界面状态；同时留有**人能看懂**的 taskNo / packageBarcode，
        // 免得只给工人一串数据库编号。
        {
          packageId: targetPackageId,
          packageBarcode: targetBox.barcode,
          taskId: taskDetail?.id ?? null,
          taskNo: taskDetail?.taskNo ?? null,
          labelBarcode: 'labelBarcode' in payload ? payload.labelBarcode : null,
          productCode: 'productCode' in payload ? payload.productCode : null,
          qty: payload.qty ?? null,
        },
      )
      // 成功提示**不在这里**发：统一由 `onConfirmed` 给（避免与恢复/兜底确认路径双提示）
      if (submitted.kind === 'pending') {
        warn('网络中断，装箱结果待确认。请先确认结果，再决定是否重扫。')
        return 'ignored'
      }
      return 'accepted'
    } catch (e: unknown) {
      err((e as { message?: string })?.message ?? '添加失败')
      return 'rejected'
    }
  }, [scanTargetBox, addAction, err, warn, taskDetail])

  const handleScan = useCallback(async (raw: string): Promise<PdaScanOutcome> => {
    if (onlineBlocked) { err('网络已断开，打包装箱已阻断，请恢复网络后再继续'); return 'rejected' }
    if (taskLoading) { err('任务数据加载中，请稍后扫码'); return 'rejected' }
    if (!taskDetail) { err('任务不存在或加载失败，请返回任务列表重新选择'); return 'rejected' }
    if (taskDetail.status !== WT_STATUS.PACKING) { err(`当前任务状态为「${taskDetail.statusName}」，不能打包`); return 'rejected' }
    if (!scanTargetBox) { err('请先创建或选择一个箱子'); return 'rejected' }
    // 待确认期间冻结：不能再扫新的商品/标签，否则会把「原目标」换掉、与冻结记录不一致
    if (anySubmitBlocked) { err(anyBlockedReason || '上次操作结果待确认，请先确认后再扫'); return 'rejected' }
    const parsed = parseBarcode(raw)
    // 取货标签（整件 I 码）：整份装入该标签的未装余量，数量由服务端在锁内决定，
    // 这里**不传 qty**——工人扫一张标签就该把这张标签的货全放进去，不是 1 件。
    if (parsed.type === 'container') return submitAdd({ labelBarcode: raw.trim() })
    if (parsed.type !== 'product' && parsed.type !== 'unknown') { err('扫描整箱条码、取货标签或商品条码'); return 'rejected' }
    const qtyRes = resolveScanPackQty(raw, 'one', '', taskDetail.items, packages)
    if (!qtyRes.ok) { err(qtyRes.error); return 'rejected' }
    return submitAdd({ productCode: raw, qty: qtyRes.qty })
  }, [scanTargetBox, err, anyBlockedReason, anySubmitBlocked, onlineBlocked, taskDetail, taskLoading, submitAdd, packages])

  const recoveryBlockedReason =
    anyBlockedReason
    || finishAction.blockedReason
    || printAction.blockedReason
    || finalizeAction.blockedReason
    || (onlineBlocked ? '网络已断开，打包、打印和完成待出库都已阻断。' : null)
  const recoveryConfirming = createAction.confirming || addAction.confirming || removeAction.confirming || voidAction.confirming || finishAction.confirming || printAction.confirming || finalizeAction.confirming
  const handleConfirmPending = () => {
    const handler = noticePendingAction ?? finalizeAction
    void handler.confirmPending().then((status) => {
      if (!status) return
      if (status.status === 'pending') warn(status.message || '系统还未确认结果，请稍后再查')
      if (status.status === 'state_unconfirmed') warn(status.message)
      if (status.status === 'not_found') warn(status.message || '未找到上次提交记录；请先刷新箱子和任务状态后再重试')
      if (status.status === 'failed') err(status.message || '上次操作未成功，请检查后重试')
    })
  }
  const handleRetryPending = creatingBox && createAction.canRetry
    ? () => { void createAction.retryPending().catch(e => err(e.message)) }
    : undefined
  const handleClearPending = () => {
    // 人工明确清除：只清**当前待确认**的那一个 action，绝不自动清 pending
    ;(noticePendingAction ?? finalizeAction).clearPending()
  }

  const recoveryNotice = (
    <PackRecoveryNotice
      frozenRecord={frozenRecord}
      frozenRecordTrusted={frozenRecordTrusted}
      creatingBox={creatingBox}
      recoveryBlockedReason={recoveryBlockedReason}
      recoveryConfirming={recoveryConfirming}
      phase={packNoticeAction?.phase}
      phaseMessage={packNoticeAction?.phaseMessage}
      lastErrorMessage={packNoticeAction?.lastErrorMessage}
      onConfirm={handleConfirmPending}
      onRetry={handleRetryPending}
      onClear={handleClearPending}
      onDismissError={() => packNoticeAction?.clearError()}
    />
  )

  const preconditionView = renderPackPreconditionView({
    task,
    routeTaskId,
    taskId,
    taskLoading,
    taskError,
    taskDetail,
    allDone,
    hasPendingNotice: Boolean(noticePendingAction),
    recoveryNotice,
    onSelectTask: (t) => {
      setTask(t)
      setActiveTab('pack')
      setSelectedDoneBoxId(null)
      navigate(`/pda/pack/${t.id}`)
    },
    onGoSelectTask: goSelectTask,
    onGoHome: () => navigate('/pda'),
    onRetryTask: () => { void refetchTask() },
  })
  if (preconditionView !== null || !taskDetail) return <>{preconditionView}</>

  const totalBoxes = activeBoxes.length
  const doneBoxes = doneBoxesList.length
  const totalItems = activeBoxes.reduce((s, p) => s + p.items.reduce((ss, i) => ss + i.qty, 0), 0)
  const unprintedBoxes = doneBoxesList.filter(p => p.printStatus?.key !== 'success')
  const awaitingBoxPrintJobIds = doneBoxesList
    .filter(p => p.printStatus?.key === 'awaiting_print' && Number.isSafeInteger(Number(p.printStatus?.jobId)) && Number(p.printStatus?.jobId) > 0)
    .map(p => Number(p.printStatus!.jobId))
  const hasNonEmptyOpenBox = activeBoxes.some(p => p.status === 1 && p.items.length > 0)
  const hasEmptyDoneBox = doneBoxesList.some(p => p.items.length === 0)
  const allBoxesDone = !pkgError && !pkgLoading && doneBoxes > 0 && !hasNonEmptyOpenBox && !hasEmptyDoneBox && progress.remainingTotalQty === 0
  const canEditBoxes = canPack && taskDetail.status === WT_STATUS.PACKING && !anySubmitBlocked && !onlineBlocked
  const removingItemId = removeAction.phase === 'submitting' ? Number(removeAction.pendingRecord?.metadata?.itemId ?? 0) || null : null
  if (allDone) {
    return (
      <PackDoneScreen
        taskDetail={taskDetail}
        doneBoxes={doneBoxes}
        totalItems={totalItems}
        recoveryNotice={recoveryNotice}
        canHandoffShip={shipTaskId === taskId && taskDetail.id === taskId && !anySubmitBlocked && !onlineBlocked}
        onGoHome={() => navigate('/pda')}
        onContinue={goSelectTask}
      />
    )
  }

  const selectedDoneBoxIndex = selectedDoneBox
    ? doneBoxesList.findIndex(p => p.id === selectedDoneBox.id) + 1
    : 0
  const openBoxIndex = doneBoxes + 1

  const handleRemoveFromBox = (pkg: Package, item: PackageItem) => {
    if (anySubmitBlocked) { err(anyBlockedReason || '上次操作结果待确认，请先确认'); return }
    setRemoveConfirmTarget({ pkg, item })
  }

  const handleRequestVoid = (pkg: Package) => {
    if (anySubmitBlocked) { err(anyBlockedReason || '上次操作结果待确认，请先确认'); return }
    setVoidConfirmPkg(pkg)
  }

  return (
    <div className="flex min-h-screen flex-col bg-background">

      <PdaHeader
        title={taskDetail.taskNo}
        subtitle={taskDetail.customerName}
        onBack={goSelectTask}
        right={(
          <div className="flex items-center gap-1.5">
            <span className="text-xs font-medium tabular-nums text-muted-foreground">
              {pkgError ? '箱子暂不可读取' : `${doneBoxes}/${totalBoxes} 箱`}
            </span>
            <PdaRefreshButton loading={pkgFetching} onRefresh={() => { void refetchTask(); void refetchPackages() }} />
          </div>
        )}
      />

      {/* Flash */}
      <PdaFlash flash={flash} />

      {/* 两页分段切换：装箱 / 已装箱 */}
      <div className="mx-auto w-full max-w-md px-4 pt-3">
        <PdaSegmentedControl
          value={activeTab}
          onChange={(next) => {
            setActiveTab(next)
            if (next === 'pack') setSelectedDoneBoxId(null)
          }}
          ariaLabel="打包工作模式"
          options={[
            { value: 'pack', label: progress.unpackedRows.length > 0 ? `装箱 (${progress.unpackedRows.length})` : '装箱' },
            { value: 'done', label: `已装箱 (${doneBoxes})` },
          ]}
        />
      </div>

      <div className="flex-1 overflow-y-auto">
        <div className="max-w-md mx-auto px-4 py-3 space-y-3">
          {(taskDetail.sortingBinCode || taskDetail.priority === 1 || taskDetail.saleOrderNo || !canPack) && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-border bg-card px-3.5 py-2.5 text-xs">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                {taskDetail.sortingBinCode && (
                  <span className="rounded-md bg-success/15 px-2 py-0.5 font-mono font-bold text-success-ink">
                    分拣格 {taskDetail.sortingBinCode}
                  </span>
                )}
                {taskDetail.saleOrderNo && (
                  <span className="font-mono font-medium text-foreground [overflow-wrap:anywhere]">
                    销售单 {taskDetail.saleOrderNo}
                  </span>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {taskDetail.priority === 1 && <SoftStatusLabel label="加急" tone="danger" />}
                {!canPack && <SoftStatusLabel label="只读查看" tone="draft" />}
              </div>
            </div>
          )}
          {recoveryNotice}
          {canPack && lastFinishedPrint && (
            <LastFinishedPrintCard
              packageId={lastFinishedPrint.packageId}
              printJobId={lastFinishedPrint.printJobId}
              onDismiss={() => setLastFinishedPrint(null)}
              onPrinted={() => { void refetch() }}
            />
          )}

          {pkgLoading && <PdaLoading className="h-24" />}
          {pkgError && <PdaQueryError onRetry={() => { void refetchPackages() }} />}

          {!pkgLoading && !pkgError && activeTab === 'pack' && (
            <>
              {openBox ? (
                <>
                  {/* 上部分：当前箱已装明细 */}
                  <PackedInBoxCard
                    pkg={openBox}
                    boxIndex={openBoxIndex}
                    canEdit={canEditBoxes}
                    removingItemId={removingItemId}
                    onRemoveItem={(item) => handleRemoveFromBox(openBox, item)}
                    onVoid={() => handleRequestVoid(openBox)}
                    voiding={voidAction.phase === 'submitting' || anySubmitBlocked}
                  />
                  {/* 下部分：订单未装明细 */}
                  <PackSkuProgressCard
                    unpackedRows={progress.unpackedRows}
                    hasTaskItems={(taskDetail.items?.length ?? 0) > 0}
                  />
                </>
              ) : allBoxesDone ? (
                <>
                  <PdaEmptyCard
                    icon={<CircleCheck className="h-12 w-12 text-success-ink" />}
                    title="订单商品已全部装完"
                    description={canPack ? `共完成 ${doneBoxes} 箱，可切换到「已装箱」查看或调整明细，或直接提交进入待出库。` : `共完成 ${doneBoxes} 箱，可切换到「已装箱」查看明细。`}
                    actionText={`查看已装箱 (${doneBoxes})`}
                    onAction={() => setActiveTab('done')}
                  />
                  <UnprintedBoxesNotice
                    boxes={unprintedBoxes}
                    awaitingJobIds={awaitingBoxPrintJobIds}
                    onPrinted={canPack ? () => { void refetch() } : undefined}
                  />
                </>
              ) : createMut.isPending ? (
                <div className="rounded-2xl border border-border bg-card px-4 py-8 text-center space-y-2">
                  <PdaLoading className="h-8" />
                  <p className="text-xs text-muted-foreground">正在准备新打包箱…</p>
                </div>
              ) : (
                <>
                  <PdaEmptyCard
                    icon={<PackageIcon className="h-12 w-12 text-muted-foreground" />}
                    title="暂无进行中的打包箱"
                    description={canPack ? '点击下方「新建箱子」开始打包' : '当前为同仓只读查看模式，请由复核员建箱装箱'}
                  />
                  <PackSkuProgressCard
                    unpackedRows={progress.unpackedRows}
                    hasTaskItems={(taskDetail.items?.length ?? 0) > 0}
                  />
                </>
              )}
            </>
          )}

          {!pkgLoading && !pkgError && activeTab === 'done' && (
            selectedDoneBox ? (
              <DoneBoxDetail
                pkg={selectedDoneBox}
                boxIndex={selectedDoneBoxIndex}
                canEdit={canEditBoxes}
                removingItemId={removingItemId}
                onBack={() => setSelectedDoneBoxId(null)}
                onRemoveItem={(item) => handleRemoveFromBox(selectedDoneBox, item)}
                onPrintLabel={canPack ? () => {
                  if (anySubmitBlocked) { err(anyBlockedReason || '上次操作结果待确认，请先确认'); return }
                  printLabelMut.mutate(selectedDoneBox.id)
                } : undefined}
                printingLabel={(printLabelMut.isPending && printLabelMut.variables === selectedDoneBox.id) || printAction.submitBlocked || anySubmitBlocked || onlineBlocked}
                onVoid={() => handleRequestVoid(selectedDoneBox)}
                voiding={voidAction.phase === 'submitting' || anySubmitBlocked}
              />
            ) : (
              <>
                <DoneBoxList
                  boxes={doneBoxesList}
                  onSelect={(pkg) => setSelectedDoneBoxId(pkg.id)}
                />
                {allBoxesDone && (
                  <UnprintedBoxesNotice
                    boxes={unprintedBoxes}
                    awaitingJobIds={awaitingBoxPrintJobIds}
                    onPrinted={canPack ? () => { void refetch() } : undefined}
                  />
                )}
              </>
            )
          )}
        </div>
      </div>

      {canPack ? (
        <PackBottomActions
          activeTab={activeTab}
          openBox={openBox}
          selectedDoneBox={selectedDoneBox}
          taskDetail={taskDetail}
          allBoxesDone={allBoxesDone}
          unprintedCount={unprintedBoxes.length}
          remainingTotalQty={progress.remainingTotalQty}
          unpackedRowCount={progress.unpackedRows.length}
          anySubmitBlocked={anySubmitBlocked}
          onlineBlocked={onlineBlocked}
          pkgLoading={pkgLoading}
          pkgError={pkgError}
          addSubmitting={addAction.phase === 'submitting'}
          finishPending={finishMut.isPending}
          finishSubmitBlocked={finishAction.submitBlocked}
          finalizePending={finalizeMut.isPending}
          finalizeSubmitBlocked={finalizeAction.submitBlocked}
          createPending={createMut.isPending}
          onScan={handleScan}
          onDuplicateScan={() => err('重复扫码，请稍候')}
          onFinishBox={(pkgId) => {
            if (anySubmitBlocked) { err(anyBlockedReason || '上次操作结果待确认，请先确认'); return }
            finishMut.mutate(pkgId)
          }}
          onFinalize={() => {
            if (anySubmitBlocked || finalizeAction.submitBlocked) {
              err(anyBlockedReason || finalizeAction.blockedReason || '上次操作结果待确认，请先确认')
              return
            }
            finalizeMut.mutate()
          }}
          onCreateBox={() => {
            if (anySubmitBlocked) { err(anyBlockedReason || '上次操作结果待确认，请先确认'); return }
            createMut.mutate()
          }}
          onSwitchToPack={() => setActiveTab('pack')}
        />
      ) : (
        <div className="mx-auto w-full max-w-md px-4 pb-6">
          <p className="rounded-xl border border-border bg-muted/40 px-3 py-2 text-center text-xs text-muted-foreground">
            当前为同仓只读查看模式，请由复核员建箱和扫码装箱。
          </p>
        </div>
      )}

      {voidConfirmPkg && (
        <VoidPackageDialog pkg={voidConfirmPkg} disabled={anySubmitBlocked} onCancel={() => setVoidConfirmPkg(null)} onConfirm={(target) => { setVoidConfirmPkg(null); void runVoid(target) }} />
      )}
      {removeConfirmTarget && (
        <RemovePackageItemDialog pkg={removeConfirmTarget.pkg} item={removeConfirmTarget.item} disabled={anySubmitBlocked} onCancel={() => setRemoveConfirmTarget(null)} onConfirm={() => { const target = removeConfirmTarget; setRemoveConfirmTarget(null); void runRemoveItem(target.pkg, target.item) }} />
      )}
    </div>
  )
}
