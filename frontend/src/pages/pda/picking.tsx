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
import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { getMyTasksApi, getMyTaskSkuSummaryApi, startPickingApi } from '@/api/warehouse-tasks'
import type { MyTask, PdaTaskSkuSummary } from '@/api/warehouse-tasks'
import PdaFlash from '@/components/pda/PdaFlash'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import { formatPdaActionError } from '@/utils/displayFormatters'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { WT_PRIORITY_TONE, WT_STATUS_TONE } from '@/constants/warehouseTaskStatus'
import PdaHeader, { PdaRefreshButton } from '@/components/pda/PdaHeader'
import PdaCard from '@/components/pda/PdaCard'
import PdaTaskListCard from '@/components/pda/PdaTaskListCard'
import PdaSegmentedControl from '@/components/pda/PdaSegmentedControl'
import { PdaEmptyCard, PdaListSkeleton, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { qty as formatQty } from '@/lib/format'
import { roundQuantity } from '@/lib/qtyStep'

// ─── 订单卡片 ─────────────────────────────────────────────────────────────────

function TaskCard({ task, onStart, starting }: { task: MyTask; onStart: () => void; starting: boolean }) {
  const pct = task.totalRequired > 0 ? Math.min(100, Math.round(task.totalPicked / task.totalRequired * 100)) : 0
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
      actionLabel={starting ? '处理中…' : '开始拣货 →'}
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

function SkuCard({ sku, onSelect }: {
  sku: PdaTaskSkuSummary
  onSelect: (productId: number) => void
}) {
  const pct = sku.totalRequired > 0 ? Math.min(100, Math.round(sku.totalPicked / sku.totalRequired * 100)) : 0
  const remaining = Math.max(0, Math.round((sku.totalRequired - sku.totalPicked) * 100) / 100)
  const done = remaining === 0
  return (
    <PdaCard done={done} className="text-left">
      <button
        type="button"
        className="block w-full rounded-xl text-left active:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-label={`进入 ${sku.productCode} 按商品拣货`}
        disabled={sku.taskIds.length === 0}
        onClick={() => onSelect(sku.productId)}
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <PdaProductIdentity code={sku.productCode} name={sku.productName} view="overview" />
          </div>
          <div className="flex shrink-0 flex-col items-end gap-1">
            <span className={`rounded-md px-2 py-1 text-right text-xs font-semibold tabular-nums ${done ? 'bg-success/10 text-success-ink' : 'bg-primary/10 text-primary'}`}>
              {done ? '已拣齐' : <>还需拣 {formatQty(remaining)} {sku.unit}</>}
            </span>
            {(sku.hasUrgent || (sku.taskOptions ?? []).some(t => t.priority === 1)) && !done && (
              <SoftStatusLabel label="加急" tone="danger" />
            )}
          </div>
        </div>
        {(sku.spec || sku.color || sku.articleNumber) && (
          <div className="mt-2 space-y-0.5 text-xs leading-5 text-muted-foreground">
            {sku.spec && <p className="whitespace-normal [overflow-wrap:anywhere]">型号：{sku.spec}</p>}
            {sku.color && <p className="whitespace-normal [overflow-wrap:anywhere]">颜色：{sku.color}</p>}
            {sku.articleNumber && <p className="whitespace-normal [overflow-wrap:anywhere]">供应商型号：{sku.articleNumber}</p>}
          </div>
        )}
        <div className="mt-2 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs">
          <span className="tabular-nums text-foreground">已拣 {formatQty(sku.totalPicked)} / 共需 {formatQty(sku.totalRequired)} {sku.unit}</span>
          <span className="shrink-0 tabular-nums text-muted-foreground">涉及 {sku.orderCount} 单</span>
        </div>
        <div className="mt-2 h-1.5 rounded-full bg-muted">
          <div className={`h-1.5 rounded-full transition-all motion-reduce:transition-none ${done ? 'bg-success' : 'bg-primary'}`}
            style={{ width: `${pct}%` }} />
        </div>
        <p className="mt-2 text-right text-xs font-medium text-primary">
          {sku.taskIds.length === 0 ? '暂无关联任务' : '按商品拣货 →'}
        </p>
      </button>
    </PdaCard>
  )
}

// ─── 主组件 ───────────────────────────────────────────────────────────────────

export default function PdaPickingPage() {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const [startingId, setStartingId] = useState<number | null>(null)
  const [viewMode, setViewMode] = useState<'sku' | 'order'>('sku')
  const { flash, err } = usePdaFeedback()
  const isOnline = useNetworkStatus() === 'online'

  // ── 任务列表 ────────────────────────────────────────────────────────────────
  const { data, isLoading, isFetching, isError, refetch } = useQuery({
    queryKey: ['pda-my-tasks'],
    queryFn: () => getMyTasksApi().then(r => r ?? []),
    // 按当前视图与在线态按需轮询，避免离线空转与 sku 视图并发双轮询
    refetchInterval: isOnline && viewMode === 'order' ? 30_000 : false,
    // 重进列表（keep-alive 下组件仍在挂载）必须立刻取一次最新状态，
    // 否则会出现「商品列表还显示已完成任务、订单列表已经没有」的自相矛盾
    //（2026-09-17 验收 ISSUE-001 / ISSUE-017）。
    refetchOnMount: 'always',
    retry: 1,
  })
  const tasks = data ?? []

  const { data: skuData, isLoading: skuLoading, isFetching: skuFetching, isError: skuError } = useQuery({
    queryKey: ['pda-my-task-sku-summary'],
    queryFn: () => getMyTaskSkuSummaryApi().then(r => r ?? []),
    enabled: viewMode === 'sku',
    refetchInterval: isOnline && viewMode === 'sku' ? 30_000 : false,
    refetchOnMount: 'always',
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
    if (t.status === 2) navigate(`/pda/task/${t.id}`)
    else startMut.mutate(t.id)
  }

  // ── 渲染 ──────────────────────────────────────────────────────────────────
  return (
    <div className="min-h-screen bg-background">
      <PdaHeader title="拣货任务"
        onBack={() => navigate('/pda')}
        right={<PdaRefreshButton loading={isFetching || skuFetching} onRefresh={() => refreshAll()} />}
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
        {!isLoading && !(viewMode === 'sku' && skuLoading) && !isError && !(viewMode === 'sku' && skuError)
          && (viewMode === 'sku' ? skuList.length > 0 : tasks.length > 0) && (
          <p className="text-xs text-muted-foreground tabular-nums">
            {viewMode === 'sku' ? `${skuList.length} 个 SKU` : `${tasks.length} 个任务`}
          </p>
        )}

        {/* 加载中 */}
        {(isLoading || (viewMode === 'sku' && skuLoading)) && <PdaListSkeleton />}

        {/* 加载失败 */}
        {(isError || (viewMode === 'sku' && skuError)) && (
          <PdaQueryError onRetry={() => { void refreshAll() }} />
        )}

        {/* SKU 视图 */}
        {viewMode === 'sku' && !isLoading && !skuLoading && !isError && !skuError && (
          skuList.length === 0
            ? <PdaEmptyCard icon={<Package className="h-12 w-12 text-muted-foreground" />} title="暂无待拣商品" description="订单确认后会自动显示在这里" />
            : <div className="flex flex-col gap-3">
                {skuList.map(sku => (
                  <SkuCard
                    key={`${sku.productId}|${sku.productCode}|${sku.productName}|${sku.unit}|${sku.articleNumber ?? ''}|${sku.spec ?? ''}|${sku.color ?? ''}`}
                    sku={sku}
                    onSelect={(productId) => navigate(`/pda/picking/sku/${productId}`)}
                  />
                ))}
              </div>
        )}

        {/* 订单视图 */}
        {viewMode === 'order' && !isLoading && !isError && (
          tasks.length === 0
            ? <PdaEmptyCard icon={<ClipboardList className="h-12 w-12 text-muted-foreground" />} title="暂无拣货任务" description="订单确认后会自动显示在这里" />
            : tasks.map(t => (
                <TaskCard
                  key={t.id}
                  task={t}
                  onStart={() => handleTaskStart(t)}
                  starting={startingId !== null && (startingId === t.id || startMut.isPending)}
                />
              ))
        )}
      </div>
    </div>
  )
}
