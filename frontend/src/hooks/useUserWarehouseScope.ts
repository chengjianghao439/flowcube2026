import { onlineManager, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { payloadClient as client } from '@/api/client'
import { matchesScopeReceipt, parseWarehouseReview, type ScopeChange, type WarehouseReview } from '@/lib/userWarehouseReview'
import { useOperatorReadScope } from './useOperatorReadScope'

const key = (id: number | null, owner: string) => ['user-warehouse-scope', id, owner] as const

export function useUserWarehouseScope(userId: number | null, enabled: boolean) {
  const owner = useOperatorReadScope()
  return useQuery({
    queryKey: key(userId, owner.key),
    queryFn: async ({ signal }) => parseWarehouseReview(await client.get(`/users/${userId}/warehouse-scope`, {
      ...owner.config, signal, params: { review: 1 }, skipGlobalError: true,
    }), userId!),
    retry: false, gcTime: 0, refetchOnMount: 'always',
    enabled: enabled && !!userId,
  })
}

export function useSaveUserWarehouseScope(userId: number | null) {
  const qc = useQueryClient()
  const owner = useOperatorReadScope()
  const queryKey = key(userId, owner.key)
  return useMutation({
    retry: false, networkMode: 'always', gcTime: 0,
    mutationFn: async (change: ScopeChange) => {
      const source = qc.getQueryState<WarehouseReview>(queryKey)
      if (!userId || !owner.isCurrent() || !change.reviewVersion || source?.status !== 'success'
        || source.fetchStatus !== 'idle' || source.data?.reviewVersion !== change.reviewVersion
        || source.data.isAdmin || (change.unrestricted && !source.data.canGrantAll)) {
        throw Error('账号或仓库范围已变更，请重新读取。')
      }
      if (!onlineManager.isOnline()) throw Error('网络不可用，请恢复连接后重新核对。')
      const result = await client.put(`/users/${userId}/warehouse-scope`, change, {
        ...owner.config, skipGlobalError: true, automaticReplay: false,
      })
      if (!matchesScopeReceipt(result, userId, change)) throw Error('未能确认保存结果，请核对最新范围。')
    },
    onError: () => {
      if (owner.isCurrent()) return qc.invalidateQueries({ queryKey, exact: true })
    },
    onSuccess: () => {
      if (owner.isCurrent()) return qc.invalidateQueries({ queryKey, exact: true, refetchType: 'none' })
    },
  })
}
