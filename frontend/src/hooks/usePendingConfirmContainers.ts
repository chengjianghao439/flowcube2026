import { useMemo } from 'react'
import { useInfiniteQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query'
import { getPendingConfirmContainersPagedApi, type PendingConfirmContainerPage } from '@/api/inventory'
import { combinePendingPages, PendingListError } from '@/api/pendingLabelPages'
import { plasticReadContext, plasticRequestConfig } from './usePdaPlasticReadGuard'

function combine(data: InfiniteData<PendingConfirmContainerPage>) {
  return combinePendingPages(data.pages)
}

function currentIssue(error: Error | null) {
  const status = (error as { status?: number } | null)?.status
  if (status === 401 || status === 403) return new PendingListError('denied')
  if (error instanceof PendingListError) return error
  return null
}

export function usePendingConfirmContainers(context: string, enabled: boolean) {
  const qc = useQueryClient()
  const queryKey = ['pda-pending-confirm-containers', context]
  const query = useInfiniteQuery({
    queryKey,
    initialPageParam: 1,
    queryFn: ({ pageParam, signal }) => {
      const config = plasticRequestConfig()
      if (context !== plasticReadContext() || !config._pdaWarehouseId) throw new PendingListError('warehouse')
      return getPendingConfirmContainersPagedApi({ page: pageParam, pageSize: 100 }, { ...config, signal })
    },
    getNextPageParam: page => page.page * page.pageSize < page.total ? page.page + 1 : undefined,
    select: combine,
    // 被拒后只允许主动重置并重读第一页。后台失效通知不能用后来的网络错误覆盖权限拒绝。
    enabled: state => enabled && !currentIssue(state.state.error),
    retry: false,
    staleTime: 0,
    gcTime: 0,
    refetchOnMount: 'always',
  })

  // 权限拒绝、混仓和版本变化不能降级为断网。重试丢弃旧页，防止 403 后离线又露出旧清单。
  const issue = currentIssue(query.error)
  const data = issue ? undefined : query.data
  const labels = useMemo(() => {
    const rows = data?.list ?? []
    return {
      items: rows.map(c => ({
        containerId: c.containerId,
        productId: c.productId,
        barcode: c.barcode,
        qty: c.qty,
        unit: c.unit,
        productName: c.productName,
        locationCode: c.locationCode,
        label: c.containerKind === 'plastic_box' ? '新散件盒'
          : c.sourceRefType === 'container_split_remainder' ? '原箱余量新码' : '新整件/小箱',
        isRemainder: c.sourceRefType === 'container_split_remainder',
      })),
      jobs: rows.flatMap(c => c.latestPrintStatus === 4 && c.latestPrintJobId != null ? [c.latestPrintJobId] : []),
      failures: rows.filter(c => c.latestPrintStatus === 3).map(c => c.barcode),
    }
  }, [data])
  const initialError = query.isError && !labels.items.length
  const more = !!data && query.hasNextPage
  return {
    ...labels,
    total: data?.total ?? 0,
    awaiting: data?.awaitingPrintTotal,
    limited: !!data?.legacyLimited,
    issue, initialError, more,
    loading: query.isLoading,
    fetching: query.isFetching,
    fetchingNext: query.isFetchingNextPage,
    nextError: !initialError && query.isFetchNextPageError,
    refreshError: !initialError && query.isError && !query.isFetchNextPageError,
    refresh: () => issue ? qc.resetQueries({ queryKey, exact: true }) : query.refetch({ cancelRefetch: false }),
    next: () => query.fetchNextPage({ cancelRefetch: false }),
  }
}

export type PendingConfirmList = ReturnType<typeof usePendingConfirmContainers>
