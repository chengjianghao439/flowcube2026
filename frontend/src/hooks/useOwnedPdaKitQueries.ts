import { useEffect, useState } from 'react'
import { subscribeApiClientBaseURL } from '@/api/clientBase'
import { readOwnedPdaKitQueries } from '@/lib/kitOperationRecovery'
import { useAuthStore } from '@/store/authStore'

/** 顶栏与核对页按同一账号、服务和记录变更重新读取，读取异常不能当作空列表。 */
export function useOwnedPdaKitQueries() {
  const [snapshot, setSnapshot] = useState(readOwnedPdaKitQueries)
  useEffect(() => {
    const sync = () => setSnapshot(readOwnedPdaKitQueries())
    const offAccount = useAuthStore.subscribe((next, previous) => {
      if (next.sessionGeneration !== previous.sessionGeneration || next.user?.id !== previous.user?.id) sync()
    })
    const offEndpoint = subscribeApiClientBaseURL(sync)
    window.addEventListener('flowcube:kit-query-change', sync)
    window.addEventListener('storage', sync)
    return () => {
      offAccount()
      offEndpoint()
      window.removeEventListener('flowcube:kit-query-change', sync)
      window.removeEventListener('storage', sync)
    }
  }, [])
  return snapshot
}
