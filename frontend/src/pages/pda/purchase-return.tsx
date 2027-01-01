import { pdaWorkRead } from '@/hooks/usePdaWorkResume'
import { PdaTaskCount } from '@/components/pda/PdaTaskCount'
/**
 * PDA 采购退货专用队列  /pda/purchase-return
 *
 * 按「待拣货 → 待出库」分阶段展示未完成供应商退货任务，
 * 支持按供应商、退货单号、仓库与任务号筛选，并直接衔接扫码拣货（/pda/task/:id）与逐箱出库（/pda/ship/:id）。
 */
import { progressPercent } from '@/lib/progressPercent'
import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useInfiniteQuery } from '@tanstack/react-query'
import { PackageMinus, Search } from 'lucide-react'
import PdaHeader, { PdaRefreshButton } from '@/components/pda/PdaHeader'
import PdaSegmentedControl from '@/components/pda/PdaSegmentedControl'
import PdaTaskListCard from '@/components/pda/PdaTaskListCard'
import { PdaEmptyCard, PdaListSkeleton, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { Button } from '@/components/ui/button'
import { isComposingKey } from '@/lib/pdaInput'
import { Input } from '@/components/ui/input'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import { usePdaWriteAccess } from '@/hooks/usePdaWriteAccess'
import { PERMISSIONS } from '@/lib/permission-codes'
import { getPurchaseReturnQueueApi, type PurchaseReturnQueueTask } from '@/api/warehouse-tasks'
import { WT_STATUS, WT_STATUS_TONE } from '@/constants/warehouseTaskStatus'
import { formatUnitTotalsSummary } from '@/lib/unitSummary'

type Stage = 'picking' | 'shipping'

const PAGE_SIZE = 100

export default function PdaPurchaseReturnPage() {
  const navigate = useNavigate()
  const canPick = usePdaWriteAccess(PERMISSIONS.WAREHOUSE_TASK_PICK)
  const canShip = usePdaWriteAccess(PERMISSIONS.WAREHOUSE_TASK_SHIP)
  const isOnline = useNetworkStatus() === 'online'
  const [stage, setStage] = useState<Stage>('shipping')
  const [keyword, setKeyword] = useState('')
  const trimmedKeyword = keyword.trim()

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
  } = useInfiniteQuery({
    queryKey: ['pda-purchase-return-queue', stage, trimmedKeyword],
    refetchOnMount: 'always',
    ...pdaWorkRead,
    initialPageParam: 1,
    queryFn: ({ pageParam }) =>
      getPurchaseReturnQueueApi({
        stage,
        keyword: trimmedKeyword || undefined,
        page: pageParam,
        pageSize: PAGE_SIZE,
      }),
    getNextPageParam: (lastPage, allPages) => {
      const total = Number(lastPage?.total ?? 0)
      const loaded = allPages.reduce((sum, p) => sum + (p?.list?.length ?? 0), 0)
      const lastLen = lastPage?.list?.length ?? 0
      if (lastLen === 0 || loaded >= total) return undefined
      return allPages.length + 1
    },
    refetchInterval: isOnline ? 30_000 : false,
  })

  const tasks = useMemo(() => {
    const seen = new Set<number>()
    const out: PurchaseReturnQueueTask[] = []
    for (const page of data?.pages ?? []) {
      for (const task of page?.list ?? []) {
        if (seen.has(task.id)) continue
        seen.add(task.id)
        out.push(task)
      }
    }
    return out
  }, [data?.pages])

  const totalCount = useMemo(() => {
    const serverTotal = data?.pages?.[0]?.total
    if (typeof serverTotal === 'number' && Number.isFinite(serverTotal) && serverTotal >= tasks.length) {
      return serverTotal
    }
    return tasks.length
  }, [data?.pages, tasks.length])

  const initialError = isError && tasks.length === 0
  const nextPageError = isFetchNextPageError && tasks.length > 0
  const refetchError = isError && !isFetchNextPageError && tasks.length > 0

  return (
    <div className="min-h-screen bg-background">
      <PdaHeader
        title="采购退货"
        onBack={() => navigate('/pda')}
        right={
          <PdaRefreshButton
            loading={isFetching && !isFetchingNextPage}
            onRefresh={() => { void refetch() }}
          />
        }
      />

      <div className="max-w-md mx-auto px-4 pt-3 pb-[max(1.5rem,var(--pda-padding-bottom,0px))] space-y-3">
        <PdaSegmentedControl
          value={stage}
          onChange={setStage}
          ariaLabel="采购退货阶段"
          options={[
            { value: 'picking', label: '待拣货' },
            { value: 'shipping', label: '待出库' },
          ]}
        />

        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
          <Input
            value={keyword}
            inputMode="search"
            enterKeyHint="search"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            onKeyDown={e => { if (e.key === 'Enter' && !isComposingKey(e)) e.currentTarget.blur() }}
            onChange={(e) => setKeyword(e.target.value)}
            placeholder="搜供应商 / 退货单号 / 仓库 / 任务号"
            className="h-11 pl-9 text-sm"
            aria-label="筛选采购退货任务"
          />
        </div>

        {!isLoading && !initialError && tasks.length > 0 && (
          <PdaTaskCount label="采购退货" total={totalCount} unit="个任务" shown={hasNextPage ? tasks.length : undefined} />
        )}

        {isLoading && <PdaListSkeleton />}
        {initialError && <PdaQueryError onRetry={() => { void refetch() }} />}

        {!initialError && refetchError && (
          <div role="alert" className="rounded-2xl border border-destructive/35 bg-destructive/10 px-3.5 py-3 flex items-center justify-between gap-3 text-xs text-destructive-ink">
            <span className="min-w-0">刷新失败，已保留当前 {tasks.length} 个任务</span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={isFetching && !isFetchingNextPage}
              onClick={() => { void refetch() }}
            >
              {isFetching && !isFetchingNextPage ? '刷新中…' : '重新刷新'}
            </Button>
          </div>
        )}

        {!isLoading && !initialError && tasks.length === 0 && (
          <PdaEmptyCard
            icon={<PackageMinus className="h-12 w-12 text-muted-foreground" />}
            title={stage === 'picking' ? '暂无待拣采购退货任务' : '暂无待出库采购退货任务'}
            description={
              stage === 'picking'
                ? 'ERP 确认采购退货单后会自动生成待拣任务'
                : '采购退货拣货完成后，待出库任务会显示在这里'
            }
          />
        )}

        {!initialError && tasks.map((task) => {
          const lockedCount = task.lockedBarcodes?.length ?? 0
          const verifiedCount = task.verifiedBarcodes?.length ?? 0
          const unitSummary = formatUnitTotalsSummary(task.unitTotals, task.totalRequired)
          const isPicking = task.status === WT_STATUS.PENDING || task.status === WT_STATUS.PICKING
          const isShipping = task.status === WT_STATUS.SHIPPING
          const actionLabel = (isPicking && !canPick) || (isShipping && !canShip)
            ? '查看进度 →'
            : isPicking
              ? (task.status === WT_STATUS.PICKING ? '继续拣货 →' : '开始拣货 →')
              : isShipping
                ? '查看出库任务 →'
                : '查看详情 →'
          const progressText = isPicking
            ? `${task.itemCount} 种商品 · 已拣 ${task.totalPicked} / ${unitSummary}`
            : isShipping
              ? (lockedCount > 0
                ? `${task.itemCount} 种商品 · ${unitSummary} · 实物已核 ${verifiedCount}/${lockedCount} 箱`
                : `${task.itemCount} 种商品 · ${unitSummary}`)
              : `${task.itemCount} 种商品 · ${unitSummary}`
          const progressValue = isPicking
            ? progressPercent(task.totalPicked, task.totalRequired)
            : isShipping && lockedCount > 0
              ? progressPercent(verifiedCount, lockedCount)
              : 100

          return (
            <PdaTaskListCard
              key={task.id}
              code={task.taskNo}
              title={task.supplierName || task.partyName || '供应商退货'}
              meta={[task.warehouseName, task.returnOrderNo].filter(Boolean).join(' · ')}
              remark={task.remark}
              badges={
                <>
                  {task.priority === 1 && <SoftStatusLabel label="加急" tone="danger" />}
                  {!isShipping && <SoftStatusLabel
                    label={task.statusName}
                    tone={WT_STATUS_TONE[String(task.status) as keyof typeof WT_STATUS_TONE] ?? 'draft'}
                  />}
                </>
              }
              actionLabel={actionLabel}
              progress={{
                summary: progressText,
                pct: progressValue,
                barTone: progressValue >= 100 ? 'success' : 'primary',
              }}
              footerLeft={isShipping && task.shipPhotoCount ? `已拍留证 ${task.shipPhotoCount} 张` : undefined}
              time={task.shippedAt || task.createdAt}
              onClick={() => {
                if (isPicking) navigate(`/pda/task/${task.id}`)
                else navigate(`/pda/ship/${task.id}`)
              }}
            />
          )
        })}

        {!initialError && nextPageError && (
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

        {!initialError && !nextPageError && hasNextPage && (
          <Button
            type="button"
            variant="outline"
            size="pda"
            className="w-full"
            disabled={isFetchingNextPage}
            onClick={() => { void fetchNextPage() }}
          >
            {isFetchingNextPage ? '加载中…' : `加载更多（已显示 ${tasks.length} / 共 ${totalCount}）`}
          </Button>
        )}
      </div>
    </div>
  )
}
