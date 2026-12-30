import { useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { useQuery, type UseQueryOptions } from '@tanstack/react-query'
import type { AxiosRequestConfig } from 'axios'
import { getApiClientBaseRevision, subscribeApiClientBaseURL } from '@/api/clientBase'
import { useAuthStore } from '@/store/authStore'
import {
  getDeviceBindingGeneration, getDeviceSession, getLastKnownDeviceWarehouseId, subscribeDeviceBinding,
} from '@/lib/pdaDeviceBinding'
import type { User } from '@/types'

// 只记录有效权限变化。头像、展示名、普通续票与权限排序变化都不丢弃正在核实的数量。
const access = (user: User | null) => JSON.stringify([
  user?.id, user?.roleId, user?.roleCode, Array.isArray(user?.permissions) ? [...user.permissions].sort() : null,
])
let accessRevision = 0
useAuthStore.subscribe((next, prev) => {
  if (next.user !== prev.user && access(next.user) !== access(prev.user)) accessRevision++
})

function workWarehouse() {
  const device = getDeviceSession()
  return (device ? device.warehouseId : getLastKnownDeviceWarehouseId()) ?? null
}

function workKey() {
  return [
    useAuthStore.getState().sessionGeneration, accessRevision, getApiClientBaseRevision(),
    getDeviceBindingGeneration(), workWarehouse(),
  ].join(':')
}

function subscribe(onChange: () => void) {
  const unsub = [useAuthStore.subscribe(onChange), subscribeDeviceBinding(onChange), subscribeApiClientBaseURL(onChange)]
  return () => { for (const stop of unsub) stop() }
}

/** 同编号的单据在不同作业范围下不能共用缓存、草稿或在途反馈。键中不包含凭据。 */
export function usePdaWorkScope() {
  const key = useSyncExternalStore(subscribe, workKey)
  const view = useMemo(() => {
    const warehouseId = workWarehouse()
    return {
      key,
      config: {
        _authSessionGeneration: useAuthStore.getState().sessionGeneration,
        _apiBaseRevision: getApiClientBaseRevision(),
        _erpApiFallbackTried: true,
        _pdaBindingGeneration: getDeviceBindingGeneration(),
        _pdaWarehouseId: warehouseId,
        _hasPdaWarehouseSnapshot: warehouseId != null,
        skipGlobalError: true,
      },
    }
  }, [key])
  const visible = useRef<typeof view | null>(null)
  useLayoutEffect(() => {
    visible.current = view
    return () => { visible.current = null }
  }, [view])
  return { ...view, current: () => visible.current === view && key === workKey() }
}

export type PdaWorkScope = ReturnType<typeof usePdaWorkScope>

export function usePdaWorkQuery<T>(
  scope: PdaWorkScope,
  options: Omit<UseQueryOptions<T>, 'queryFn'> & { queryFn: (config: AxiosRequestConfig) => Promise<T> },
) {
  const cacheKey = [...options.queryKey, scope.key] as const
  const query = useQuery<T>({
    ...options,
    queryKey: cacheKey,
    queryFn: ({ signal }) => {
      if (!scope.current()) throw new Error('作业范围已变更，请重新加载')
      return options.queryFn({ ...scope.config, signal })
    },
  })
  return { cacheKey, query }
}
