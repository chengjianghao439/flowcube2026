/**
 * usePollingReport — 轮询报表 hook
 *
 * 封装报表看板页（warehouse-ops / wave-performance / pda-anomaly）重复的
 * 「激活时才轮询」模式：useActiveWorkspaceTab + refetchInterval。
 * 顺带返回 dataUpdatedAt / refetch，供「上次刷新时间 + 立即刷新」展示。
 */
import { activeWorkRead } from '@/lib/workQueryOptions'
import { useQuery, useQueryClient, type Query, type QueryKey, type UseQueryOptions } from '@tanstack/react-query'
import { useActiveWorkspaceTab } from '@/hooks/useActiveWorkspaceTab'

export function usePollingReport<TData, TError = unknown>({
  queryKey,
  queryFn,
  intervalMs = 60_000,
  stopOnForbidden = false,
  ...rest
}: {
  queryKey: QueryKey
  queryFn: () => Promise<TData>
  intervalMs?: number
  stopOnForbidden?: boolean
} & Omit<UseQueryOptions<TData, TError>, 'queryKey' | 'queryFn' | 'refetchInterval' | 'enabled'>) {
  const isActiveTab = useActiveWorkspaceTab()
  const client = useQueryClient()
  const denied = (error: TError | null) =>
    stopOnForbidden && (error as { status?: number } | null)?.status === 403
  const canRead = (q: Query<TData, TError>) => isActiveTab && !denied(q.state.error)
  // 查询进入错误状态前会先执行重试。403 直接停下，其他错误沿用调用方和客户端的配置。
  const retry = (count: number, error: TError) => {
    if (denied(error)) return false
    const policy = client.defaultQueryOptions<TData, TError>({ queryKey, ...rest }).retry ?? 3
    if (typeof policy === 'function') return policy(count, error)
    return typeof policy === 'boolean' ? policy : count < policy
  }
  const query = useQuery<TData, TError>({
    queryKey,
    queryFn,
    ...activeWorkRead,
    enabled: canRead,
    refetchInterval: q => canRead(q) ? intervalMs : false,
    ...rest,
    ...(stopOnForbidden ? { retry } : {}),
  })
  return {
    ...query,
    isActiveTab,
    /** 上次成功刷新时间（Date），供「上次刷新」展示 */
    updatedAtLabel: query.dataUpdatedAt ? new Date(query.dataUpdatedAt) : undefined,
  }
}
