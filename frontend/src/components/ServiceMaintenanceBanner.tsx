import { useCallback, useEffect, useRef } from 'react'
import { RefreshCw, Wrench } from 'lucide-react'
import apiClient from '@/api/client'
import { probeServiceRecovery } from '@/lib/maintenance'
import { queryClient } from '@/lib/queryClient'
import { toast } from '@/lib/toast'
import { useMaintenanceStore } from '@/store/maintenanceStore'

const RECOVERY_POLL_CAP_MS = 15_000
const RECOVERY_POLL_MIN_MS = 5_000

export function ServiceMaintenanceBanner() {
  const active = useMaintenanceStore((s) => s.active)
  const message = useMaintenanceStore((s) => s.message)
  const retryAfterSeconds = useMaintenanceStore((s) => s.retryAfterSeconds)
  const checking = useMaintenanceStore((s) => s.checking)
  const setChecking = useMaintenanceStore((s) => s.setChecking)
  const markChecked = useMaintenanceStore((s) => s.markChecked)
  const clearMaintenance = useMaintenanceStore((s) => s.clearMaintenance)

  const inFlightRef = useRef(false)

  const checkRecovery = useCallback(async () => {
    if (inFlightRef.current || !useMaintenanceStore.getState().active) return
    inFlightRef.current = true
    setChecking(true)
    try {
      const recovered = await probeServiceRecovery(apiClient.defaults.baseURL)
      markChecked()
      if (recovered && useMaintenanceStore.getState().active) {
        clearMaintenance()
        void queryClient.invalidateQueries()
        toast.success('服务已恢复正常，数据已自动刷新')
      }
    } finally {
      inFlightRef.current = false
      setChecking(false)
    }
  }, [clearMaintenance, markChecked, setChecking])

  useEffect(() => {
    if (!active) return
    const delayMs = Math.min(
      RECOVERY_POLL_CAP_MS,
      Math.max(RECOVERY_POLL_MIN_MS, retryAfterSeconds * 1000),
    )
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null

    const schedule = () => {
      if (cancelled) return
      timer = setTimeout(async () => {
        if (cancelled) return
        await checkRecovery()
        if (!cancelled && useMaintenanceStore.getState().active) {
          schedule()
        }
      }, delayMs)
    }

    schedule()

    const handleResume = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      void checkRecovery()
    }

    if (typeof window !== 'undefined') {
      window.addEventListener('online', handleResume)
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleResume)
    }

    return () => {
      cancelled = true
      if (timer != null) clearTimeout(timer)
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', handleResume)
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleResume)
      }
    }
  }, [active, retryAfterSeconds, checkRecovery])

  if (!active) return null

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="service-maintenance-banner"
      className="fixed inset-x-0 top-0 z-[100] border-b border-amber-300/80 bg-amber-50/95 px-4 py-2.5 text-amber-950 shadow-sm backdrop-blur dark:border-amber-700/60 dark:bg-amber-950/95 dark:text-amber-100"
    >
      <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-2 text-sm">
        <div className="flex items-center gap-2">
          <Wrench className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
          <span className="font-medium">系统升级维护中：</span>
          <span>{message}，正在自动重连…</span>
        </div>
        <button
          type="button"
          onClick={() => void checkRecovery()}
          disabled={checking}
          className="inline-flex items-center gap-1.5 rounded-md border border-amber-400/80 bg-white px-2.5 py-1 text-xs font-medium text-amber-900 transition hover:bg-amber-100 disabled:cursor-not-allowed disabled:opacity-60 dark:border-amber-600/80 dark:bg-amber-900/60 dark:text-amber-100 dark:hover:bg-amber-900"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${checking ? 'animate-spin' : ''}`} aria-hidden="true" />
          {checking ? '正在重连…' : '立即重试'}
        </button>
      </div>
    </div>
  )
}
