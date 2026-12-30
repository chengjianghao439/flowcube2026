import { useEffect, useSyncExternalStore } from 'react'
import { useQuery, useQueryClient, type QueryClient, type QueryKey } from '@tanstack/react-query'
import { ApiClientError } from '@/api/client'
import { PERMISSIONS } from '@/lib/permission-codes'
import { hasPermission } from '@/lib/permissions'
import { saleEntryEpoch, subscribeSaleEntry } from '@/lib/saleEntryOwner'
import { useAuthStore } from '@/store/authStore'

function accessDenied(error: unknown) {
  return error instanceof ApiClientError && (error.status === 401 || error.status === 403)
}

const accessChanged = new Error('报表访问权限已变化，请确认权限后重试。')
const lastDenial = new WeakMap<QueryClient, symbol>()

/** 只处理共用 REPORT_VIEW 的经营报表。普通网络错误仍由各页保留数据并警示。 */
export function useReportQuery<T>({ queryKey, queryFn, enabled, fresh = false }: {
  queryKey: QueryKey
  queryFn: (signal?: AbortSignal) => Promise<T>
  enabled: boolean
  /** 涉及确认操作时重新读取，停止观察就取消本次读取。 */
  fresh?: boolean
}) {
  const client = useQueryClient()
  const owner = useSyncExternalStore(subscribeSaleEntry, saleEntryEpoch)
  const revoked = useAuthStore(s => !!s.user && !hasPermission(s.user.permissions, PERMISSIONS.REPORT_VIEW, s.user.roleId))
  const key = [...queryKey, owner]

  useEffect(() => {
    client.removeQueries({ predicate: q => q.meta?.reportOwner != null && q.meta.reportOwner !== owner })
  }, [client, owner])

  function clearDenied(error: unknown, source?: QueryKey) {
    if (!accessDenied(error) || owner !== saleEntryEpoch()) return
    lastDenial.set(client, Symbol())
    const cache = client.getQueryCache()
    const current = source && cache.find({ queryKey: source })
    // 首次加载没有旧值，中止后也要保留明确的失败和重试入口。
    const affected = new Set(cache.findAll({
      predicate: q => q.meta?.reportOwner === owner && (q.state.data != null || q.state.fetchStatus !== 'idle'),
    }))
    // 先中止同时发出的其他报表请求，防止迟到的旧结果写回。当前请求保留真实错误供重试。
    void client.cancelQueries({ predicate: q => affected.has(q) && q !== current })
    // setQueryData(undefined) 不会替换旧值。null 表示明确拒绝，重新授权后仍需重新获取。
    client.setQueriesData({ predicate: q => affected.has(q) }, () => null, { updatedAt: 0 })
  }

  // 本机权限可能没变，但服务端已拒绝过本次导出发起时的权限。恢复后也须重新导出。
  function captureAccess() {
    const denial = lastDenial.get(client)
    return () => !revoked && owner === saleEntryEpoch() && denial === lastDenial.get(client)
  }

  const retry = client.getDefaultOptions().queries?.retry ?? 3
  const query = useQuery<T | null>({
    queryKey: key,
    meta: { reportOwner: owner },
    ...(fresh ? { staleTime: 0, gcTime: 0, refetchOnMount: 'always' as const } : {}),
    enabled: enabled && !revoked,
    retry: (count, error) => {
      if (fresh || accessDenied(error) || error === accessChanged) return false
      if (typeof retry === 'function') return retry(count, error)
      return typeof retry === 'boolean' ? retry : count < retry
    },
    queryFn: async context => {
      if (revoked || owner !== saleEntryEpoch()) throw accessChanged
      try {
        return await (fresh ? queryFn(context.signal) : queryFn())
      } catch (error) {
        // 普通报表仅在处理失败时访问 signal，避免短暂退订引起重复请求。
        if (!context.signal.aborted) clearDenied(error, key)
        throw error
      }
    },
  })

  const hidden = revoked || query.data === null
  return {
    queryKey: key,
    dataUpdatedAt: query.dataUpdatedAt,
    isPaused: query.isPaused,
    data: hidden ? undefined : query.data,
    error: query.error ?? (hidden ? accessChanged : null),
    isError: query.isError || hidden,
    isLoading: query.isLoading,
    isFetching: query.isFetching,
    refetch: query.refetch,
    clearDenied,
    captureAccess,
    revoked,
    owner,
  }
}
