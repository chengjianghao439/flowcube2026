import { qty as formatQty } from '@/lib/format'
import PdaProductIdentity from '@/components/pda/PdaProductIdentity'
/**
 * PDA 出库确认  /pda/ship
 * 扫物流码或箱码 → 查询任务 → 确认本任务出库
 */
import { useState, useCallback, useEffect } from 'react'
import { Truck, CircleCheck, Package, Ban } from 'lucide-react'
import { useNavigate, useParams } from 'react-router-dom'
import { useMutation, useInfiniteQuery, useQueryClient } from '@tanstack/react-query'
import { parseBarcode } from '@/utils/barcode'
import PdaScanner, { type PdaScanOutcome } from '@/components/pda/PdaScanner'
import PdaHeader, { PdaRefreshButton } from '@/components/pda/PdaHeader'
import PdaSection from '@/components/pda/PdaSection'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaDialog from '@/components/pda/PdaDialog'
import PdaFlash from '@/components/pda/PdaFlash'
import { PdaLoading, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { Button } from '@/components/ui/button'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { getPackageByBarcodeApi, getPackagesApi } from '@/api/packages'
import { getTaskByIdApi, shipTaskApi, getReturnOutPendingApi } from '@/api/warehouse-tasks'
import { WT_STATUS, WT_STATUS_NAME, WT_STATUS_TONE } from '@/constants/warehouseTaskStatus'
import type { PackageShipInfo } from '@/api/packages'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { useCriticalPdaAction } from '@/hooks/useCriticalPdaAction'
import PdaCriticalActionNotice from '@/components/pda/PdaCriticalActionNotice'
import { stateConfirmedMessage, taskReachedStatus } from '@/lib/pdaCriticalState'
import { formatPdaActionError, formatPdaErrorMessage } from '@/utils/displayFormatters'

/** 待出库退货任务每页条数。AGENTS.md §0.2：轮询页面的分页批量不得小于 100
 *  （批量越小，自动取齐按 ceil(总数/批量) 串行请求越多）。本页 15 秒轮询，故取 100。 */
const RETURN_OUT_PAGE_SIZE = 100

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
  return warehouseStatus(data) === WT_STATUS.SHIPPING
}

function shipBlockedMessage(data: PackageShipInfo) {
  const statusName = warehouseStatusName(data)
  if (warehouseStatus(data) === WT_STATUS.PACKING) {
    const openPackages = data.packages.filter(pkg => pkg.status !== 2 && pkg.status !== 3).length
    // 工人只需要知道「还差什么、去哪补」，状态名放括注，不做主句
    return openPackages > 0
      ? `还有 ${openPackages} 箱未打包，不能出库`
      : `请先完成打包（当前「${statusName}」）`
  }
  return `当前「${statusName}」，不能出库`
}

export default function PdaShipPage() {
  const navigate = useNavigate()
  const { id: routeIdParam } = useParams<{ id?: string }>()
  const routeTaskId = routeIdParam && Number.isInteger(Number(routeIdParam)) && Number(routeIdParam) > 0 ? Number(routeIdParam) : 0
  const qc = useQueryClient()
  const { flash, ok, err, warn } = usePdaFeedback()
  const [info, setInfo]       = useState<PackageShipInfo | null>(null)
  const [loading, setLoading] = useState(false)
  const [doneTaskId, setDoneTaskId] = useState<number | null>(null)
  const [pendingShipTask, setPendingShipTask] = useState<{ id: number; taskNo: string; partyName?: string | null; warehouseName?: string | null; totalRequired: number } | null>(null)
  const [pendingScanKey, setPendingScanKey] = useState<string | null>(null)
  const [scanResolution, setScanResolution] = useState<{ requestKey: string; outcome: 'accepted' | 'rejected' } | null>(null)

  // 支持 /pda/ship/:id 路由深链：加载对应任务首个有效包裹展示核对，扫码或点确认出库
  useEffect(() => {
    if (!routeTaskId) return
    let cancelled = false
    setLoading(true)
    void getPackagesApi(routeTaskId, { skipGlobalError: true })
      .then(async (pkgs) => {
        if (cancelled) return
        const activePkg = pkgs.find(p => p.status !== 3) ?? pkgs[0]
        if (!activePkg?.barcode) return
        const shipInfo = await getPackageByBarcodeApi(activePkg.barcode)
        if (!cancelled && shipInfo) setInfo(shipInfo)
      })
      .catch(() => { /* 无包裹（如退货出库）时保留默认列表与扫码入口 */ })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [routeTaskId])
  // 待出库的退货任务（采购退货 / 销售退货返货）：这两类跳过了打包，**没有包裹也没有物流箱码**，
  // 上面那条「扫箱码 → 反查包裹」的路径对它们无从下手。没有这个列表，货拣完了也出不了库，
  // 退货单就永远收不了口。列表常驻，扫到箱码时让位给单据详情。
  //
  // 分页：后端按 page/pageSize 返回，逐页翻。不能用「一次多拉一点」——排队量没有上界，
  // 抬上限只是把看不见的那张往后挪。已加载的页累积在前，任意排队长都能翻到底并出库。
  const returnOutQuery = useInfiniteQuery({
    queryKey: ['return-out-pending'],
    queryFn: ({ pageParam }) => getReturnOutPendingApi({ page: pageParam, pageSize: RETURN_OUT_PAGE_SIZE }),
    initialPageParam: 1,
    getNextPageParam: (_last, allPages) => {
      const loaded = allPages.reduce((n, p) => n + p.list.length, 0)
      return loaded < (allPages[0]?.total ?? 0) ? allPages.length + 1 : undefined
    },
    refetchInterval: 15000,
  })
  const returnOutTasks = returnOutQuery.data?.pages.flatMap(p => p.list) ?? []
  const returnOutTotal = returnOutQuery.data?.pages[0]?.total ?? 0
  const shipAction = useCriticalPdaAction<{ taskId: number }>({
    action: `warehouse.ship.confirm`,
    requestAction: 'warehouse.ship',
    label: '出库确认',
    onConfirmed: async (data, meta) => {
      setDoneTaskId(data?.taskId ?? null)
      if (meta?.requestKey) {
        setScanResolution({ requestKey: meta.requestKey, outcome: 'accepted' })
      } else if (pendingScanKey) {
        setScanResolution({ requestKey: pendingScanKey, outcome: 'accepted' })
      }
      setPendingScanKey(null)
      ok('出库成功！')
      await qc.invalidateQueries({ queryKey: ['return-out-pending'] })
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
        warn('网络中断，出库结果待确认。请先确认结果，避免重复扫码出库。')
      }
    },
    onError: (e: unknown) =>
      err(formatPdaErrorMessage((e as { message?: string })?.message, '出库失败，请确认任务状态或联系管理员')),
  })

  // 扫码后自动查询；可出库即自动出库
  const handleScan = useCallback(async (raw: string): Promise<PdaScanOutcome> => {
    setDoneTaskId(null)
    const parsed = parseBarcode(raw)
    if (parsed.type !== 'box') {
      err(parsed.type === 'unknown'
        ? '条码未识别，请扫描物流条码或箱码（L…/BOX…）'
        : `这是${parsed.label}，请扫描物流条码或箱码（L…/BOX…）`)
      return 'rejected'
    }
    setPendingScanKey(null)
    setScanResolution(null)
    setLoading(true)
    try {
      const res  = await getPackageByBarcodeApi(raw)
      const data = res!
      if (warehouseStatus(data) === WT_STATUS.SHIPPED)   { err('该任务已完成出库'); return 'rejected' }
      if (warehouseStatus(data) === WT_STATUS.CANCELLED) { err('该任务已取消'); return 'rejected' }
      setInfo(data)
      if (!canShip(data)) {
        err(shipBlockedMessage(data))
        return 'rejected'
      }
      // mutation接管写失败反馈；读取成功不等于出库成功。
      try {
        const result = await shipMut.mutateAsync({ taskId: data.warehouseTaskId })
        if (result.kind === 'pending') {
          setPendingScanKey(result.requestKey)
          return { kind: 'pending', requestKey: result.requestKey }
        }
        return 'accepted'
      } catch { return 'rejected' }
    } catch (e: unknown) {
      err(formatPdaActionError(e, '出库失败，请确认任务状态或联系管理员'))
      return 'rejected'
    } finally { setLoading(false) }
  }, [err, shipMut])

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
          if (status.status === 'not_found') warn(formatPdaErrorMessage(status.message, '未找到上次出库记录；请先刷新任务状态再决定是否重扫'))
          if (status.status === 'failed') err(formatPdaErrorMessage(status.message, '出库失败，请确认任务状态或联系管理员'))
        })
      }}
      onClear={() => {
        if (pendingScanKey) setScanResolution({ requestKey: pendingScanKey, outcome: 'rejected' })
        setPendingScanKey(null)
        shipAction.clearPending()
      }}
      onDismissError={() => shipAction.clearError()}
    />
  )

  if (info && doneTaskId === info.warehouseTaskId) return (
    <div className="flex min-h-dvh flex-col items-center justify-center bg-background px-6 pt-[max(1.5rem,env(safe-area-inset-top))] pb-[max(1.5rem,env(safe-area-inset-bottom))] text-center">
      {recoveryNotice}
      <Truck className="h-16 w-16 text-primary mb-6" aria-hidden="true" />
      <h2 className="text-2xl font-bold text-foreground">本任务出库完成！</h2>
      <p className="text-muted-foreground mt-2 mb-1">仓库任务 <span className="font-mono font-semibold text-foreground">{info.taskNo}</span></p>
      <p className="text-muted-foreground mb-8">本批已发往 {info.customerName}，整单进度请查看销售单。</p>
      <div className="flex gap-3 w-full max-w-xs">
        <Button size="lg" variant="outline" className="px-3 flex-1" onClick={() => { setInfo(null); setDoneTaskId(null) }}>继续出库</Button>
        <Button size="lg" className="px-3 flex-1" onClick={() => navigate('/pda')}>返回工作台</Button>
      </div>
    </div>
  )

  const mergedItems = (() => {
    if (!info) return []
    const map: Record<string, { productCode: string; productName: string; unit: string; qty: number }> = {}
    info.packages.forEach(pkg => pkg.items.forEach(item => {
      if (map[item.productCode]) map[item.productCode].qty += item.qty
      else map[item.productCode] = { ...item }
    }))
    return Object.values(map)
  })()

  const totalQty   = mergedItems.reduce((s, i) => s + i.qty, 0)
  const totalBoxes = info?.packages.length ?? 0
  const currentWarehouseStatusName = info ? warehouseStatusName(info) : null
  const currentWarehouseStatusTone = info
    ? WT_STATUS_TONE[String(warehouseStatus(info)) as keyof typeof WT_STATUS_TONE] ?? 'draft'
    : 'draft'
  const currentCanShip = info ? canShip(info) : false
  // BODY_SPLIT
  return (
    <div className="flex min-h-screen flex-col bg-background">
      <PdaHeader
        title="出库确认"
        onBack={() => navigate('/pda')}
        right={!info ? <PdaRefreshButton onRefresh={() => { void returnOutQuery.refetch() }} /> : undefined}
      />

      <PdaFlash flash={flash} />

      <div className="flex-1 overflow-y-auto">
        <div className="max-w-md mx-auto px-4 py-5 space-y-4">
          {recoveryNotice}
          {/* 扫码区移至底栏，此处保留加载状态 */}
          {loading && <div className="flex items-center justify-center gap-2 py-1"><PdaLoading size={16} /><span className="text-xs text-muted-foreground">查询中…</span></div>}

          {!info && returnOutQuery.isError && (
            <PdaQueryError onRetry={() => { void returnOutQuery.refetch() }} />
          )}

          {/* 待出库的退货任务：没有包裹/物流箱码，只能从这里出库。扫到箱码后让位给单据详情。 */}
          {!info && returnOutTasks.length > 0 && (
            <PdaSection title={`待出库的退货任务（${returnOutTotal}）`}>
              <div className="p-3.5 space-y-3">
                <p className="text-xs leading-5 text-muted-foreground">
                  退货出库没有物流箱码，请核对单据后点击确认出库。
                </p>
                <div className="space-y-2.5">
                  {returnOutTasks.map(t => (
                    <div key={t.id} className="rounded-xl border border-border bg-background/60 px-3 py-3">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono text-sm font-semibold text-foreground">{t.taskNo}</span>
                            <SoftStatusLabel
                              label={t.taskType === 'sale_return_out' ? '返货出库' : '采购退货'}
                              tone={t.taskType === 'sale_return_out' ? 'active' : 'draft'}
                            />
                          </div>
                          <p className="mt-1 text-xs text-muted-foreground tabular-nums">
                            {t.partyName || t.warehouseName} · {t.itemCount} 种商品 · 共 {t.totalRequired} 件
                          </p>
                        </div>
                      </div>
                      <Button
                        size="pda"
                        className="mt-3 w-full"
                        disabled={shipMut.isPending || shipAction.submitBlocked}
                        onClick={() => setPendingShipTask(t)}
                      >
                        {shipMut.isPending ? '出库中…' : '确认出库'}
                      </Button>
                    </div>
                  ))}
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
              {/* 订单信息 */}
              <PdaSection title="订单信息">
                <div className="space-y-3 p-4">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs text-muted-foreground">仓库任务状态</span>
                    <SoftStatusLabel label={currentWarehouseStatusName ?? '—'} tone={currentWarehouseStatusTone} />
                  </div>
                  {!currentCanShip ? (
                    <div role="status" className="rounded-xl border border-warning/30 bg-warning/10 px-3 py-2 text-xs leading-5 text-warning-ink">
                      {shipBlockedMessage(info)}
                    </div>
                  ) : null}
                  <dl className="space-y-2.5 text-sm">
                    {[['任务号', info.taskNo], ['客户', info.customerName], ['仓库', info.warehouseName], ['箱数/总件', `${totalBoxes}箱/${formatQty(totalQty)}件`]].map(([label, value]) => <div key={label} className="grid grid-cols-[5rem_minmax(0,1fr)] gap-3">
                      <dt className="text-muted-foreground">{label}</dt><dd className="min-w-0 font-medium tabular-nums [overflow-wrap:anywhere]">{value || '—'}</dd>
                    </div>)}
                  </dl>
                </div>
              </PdaSection>

              {/* 商品明细 */}
              <div className="rounded-2xl bg-card border border-border p-4">
                <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wide mb-3">装箱商品（{mergedItems.length} 种）</p>
                {mergedItems.length === 0
                  ? <p className="text-sm text-muted-foreground text-center py-4">暂无商品明细</p>
                  : mergedItems.map(item => (
                      <div key={item.productCode} className="flex items-center justify-between py-2 border-b border-border/50 last:border-0">
                        <div className="min-w-0">
                          <PdaProductIdentity code={item.productCode} name={item.productName} view="detail" />
                        </div>
                        <p className="font-bold text-primary shrink-0 ml-3 tabular-nums">{formatQty(item.qty)}<span className="text-xs font-normal text-muted-foreground ml-0.5">{item.unit}</span></p>
                      </div>
                    ))
                }
              </div>

              {/* 箱子列表 */}
              <div className="rounded-2xl bg-card border border-border p-4">
                <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wide mb-3">物流条码列表（{totalBoxes} 箱）</p>
                <div className="space-y-1.5">
                  {info.packages.map(pkg => (
                    <div key={pkg.id} className={`flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2 ${
                      pkg.barcode === info.barcode ? 'bg-primary/10 border border-primary/30' : 'bg-muted/30'
                    }`}>
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <span className="flex shrink-0 items-center gap-1">
                          {warehouseStatus(info) === WT_STATUS.SHIPPED
                            ? <><CircleCheck className="h-4 w-4 text-success-ink" /><SoftStatusLabel label="已出库" tone="success" /></>
                            : pkg.status === 2
                              ? <><CircleCheck className="h-4 w-4 text-primary" /><SoftStatusLabel label="已打包" tone="active" /></>
                              : pkg.status === 3
                                ? <><Ban className="h-4 w-4 text-muted-foreground" /><SoftStatusLabel label="已作废" tone="draft" /></>
                                : <><Package className="h-4 w-4 text-muted-foreground" /><SoftStatusLabel label="打包中" tone="draft" /></>}
                        </span>
                        <p className="min-w-0 font-mono text-sm font-semibold text-foreground [overflow-wrap:anywhere]">{pkg.barcode}</p>
                        {pkg.barcode === info.barcode && <SoftStatusLabel label="当前" tone="active" />}
                      </div>
                      <p className="shrink-0 text-xs text-muted-foreground tabular-nums">{formatQty(pkg.items.reduce((s, i) => s + i.qty, 0))} 件</p>
                    </div>
                  ))}
                </div>
              </div>
            </>
          )}
        </div>
      </div>

      <PdaBottomBar>
        {info ? (
          <div className="flex items-center justify-between gap-2 px-0.5 text-xs">
            <span className="min-w-0 break-words text-muted-foreground">{info.taskNo} · {info.customerName} · <b className="text-foreground tabular-nums">{totalBoxes} 箱</b></span>
            <button
              type="button"
              className="min-h-11 shrink-0 rounded-md px-2 text-xs font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              disabled={shipMut.isPending || shipAction.submitBlocked}
              onClick={() => { setInfo(null); setDoneTaskId(null) }}
            >
              切换任务
            </button>
          </div>
        ) : null}
        {info && currentCanShip ? (
          <Button
            size="pda"
            className="w-full"
            disabled={loading || shipMut.isPending || shipAction.submitBlocked}
            onClick={() => shipMut.mutate({ taskId: info.warehouseTaskId })}
          >
            {shipMut.isPending ? '出库中…' : '确认本任务出库'}
          </Button>
        ) : null}
        <p className="text-xs text-muted-foreground">扫描有效条码将立即确认本任务出库</p>
        <PdaScanner onScan={handleScan} placeholder="扫描物流码或箱码" busy={loading || shipMut.isPending} disabled={loading || shipMut.isPending || shipAction.submitBlocked}
          resolution={scanResolution ?? (pendingScanKey && shipAction.phase === 'failed' ? { requestKey: pendingScanKey, outcome: 'rejected' } : null)} />
      </PdaBottomBar>

      {pendingShipTask && (
        <PdaDialog
          title="确认退货任务出库"
          description="出库后不可撤回，请核对实物后再确认。"
          onDismiss={() => setPendingShipTask(null)}
          footer={
            <div className="flex gap-2">
              <Button variant="outline" size="pda" className="flex-1" onClick={() => setPendingShipTask(null)}>取消</Button>
              <Button
                size="pda"
                className="flex-1"
                disabled={shipMut.isPending || shipAction.submitBlocked}
                onClick={() => {
                  const targetId = pendingShipTask.id
                  setPendingShipTask(null)
                  shipMut.mutate({ taskId: targetId, fromList: true })
                }}
              >
                确认出库
              </Button>
            </div>
          }
        >
          <p className="text-sm text-foreground">
            任务 <span className="font-mono font-semibold">{pendingShipTask.taskNo}</span>（{pendingShipTask.partyName || pendingShipTask.warehouseName || '—'}，共 <span className="tabular-nums font-semibold">{pendingShipTask.totalRequired}</span> 件）
          </p>
        </PdaDialog>
      )}

    </div>
  )
}
