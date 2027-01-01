import { useEffect, useRef } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { isServerReachable, useNetworkStatus } from './useNetworkStatus'

// 默认五分钟缓存对基础资料有用，无法代表同仓人员刚刚完成的作业。
function resumeWhenAvailable() {
  return (typeof document === 'undefined' || !document.hidden) && isServerReachable() ? 'always' as const : false
}

/** 仅用于同仓作业的只读查询。保持原查询键、启用条件和分页方式。 */
export const pdaWorkRead = {
  // 重试连接已探通服务，但浏览器可能仍未派发 online。允许只读请求先试一次；
  // 不设置全局在线状态，也不恢复暂停中的写入。
  networkMode: 'offlineFirst',
  meta: { pdaWorkRead: true },
  refetchOnWindowFocus: resumeWhenAvailable,
  refetchOnReconnect: resumeWhenAvailable,
} as const

/** Wi-Fi 保持连接而服务暂时不可达时，浏览器不会再发 online 事件。 */
export function usePdaWorkResume() {
  const client = useQueryClient()
  const status = useNetworkStatus()
  const previous = useRef(status)
  useEffect(() => {
    const recovered = previous.current === 'offline' && status === 'online'
    previous.current = status
    if (!recovered) return
    // offlineFirst 的首次请求若已失败，重试会一直等浏览器 online。
    // 只解除本次作业中暂停的读取，避免首次加载一直转圈，保留在途请求。
    void client.cancelQueries({
      type: 'active',
      predicate: q => q.meta?.pdaWorkRead === true && q.state.fetchStatus === 'paused',
    }).then(() => {
      if (document.hidden || !isServerReachable()) return
      return client.refetchQueries({
        type: 'active',
        predicate: q => q.meta?.pdaWorkRead === true && q.state.fetchStatus === 'idle',
      }, { cancelRefetch: false })
    })
  }, [client, status])
}
