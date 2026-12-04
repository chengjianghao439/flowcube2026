/**
 * PdaNetworkBar — PDA 网络状态指示条
 *
 * 显示规则：
 *  - online：隐藏（不干扰操作）
 *  - offline：顶部红色横幅「关键操作已阻断」
 *  - pending：黄色横幅「结果待确认」
 */
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { ChevronRight } from 'lucide-react'
import { recheckNetworkStatus, useNetworkStatus } from '@/hooks/useNetworkStatus'
import { useOfflineQueue } from '@/hooks/useOfflineQueue'
import { usePdaSplitRecovery } from '@/hooks/usePdaSplitRecovery'
import { splitEndpoint } from '@/lib/pdaSplitRecovery'
import { listOwnedPdaKitQueries } from '@/lib/kitOperationRecovery'

export default function PdaNetworkBar() {
  const navigate = useNavigate()
  const status = useNetworkStatus()
  const { pendingCount } = useOfflineQueue()
  const splitRecovery = usePdaSplitRecovery({ active: false })
  const splitPendingCount = splitRecovery.records.filter(r => r.endpoint === splitEndpoint()).length
  const [kitPendingCount, setKitPendingCount] = useState(() => listOwnedPdaKitQueries().length)
  useEffect(() => {
    const sync = () => setKitPendingCount(listOwnedPdaKitQueries().length)
    window.addEventListener('flowcube:kit-query-change', sync)
    window.addEventListener('storage', sync)
    return () => {
      window.removeEventListener('flowcube:kit-query-change', sync)
      window.removeEventListener('storage', sync)
    }
  }, [])
  const totalPending = pendingCount + splitPendingCount + kitPendingCount
  const [rechecking, setRechecking] = useState(false)

  if (status === 'online' && totalPending === 0) return null

  if (status === 'offline') {
    const handleRecheck = async () => {
      if (rechecking) return
      setRechecking(true)
      try {
        await recheckNetworkStatus()
      } finally {
        setRechecking(false)
      }
    }
    return (
      <div
        role="alert"
        style={{ paddingTop: 'calc(0.5rem + var(--pda-padding-top, 0px))' }}
        className="w-full border-b border-destructive/30 bg-card [background-image:linear-gradient(hsl(var(--destructive)/0.14),hsl(var(--destructive)/0.14))] px-4 pb-2 flex items-center justify-between gap-2 text-destructive-ink text-xs font-semibold"
      >
        <span className="flex items-center gap-2 min-w-0">
          <span aria-hidden="true" className="h-2 w-2 rounded-full bg-destructive-ink motion-safe:animate-pulse shrink-0" />
          <span>网络中断，作业已暂停。恢复网络后再提交。</span>
        </span>
        <button
          type="button"
          onClick={() => void handleRecheck()}
          disabled={rechecking}
          className="shrink-0 rounded-md border border-destructive-ink/30 bg-background/80 px-2 py-0.5 text-[11px] font-medium text-destructive-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
        >
          {rechecking ? '检测中…' : '重试连接'}
        </button>
      </div>
    )
  }

  if (totalPending > 0) {
    return (
      <button
        type="button"
        onClick={() => navigate('/pda/pending-requests')}
        style={{ paddingTop: 'calc(0.5rem + var(--pda-padding-top, 0px))' }}
        className="min-h-11 w-full border-b border-warning/35 bg-card [background-image:linear-gradient(hsl(var(--warning)/0.15),hsl(var(--warning)/0.15))] px-4 pb-2 flex items-center justify-between gap-2 text-left text-warning-ink text-xs font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-safe:active:opacity-80"
      >
        <span className="flex items-center gap-2 min-w-0">
          <span aria-hidden="true" className="h-3 w-3 rounded-full border-2 border-warning-ink border-t-transparent motion-safe:animate-spin shrink-0" />
          <span role="status" className="break-words">
            有 <span className="tabular-nums">{totalPending}</span> 个操作待确认，点击查看并核对
          </span>
        </span>
        <ChevronRight aria-hidden="true" className="h-4 w-4 shrink-0" />
      </button>
    )
  }

  return null
}
