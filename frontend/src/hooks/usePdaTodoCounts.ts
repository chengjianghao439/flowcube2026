import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { getPdaTodoCountsApi } from '@/api/pda'

/**
 * PDA 工作台「作业待办通知」计数（按设备绑定仓库聚合，30s 轮询）。
 * 2026-08-22 优化 + 2026-11-30 修复：实时订阅 visibilitychange，页面切后台（PDA 息屏/切应用）时暂停轮询，
 * 切回前台自动恢复，避免后台空转消耗电量/流量。
 */
export function usePdaTodoCounts(deviceBound = true) {
  const [visible, setVisible] = useState(() => typeof document === 'undefined' || !document.hidden)
  useEffect(() => {
    if (typeof document === 'undefined') return
    const sync = () => setVisible(!document.hidden)
    document.addEventListener('visibilitychange', sync)
    return () => document.removeEventListener('visibilitychange', sync)
  }, [])
  return useQuery({
    queryKey: ['pda-todo-counts'],
    queryFn: getPdaTodoCountsApi,
    enabled: deviceBound,
    refetchInterval: deviceBound && visible ? 30_000 : false,
    // 未绑定不发请求；已绑定设备的真实网络/认证失败仍走原错误提示。
    retry: 1,
  })
}
