import { pdaWorkRead } from '@/hooks/usePdaWorkResume'
import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { getPdaTodoCountsApi } from '@/api/pda'
import { useNetworkStatus } from './useNetworkStatus'

/**
 * PDA 工作台「作业待办通知」计数（按设备绑定仓库聚合，30s 轮询）。
 * 2026-08-22 优化 + 2026-11-30 修复：实时订阅 visibilitychange 与网络在线态，页面切后台或离线时暂停轮询，
 * 恢复前台/在线后自动恢复，避免后台空转消耗电量/流量。
 */
export function usePdaTodoCounts(deviceBound = true, warehouseId?: number | null) {
  const isOnline = useNetworkStatus() === 'online'
  const [visible, setVisible] = useState(() => typeof document === 'undefined' || !document.hidden)
  useEffect(() => {
    if (typeof document === 'undefined') return
    const sync = () => setVisible(!document.hidden)
    document.addEventListener('visibilitychange', sync)
    return () => document.removeEventListener('visibilitychange', sync)
  }, [])
  return useQuery({
    queryKey: ['pda-todo-counts', warehouseId],
    queryFn: getPdaTodoCountsApi,
    enabled: deviceBound,
    refetchOnMount: 'always',
    ...pdaWorkRead,
    refetchInterval: deviceBound && visible && isOnline ? 30_000 : false,
    // 未绑定不发请求；已绑定设备的真实网络/认证失败仍走原错误提示。
    retry: 1,
  })
}
