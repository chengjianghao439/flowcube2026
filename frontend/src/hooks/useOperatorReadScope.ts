import { useSyncExternalStore } from 'react'
import { getApiClientBaseRevision, getApiClientBaseURL, subscribeApiClientBaseURL } from '@/api/clientBase'
import { getOperatorAccessRevision } from '@/lib/operatorAccess'
import { useAuthStore } from '@/store/authStore'

function subscribe(listener: () => void) {
  const stopAuth = useAuthStore.subscribe(listener)
  const stopServer = subscribeApiClientBaseURL(listener)
  return () => { stopAuth(); stopServer() }
}

function scopeKey() {
  const { user, sessionGeneration } = useAuthStore.getState()
  return JSON.stringify([sessionGeneration, user?.id, getOperatorAccessRevision(), getApiClientBaseRevision()])
}

/** 单据、输入与反馈按首次操作的登录、权限和服务器隔离，不在缓存键里存储凭据。 */
export function useOperatorReadScope() {
  const key = useSyncExternalStore(subscribe, scopeKey)
  const generation = useAuthStore.getState().sessionGeneration
  const server = getApiClientBaseURL()
  return {
    key, server, generation,
    config: {
      baseURL: server,
      _authSessionGeneration: generation,
      _operatorAccessRevision: getOperatorAccessRevision(),
      _apiBaseRevision: getApiClientBaseRevision(),
      _erpApiFallbackTried: true,
    },
    isCurrent: () => key === scopeKey() && server === getApiClientBaseURL(),
  }
}

export type OperatorReadScope = ReturnType<typeof useOperatorReadScope>
