import { useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { getApiClientBaseRevision } from '@/api/clientBase'
import {
  getDeviceBindingGeneration, getDeviceBindingSnapshot, getDeviceSession,
  getLastKnownDeviceWarehouseId, subscribeDeviceBinding,
} from '@/lib/pdaDeviceBinding'
import { splitEndpoint, splitOwnerEpoch, splitServerEpoch, subscribeSplitRecovery } from '@/lib/pdaSplitRecovery'
import { useAuthStore } from '@/store/authStore'

export function plasticWarehouseId() {
  const session = getDeviceSession()
  return (session ? session.warehouseId : getLastKnownDeviceWarehouseId()) ?? null
}

export function plasticReadContext(includeServerEpoch = true) {
  const a = useAuthStore.getState()
  return JSON.stringify([
    a.user?.id, a.sessionGeneration, splitOwnerEpoch(), includeServerEpoch ? splitServerEpoch() : null, splitEndpoint(),
    getDeviceBindingGeneration(), plasticWarehouseId(),
  ])
}

export function plasticRequestConfig() {
  const warehouseId = plasticWarehouseId()
  return {
    baseURL: splitEndpoint(),
    _erpApiFallbackTried: true,
    _apiBaseRevision: getApiClientBaseRevision(),
    _authSessionGeneration: useAuthStore.getState().sessionGeneration,
    _pdaBindingGeneration: getDeviceBindingGeneration(),
    _hasPdaWarehouseSnapshot: warehouseId != null,
    _pdaWarehouseId: warehouseId,
    skipGlobalError: true,
  }
}

export function usePlasticReadContext() {
  useSyncExternalStore(subscribeDeviceBinding, getDeviceBindingSnapshot)
  useSyncExternalStore(subscribeSplitRecovery, splitServerEpoch)
  useAuthStore(s => s.user)
  useAuthStore(s => s.sessionGeneration)
  return plasticReadContext()
}

/** 隐藏、切仓和重新登录后，旧扫码回调及其读取结果均不能进入新作业。 */
export function usePdaPlasticReadGuard(active: boolean) {
  const contextKey = usePlasticReadContext()
  const view = useMemo(() => ({ active, contextKey }), [active, contextKey])
  const visible = useRef<typeof view | null>(null)
  useLayoutEffect(() => {
    visible.current = view
    return () => { visible.current = null }
  }, [view])
  return () => ({
    contextKey,
    current: () => active && visible.current === view && plasticReadContext() === contextKey,
    config: plasticRequestConfig(),
  })
}
