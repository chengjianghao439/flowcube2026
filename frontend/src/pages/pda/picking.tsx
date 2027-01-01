import { pdaWorkRead } from '@/hooks/usePdaWorkResume'
import { progressPercent } from '@/lib/progressPercent'
import PdaProductIdentity from '@/components/pda/PdaProductIdentity'
/**
 * PDA 拣货任务列表
 * 路由：/pda/picking
 *
 * 视图：
 *  - sku   商品汇总（默认）— 跨订单聚合同 SKU
 *  - order 订单列表         — 原有逻辑
 */
import { Package, ClipboardList } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useInfiniteQuery, useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { getMyTasksApi, getMyTaskSkuSummaryApi, startPickingApi } from '@/api/warehouse-tasks'
import type { MyTask, MyTaskPagedList, PdaTaskSkuSummary } from '@/api/warehouse-tasks'
import PdaFlash from '@/components/pda/PdaFlash'
import { usePdaWriteAccess } from '@/hooks/usePdaWriteAccess'
import { PERMISSIONS } from '@/lib/permission-codes'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import { formatPdaActionError } from '@/utils/displayFormatters'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { Button } from '@/components/ui/button'
import { WT_PRIORITY_TONE, WT_STATUS_TONE } from '@/constants/warehouseTaskStatus'
import PdaHeader, { PdaRefreshButton } from '@/components/pda/PdaHeader'
import PdaCard from '@/components/pda/PdaCard'
import PdaTaskListCard from '@/components/pda/PdaTaskListCard'
import PdaSegmentedControl from '@/components/pda/PdaSegmentedControl'
import { PdaEmptyCard, PdaListSkeleton, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { qty as formatQty } from '@/lib/format'
import { roundQuantity } from '@/lib/qtyStep'

const MY_TASKS_PAGE_SIZE = 100

// ─── 订单卡片 ─────────────────────────────────────────────────────────────────

function TaskCard({ task, onStart, starting, canPick }: { task: MyTask; onStart: () => void; starting: boolean; canPick: boolean }) {
  const pct = progressPercent(task.totalPicked, task.totalRequired)
  const remaining = Math.max(0, roundQuantity(task.totalRequired - task.totalPicked))
  return (
    <PdaTaskListCard
      code={task.taskNo}
      badges={
        <>
          <SoftStatusLabel
            label={task.statusName}
            tone={WT_STATUS_TONE[String(task.status) as keyof typeof WT_STATUS_TONE] ?? 'draft'}
            className="shrink-0"
          />
          {task.priority === 1 && (
            <SoftStatusLabel label="加急" tone={WT_PRIORITY_TONE[1] ?? 'danger'} className="shrink-0" />
          )}
        </>
      }
      actionLabel={!canPick ? '查看进度 →' : starting ? '处理中…' : task.status === 2 ? '继续拣货 →' : '开始拣货 →'}
      title={task.customerName || '未知客户'}
      meta={[task.warehouseName, task.saleOrderNo ? `销售单 ${task.saleOrderNo}` : null].filter(Boolean).join(' · ')}
      remark={task.remark}
      progress={{
        summary: `已拣 ${formatQty(task.totalPicked)} / ${formatQty(task.totalRequired)}`,
        trailing: `余 ${formatQty(remaining)}`,
        trailingTone: remaining > 0 ? 'primary' : 'success',
        pct,
      }}
      footerLeft={task.itemCount > 0 ? `${task.itemCount} 种商品` : undefined}
      time={task.createdAt}
      disabled={starting}
      onClick={onStart}
    />
  )
}

// ─── SKU 卡片 ─────────────────────────────────────────────────────────────────

function SkuCard({ sku, canPick, onSelect }: {
  sku: PdaTaskSkuSummary
  canPick: boolean
  onSelect: (productId: number) => void
}) {
  const pct = progressPercent(sku.totalPicked, sku.totalRequired)
  const remaining = Math.max(0, Math.round((sku.totalRequired - sku.totalPicked) * 100) / 100)
  const done = remaining === 0
  return (
    <PdaCard done={done} padding="sm" className="text-left">
      <button
        type="button"
        className="block w-full rounded-md text-left active:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-label={canPick ? `进入 ${sku.productCode} 按商品拣货` : `查看 ${sku.productCode} 拣货进度`}
        disabled={sku.taskIds.length === 0}
        onClick={() => onSelect(sku.productId)}
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <PdaProductIdentity code={sku.productCode} name={sku.productName} view="overview" />
          </div>
          <div className="flex shrink-0 flex-col items-end gap-1">
            <span className={`rounded-label px-2 py-1 text-right text-xs font-semibold tabular-nums ${done ? 'bg-success/10 text-success-ink' : 'bg-primary/10 text-primary'}`}>
              {done ? '已拣齐' : <>还需拣 {formatQty(remaining)} {sku.unit}</>}
            </span>
            {(sku.hasUrgent || (sku.taskOptions ?? []).some(t => t.priority === 1)) && !done && (
              <SoftStatusLabel label="加急" tone="danger" />
            )}
          </div>
        </div>
        {(sku.spec || sku.color || sku.articleNumber) && (
          <div className="mt-1 flex flex-wrap gap-x-2 text-xs leading-5 text-muted-foreground">
            {sku.spec && <p className="whitespace-normal [overflow-wrap:anywhere]"><span className="sr-only">型号：</span>{sku.spec}</p>}
            {sku.color && <p className="whitespace-normal [overflow-wrap:anywhere]"><span className="sr-only">颜色：</span>{sku.color}</p>}
            {sku.articleNumber && <p className="whitespace-normal [overflow-wrap:anywhere]"><span className="sr-only">供应商型号：</span>{sku.articleNumber}</p>}
          </div>
        )}
        <div className="mt-2 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs">
          <span className="tabular-nums text-foreground">已拣 {formatQty(sku.totalPicked)} / 共需 {formatQty(sku.totalRequired)} {sku.unit}</span>
          <span className="shrink-0 tabular-nums text-muted-foreground">涉及 {sku.orderCount} 单</span>
        </div>
        <div className="mt-1.5 h-1.5 rounded-full bg-muted">
          <div className={`h-1.5 rounded-full transition-all motion-reduce:transition-none ${done ? 'bg-success' : 'bg-primary'}`}
            style={{ width: `${pct}%` }} />
        </div>
        <p className="mt-1 text-right text-xs font-medium text-primary">
          {sku.taskIds.length === 0 ? '暂无关联任务' : canPick ? '按商品拣货 →' : '查看进度 →'}
        </p>
      </button>
    </PdaCard>
  )
}

// ─── 主组件 ───────────────────────────────────────────────────────────────────

export default function PdaPickingPage() {
  const canPick = usePdaWriteAccess(PERMISSIONS.WAREHOUSE_TASK_PICK)
  const navigate = useNavigate()
  const qc = useQueryClient()
  const [startingId, setStartingId] = useState<number | null>(null)
  const [viewMode, setViewMode] = useState<'sku' | 'order'>('sku')
  const { flash, err } = usePdaFeedback()
  const isOnline = useNetworkStatus() === 'online'

  // ── 任务列表（真分页，防止超过 50 条被静默截断） ─────────────────────────────
  const {
    data,
    isLoading,
    isFetching,
    isFetchingNextPage,
    isError,
    isFetchNextPageError,
    hasNextPage,
    fetchNextPage,
    refetch,
  } = useInfiniteQuery<MyTaskPagedList>({
    queryKey: ['pda-my-tasks'],
    enabled: viewMode === 'order',
    staleTime: 0,
    initialPageParam: 1,
    queryFn: async ({ pageParam }) => {
      const res = await getMyTasksApi({ page: Number(pageParam), pageSize: MY_TASKS_PAGE_SIZE }) as MyTaskPagedList | MyTask[] | null | undefined
      if (Array.isArray(res)) {
        return { list: res, total: res.length, page: 1, pageSize: res.length || MY_TASKS_PAGE_SIZE }
      }
      return res ?? { list: [], total: 0, page: Number(pageParam), pageSize: MY_TASKS_PAGE_SIZE }
    },
    getNextPageParam: (lastPage, allPages) => {
      const total = Number(lastPage?.total ?? 0)
      const loaded = allPages.reduce((sum, p) => sum + (p?.list?.length ?? 0), 0)
      const lastLen = lastPage?.list?.length ?? 0
      if (lastLen === 0 || loaded >= total) return undefined
      return allPages.length + 1
    },
    // 按当前视图与在线态按需轮询，避免离线空转与 sku 视图并发双轮询
    refetchInterval: isOnline && viewMode === 'order' ? 10_000 : false,
    // 重进列表（keep-alive 下组件仍在挂载）必须立刻取一次最新状态，
    // 否则会出现「商品列表还显示已完成任务、订单列表已经没有」的自相矛盾
    //（2026-09-17 验收 ISSUE-001 / ISSUE-017）。
    refetchOnMount: 'always',
    ...pdaWorkRead,
    retry: 1,
  })
  const tasks = useMemo(() => {
    const seen = new Set<number>()
    const out: MyTask[] = []
    for (const page of data?.pages ?? []) {
      for (const item of page?.list ?? []) {
        if (seen.has(item.id)) continue
        seen.add(item.id)
        out.push(item)
      }
    }
    return out
  }, [data?.pages])
  const tasksTotal = useMemo(() => {
    const serverTotal = data?.pages?.[0]?.total
    if (typeof serverTotal === 'number' && Number.isFinite(serverTotal) && serverTotal >= tasks.length) {
      return serverTotal
    }
    return tasks.length
  }, [data?.pages, tasks.length])
  const orderInitialError = isError && tasks.length === 0
  const orderNextPageError = isFetchNextPageError && tasks.length > 0
  const orderRefetchError = isError && !isFetchNextPageError && tasks.length > 0

  const { data: skuData, isLoading: skuLoading, isFetching: skuFetching, isError: skuError } = useQuery({
    queryKey: ['pda-my-task-sku-summary'],
    queryFn: () => getMyTaskSkuSummaryApi().then(r => r ?? []),
    enabled: viewMode === 'sku',
    staleTime: 0,
    refetchInterval: isOnline && viewMode === 'sku' ? 10_000 : false,
    refetchOnMount: 'always',
    ...pdaWorkRead,
    retry: 1,
  })
  const skuList = (skuData ?? []).filter(s => Math.max(0, Math.round((s.totalRequired - s.totalPicked) * 100) / 100) > 0)

  // 「刷新」必须同时刷新订单列表与商品汇总：只刷一个就会出现两个视图数据打架
  //（2026-09-17 验收 ISSUE-001）。
  const refreshAll = async () => {
    await Promise.all([
      refetch(),
      qc.invalidateQueries({ queryKey: ['pda-my-task-sku-summary'] }),
    ])
  }

  // ── 开始/继续拣货 ──────────────────────────────────────────────────────────
  const startMut = useMutation({
    mutationFn: (id: number) => startPickingApi(id),
    onSuccess: (_, id) => {
      qc.invalidateQueries({ queryKey: ['pda-my-tasks'] })
      navigate(`/pda/task/${id}`)
    },
    onError: (error) => { err(formatPdaActionError(error, '启动拣货失败，请重试')); setStartingId(null) },
  })

  function handleTaskStart(t: Pick<MyTask, 'id' | 'status'>) {
    if (startMut.isPending || (startingId !== null && startingId !== t.id)) return
    if (t.status !== 1 && t.status !== 2) {
      setStartingId(null)
      err('任务状态已变化，请刷新后重试')
      void refreshAll()
      return
    }
    setStartingId(t.id)
    // status=1（待分配）自动调用 startPicking 切换到备货中
    // status=2（备货中）直接跳转
    if (!canPick || t.status === 2) navigate(`/pda/task/${t.id}`)
    else startMut.mutate(t.id)
  }

  const loadingView = viewMode === 'sku' ? skuLoading : isLoading
  const refreshingView = viewMode === 'sku' ? skuFetching : isFetching && !isFetchingNextPage

  // ── 渲染 ──────────────────────────────────────────────────────────────────
  return (
    <div className="min-h-screen bg-background">
      <PdaHeader title={canPick ? '拣货任务' : '拣货进度'}
        onBack={() => navigate('/pda')}
        right={<PdaRefreshButton loading={refreshingView} onRefresh={() => refreshAll()} />}
      />
      <PdaFlash flash={flash} />

      {/* 视图切换 */}
      <div className="px-4 pt-3 pb-2 max-w-md mx-auto">
        <PdaSegmentedControl
          value={viewMode}
          onChange={setViewMode}
          ariaLabel="拣货任务视图"
          options={[
            { value: 'sku', label: '商品列表' },
            { value: 'order', label: '订单列表' },
          ]}
        />
      </div>

      <div className="max-w-md mx-auto px-4 pt-1 pb-[max(1.5rem,var(--pda-padding-bottom,0px))] space-y-3">
        {!loadingView
          && !(viewMode === 'sku' ? skuError : orderInitialError)
          && (viewMode === 'sku' ? skuList.length > 0 : tasks.length > 0) && (
          <p className="text-xs text-muted-foreground tabular-nums">
            {viewMode === 'sku'
              ? `${skuList.length} 个 SKU`
              : hasNextPage
                ? `已显示 ${tasks.length} / 共 ${tasksTotal} 个任务`
                : `${tasksTotal} 个任务`}
          </p>
        )}

        {/* 加载中 */}
        {loadingView && <PdaListSkeleton />}

        {/* 加载失败 */}
        {(viewMode === 'sku' ? skuError : orderInitialError) && (
          <PdaQueryError onRetry={() => { void refreshAll() }} />
        )}

        {/* SKU 视图 */}
        {viewMode === 'sku' && !skuLoading && !skuError && (
          skuList.length === 0
            ? <PdaEmptyCard icon={<Package className="h-12 w-12 text-muted-foreground" />} title="暂无待拣商品" description="订单确认后会自动显示在这里" />
            : <div className="flex flex-col gap-3">
                {skuList.map(sku => (
                  <SkuCard
                    key={`${sku.productId}|${sku.productCode}|${sku.productName}|${sku.unit}|${sku.articleNumber ?? ''}|${sku.spec ?? ''}|${sku.color ?? ''}`}
                    sku={sku}
                    canPick={canPick}
                    onSelect={(productId) => navigate(`/pda/picking/sku/${productId}`)}
                  />
                ))}
              </div>
        )}

        {/* 订单视图 */}
        {viewMode === 'order' && !isLoading && !orderInitialError && (
          tasks.length === 0
            ? <PdaEmptyCard icon={<ClipboardList className="h-12 w-12 text-muted-foreground" />} title="暂无拣货任务" description="订单确认后会自动显示在这里" />
            : (
              <>
                {orderRefetchError && (
                  <div role="alert" className="rounded-2xl border border-destructive/35 bg-destructive/10 px-3.5 py-3 flex items-center justify-between gap-3 text-xs text-destructive-ink">
                    <span className="min-w-0">刷新失败，已保留当前 {tasks.length} 个任务</span>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={isFetching && !isFetchingNextPage}
                      onClick={() => { void refreshAll() }}
                    >
                      {isFetching && !isFetchingNextPage ? '刷新中…' : '重新刷新'}
                    </Button>
                  </div>
                )}
                {tasks.map(t => (
                  <TaskCard
                    canPick={canPick}
                    key={t.id}
                    task={t}
                    onStart={() => handleTaskStart(t)}
                    starting={startingId !== null && (startingId === t.id || startMut.isPending)}
                  />
                ))}
                {orderNextPageError && (
                  <div role="alert" className="rounded-2xl border border-destructive/35 bg-destructive/10 px-3.5 py-3 flex items-center justify-between gap-3 text-xs text-destructive-ink">
                    <span className="min-w-0">下一页加载失败，已保留当前 {tasks.length} 个任务</span>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={isFetchingNextPage}
                      onClick={() => { void fetchNextPage() }}
                    >
                      {isFetchingNextPage ? '加载中…' : '重试下一页'}
                    </Button>
                  </div>
                )}
                {!orderNextPageError && hasNextPage && (
                  <Button
                    type="button"
                    variant="outline"
                    size="pda"
                    className="w-full"
                    disabled={isFetchingNextPage}
                    onClick={() => { void fetchNextPage() }}
                  >
                    {isFetchingNextPage ? '加载中…' : `加载更多（已显示 ${tasks.length} / 共 ${tasksTotal}）`}
                  </Button>
                )}
              </>
            )
        )}
      </div>
    </div>
  )
}
