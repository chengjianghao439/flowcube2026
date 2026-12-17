import { useEffect, useState } from 'react'
import { getEffectiveApiOrigin } from '@/config/api'
import { payloadClient as apiClient } from '@/api/client'
import { useAuthStore } from '@/store/authStore'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { isElectronRuntime } from '@/lib/platform'
import { preparePrintJobContent } from '@/lib/printJobContent'
import { reportPrintOutcomeWithRetry } from '@/lib/desktopLocalPrint'
import { registerPrintPoller, setDesktopClientId } from '@/lib/printQueue'

type ClientInfo = { clientId: string; hostname: string; credential: string; origin: string }

type ClaimedJob = {
  id: number
  printerId: number | null
  printerName: string | null
  content: string
  contentType: string
  copies?: number
  ackToken?: string | null
}

class BindingUnreadableError extends Error {}

async function getDesktopClientInfo(): Promise<ClientInfo | null> {
  if (!isElectronRuntime()) return null
  const fn = window.flowcubeDesktop?.getClientInfo
  if (typeof fn !== 'function') return null
  // IPC 被拒绝是临时失败，交给轮询退避重试。只有明确的空结果才停止本机查询。
  const info = await fn()
  if (!info?.clientId || !info?.hostname) return null
  const origin = getEffectiveApiOrigin()
  if (!origin) return null
  const credential = await window.flowcubeDesktop?.getPrintClientCredential?.(origin)
  if (credential && typeof credential !== 'string') throw new BindingUnreadableError()
  return credential ? { ...info, credential, origin } : null
}

function clientHeaders(info: ClientInfo) { return { 'X-Client-Id': info.clientId, 'X-Print-Client-Credential': info.credential } }
// A workstation secret belongs to one server. Disable the API candidate fallback
// even when the user has not explicitly configured a server address.
function clientConfig(info: ClientInfo) { return { headers: clientHeaders(info), baseURL: `${info.origin}/api`, _erpApiFallbackTried: true, skipGlobalError: true } }
async function heartbeatClient(info: ClientInfo) {
  await apiClient.post('/printers/client-heartbeat', { hostname: info.hostname }, clientConfig(info))
}

async function claimClientJobs(info: ClientInfo): Promise<ClaimedJob[]> {
  const res = await apiClient.post<ClaimedJob[]>(
    '/print-jobs/claim-client',
    { limit: 1 },
    clientConfig(info),
  )
  return Array.isArray(res) ? res : []
}

async function completeClientJob(info: ClientInfo, jobId: number, ackToken?: string | null) {
  await reportPrintOutcomeWithRetry(
    `/print-jobs/${jobId}/complete-client`,
    { ackToken },
    clientConfig(info),
  )
}

async function failClientJob(info: ClientInfo, jobId: number, errorMessage: string, ackToken?: string | null) {
  await reportPrintOutcomeWithRetry(
    `/print-jobs/${jobId}/fail-client`,
    { errorMessage, ackToken },
    clientConfig(info),
  )
}

async function printClaimedJob(info: ClientInfo, job: ClaimedJob) {
  const printerName = String(job.printerName || '').trim()
  const content = String(job.content || '')
  if (!printerName) {
    await failClientJob(info, job.id, '打印机未配置本机名称', job.ackToken)
    return
  }
  if (!content.trim()) {
    await failClientJob(info, job.id, '打印内容为空', job.ackToken)
    return
  }
  try {
    const batch = preparePrintJobContent(content, job.copies)
    await window.flowcubeDesktop!.printZpl!({ printerName, ...batch })
  } catch (e) {
    const message =
      e instanceof Error && e.message.trim()
        ? e.message.trim()
        : '本机 RAW 打印失败'
    await failClientJob(info, job.id, message, job.ackToken)
    return
  }
  // RAW 已提交到操作系统：核销上报失败（网络卡顿/断网）不等于打印失败，不能再判为 fail，
  // 否则会把已经印好的标签误记为失败，后续人工重试会导致重复出纸。失败留给 TTL 兜底清扫。
  await completeClientJob(info, job.id, job.ackToken)
}

export const PRINT_CLIENT_REGISTERED_EVENT = 'flowcube:print-client-registered'

export default function DesktopPrintClientBridge() {
  const [bindingIssue, setBindingIssue] = useState<'expired' | 'unreadable' | null>(null)
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  const sessionGeneration = useAuthStore(s => s.sessionGeneration)
  const { can } = usePermission()
  const canConsumePrint = can(PERMISSIONS.PRINT_CLIENT_CONSUME)

  useEffect(() => {
    if (!isElectronRuntime() || !isAuthenticated || !canConsumePrint) {
      setBindingIssue(null)
      setDesktopClientId(null)
      return
    }
    if (typeof window.flowcubeDesktop?.printZpl !== 'function') return

    let cancelled = false
    let claimBusy = false
    let heartbeatBusy = false
    let claimRerunRequested = false
    let version = 0
    let connectionVersion = 0
    let paused = false
    let cachedInfo: ClientInfo | null = null
    let localReadFailures = 0
    let claimBackoffIdx = 0
    const delays = [4000, 8000, 15000]
    let claimTimer: number | null = null
    let heartbeatTimer: number | null = null

    const stopTimers = () => {
      if (claimTimer != null) window.clearTimeout(claimTimer)
      if (heartbeatTimer != null) window.clearInterval(heartbeatTimer)
      claimTimer = heartbeatTimer = null
    }
    const pause = (expired: boolean) => {
      paused = true
      cachedInfo = null
      stopTimers()
      setDesktopClientId(null)
      setBindingIssue(expired ? 'expired' : null)
    }
    const handleCredentialError = (e: unknown, generation: number) => {
      if (!cancelled && generation === version && (e as { code?: string } | null)?.code === 'PRINT_CLIENT_CREDENTIAL_INVALID') {
        pause(true)
      }
    }

    // 已绑定的电脑即使最小化、打印批次耗时较长，也要独立发送心跳。
    const sendHeartbeat = async () => {
      if (cancelled || heartbeatBusy || !cachedInfo) return
      const generation = version
      heartbeatBusy = true
      try {
        await heartbeatClient(cachedInfo)
      } catch (error) {
        handleCredentialError(error, generation)
      } finally {
        heartbeatBusy = false
      }
    }

    const runClaim = async () => {
      if (cancelled || paused) return
      if (claimBusy) {
        claimRerunRequested = true
        return
      }
      claimBusy = true
      const generation = version
      try {
        if (!cachedInfo) {
          let info: ClientInfo | null
          try {
            info = await getDesktopClientInfo()
            if (generation === version) localReadFailures = 0
          } catch (error) {
            if (!cancelled && generation === version) {
              localReadFailures++
              if (localReadFailures >= 3 && error instanceof BindingUnreadableError) setBindingIssue('unreadable')
            }
            throw error
          }
          if (cancelled || generation !== version) return
          if (!info) return pause(false)
          await heartbeatClient(info)
          if (cancelled || generation !== version) return
          cachedInfo = info
          setDesktopClientId(info.clientId)
          setBindingIssue(null)
          heartbeatTimer = window.setInterval(() => { void sendHeartbeat() }, 20_000)
        }
        const info = cachedInfo
        let processed = 0
        // 长作业期间后续标签留在服务端。保持每轮三件的处理上限，回执结束后再领下一件。
        while (processed < 3 && !cancelled && !paused && generation === version) {
          const connection = connectionVersion
          claimRerunRequested = false
          const jobs = await claimClientJobs(info)
          if (!jobs.length) break
          for (const job of jobs) {
            // 复联前的响应可能已被回收。已交给 RAW 的任务只处理原回执。
            if (cancelled || paused || generation !== version || connection !== connectionVersion) return
            processed++
            try {
              await printClaimedJob(info, job)
            } catch (error) {
              handleCredentialError(error, generation)
              claimBackoffIdx = 0
              return
            }
          }
        }
        claimBackoffIdx = processed ? 0 : Math.min(claimBackoffIdx + 1, delays.length - 1)
      } catch (error) {
        handleCredentialError(error, generation)
        claimBackoffIdx = Math.min(claimBackoffIdx + 1, delays.length - 1)
      } finally {
        claimBusy = false
        if (!cancelled && !paused) {
          if (claimRerunRequested) {
            claimRerunRequested = false
            claimBackoffIdx = 0
            void runClaim()
          } else {
            claimTimer = window.setTimeout(() => {
              claimTimer = null
              void runClaim()
            }, localReadFailures >= 3 ? 60_000 : delays[claimBackoffIdx])
          }
        }
      }
    }

    // 普通入队只唤醒活跃消费者，不能让未绑定的电脑反复读本机凭据。
    const requestPoll = () => {
      if (paused || localReadFailures >= 3) return
      if (claimTimer != null) window.clearTimeout(claimTimer)
      claimTimer = null
      claimBackoffIdx = 0
      void runClaim()
    }
    registerPrintPoller(requestPoll)

    const reconnect = () => {
      localReadFailures = 0
      version++
      stopTimers()
      paused = false
      cachedInfo = null
      claimBackoffIdx = 0
      claimRerunRequested = false
      setDesktopClientId(null)
      void runClaim()
    }
    const onOnline = () => {
      if (!cachedInfo) return reconnect()
      // 已绑定电脑在长批次中恢复联网时，保留独立心跳与在途任务。
      connectionVersion++
      void sendHeartbeat()
      requestPoll()
    }
    const onRegistered = (event: Event) => {
      const reused = (event as CustomEvent<{ reusedClientId?: string }>).detail?.reusedClientId
      if (cachedInfo && reused === cachedInfo.clientId) requestPoll()
      else reconnect()
    }
    window.addEventListener(PRINT_CLIENT_REGISTERED_EVENT, onRegistered)
    window.addEventListener('online', onOnline)
    void runClaim()

    return () => {
      cancelled = true
      window.removeEventListener(PRINT_CLIENT_REGISTERED_EVENT, onRegistered)
      window.removeEventListener('online', onOnline)
      registerPrintPoller(null)
      setDesktopClientId(null)
      stopTimers()
    }
  }, [isAuthenticated, canConsumePrint, sessionGeneration])

  return bindingIssue && isAuthenticated && canConsumePrint ? (
    <div
      role="status"
      className="pointer-events-auto max-w-md rounded-xl border border-warning/40 bg-popover px-4 py-3 text-sm text-warning-ink shadow-lg"
    >
      {bindingIssue === 'expired'
        ? '本机打印机绑定已失效，请由管理员在「设置 → 打印机管理」重新绑定。'
        : '无法读取本机打印机绑定信息，正在重试。若持续失败，请由管理员在「设置 → 打印机管理」重新绑定。'}
    </div>
  ) : null
}
