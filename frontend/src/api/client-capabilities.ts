import { useSyncExternalStore } from 'react'
import { queryOptions, useQuery, useQueryClient } from '@tanstack/react-query'
import type { ClientCapabilities } from '@/generated/device-contracts'
import { useAuthStore } from '@/store/authStore'
import { queryClient } from '@/lib/queryClient'
import { getApiClientBaseRevision, getApiClientBaseURL, subscribeApiClientBaseURL } from './clientBase'
import { payloadClient } from './client'

type Feature = Exclude<keyof ClientCapabilities, 'schemaVersion'>

// 生成类型约束解码后的结果。网络响应可能来自其他版本，必须逐项确认。
export function decodeCapabilities(value: unknown): ClientCapabilities | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const data = value as Record<string, unknown>
  if (data.schemaVersion !== 1) return null
  return {
    schemaVersion: 1,
    sharedPdaWarehouse: data.sharedPdaWarehouse === true,
    disabledPdaDelete: data.disabledPdaDelete === true,
    printerAreas: data.printerAreas === true,
  }
}

function owner() {
  const { user, sessionGeneration } = useAuthStore.getState()
  return [getApiClientBaseURL(), getApiClientBaseRevision(), user?.id, sessionGeneration] as const
}

function temporary(error: unknown) {
  const { status, code } = error as { status?: number; code?: string }
  return (status != null && status >= 500) || code === 'REQUEST_TIMEOUT' || code === 'NETWORK_ERROR'
}

function capabilityOptions(scope: ReturnType<typeof owner>) {
  const [baseURL, revision, userId, generation] = scope
  return queryOptions<{ legacy: boolean; features: ClientCapabilities | null }>({
    queryKey: ['client-capabilities', ...scope] as const,
    staleTime: 30_000,
    gcTime: 60_000,
    networkMode: 'always',
    retry: (failures, error) => failures < 1 && temporary(error),
    retryDelay: 400,
    refetchInterval: query => query.state.error && temporary(query.state.error) ? 30_000 : false,
    queryFn: async ({ signal }) => {
      const auth = useAuthStore.getState()
      if (!auth.token || userId == null || auth.user?.id !== userId) throw Error('登录状态已改变')
      try {
        const data = await payloadClient.get<unknown>('/system/client-capabilities', {
          baseURL, signal, listMode: 'summary', timeout: 5000, skipGlobalError: true,
          _apiBaseRevision: revision, _authSessionGeneration: generation, _erpApiFallbackTried: true,
        })
        return { legacy: false, features: decodeCapabilities(data) }
      } catch (error) {
        if ((error as { status?: number }).status === 404) return { legacy: true, features: null }
        throw error
      }
    },
  })
}

/** 服务器声明只用于选择协议，不能代替当前登录、岗位和仓库权限。 */
export function useClientCapabilities() {
  const cache = useQueryClient()
  const revision = useSyncExternalStore(subscribeApiClientBaseURL, getApiClientBaseRevision, getApiClientBaseRevision)
  const userId = useAuthStore(s => s.user?.id)
  const generation = useAuthStore(s => s.sessionGeneration)
  const hasToken = useAuthStore(s => !!s.token)
  const scope = [getApiClientBaseURL(), revision, userId, generation] as const
  const options = capabilityOptions(scope)
  // 在渲染期订阅状态和结果，只在点击回调里读取会漏掉一次成功的后台刷新。
  const { isSuccess, data, error, refetch } = useQuery({ ...options, enabled: hasToken && userId != null })
  const ownerKey = JSON.stringify(scope)
  const isCurrent = () => JSON.stringify(owner()) === ownerKey
  function current() {
    if (!isSuccess || !isCurrent() || !useAuthStore.getState().token) return
    // 按下保存时再读一次，避免旧对话框在撤回声明或刷新失败后沿用原值。
    const state = cache.getQueryState(options.queryKey)
    if (state?.status === 'success' && state.data === data) return data
  }
  async function confirm(feature: Feature | 'legacy') {
    const previous = current()
    const enabled = feature === 'legacy' ? previous?.legacy : previous?.features?.[feature]
    if (!enabled) return false
    try {
      // 列表可以复用短时缓存。点击保存时服务可能已经换版，必须重查且不能中途切换协议。
      const latest = await cache.fetchQuery({ ...options, staleTime: 0 })
      return isCurrent() && !!useAuthStore.getState().token
        && (feature === 'legacy' ? latest.legacy : latest.features?.[feature] === true)
    } catch { return false }
  }
  return {
    ownerKey, isCurrent, confirm, error, refetch,
    isLegacy: () => current()?.legacy === true,
    supports: (name: Feature) => current()?.features?.[name] === true,
  }
}

/** 只在已登录且显式选仓时协商。固定仓的首次换票和续期不依赖新接口。 */
export async function supportsWarehouseSelection() {
  if (!useAuthStore.getState().token || !useAuthStore.getState().user) return false
  const scope = owner()
  const result = await queryClient.fetchQuery({ ...capabilityOptions(scope), staleTime: 0 })
  return JSON.stringify(scope) === JSON.stringify(owner()) && result.features?.sharedPdaWarehouse === true
}
