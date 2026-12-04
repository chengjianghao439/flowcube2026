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

async function getDesktopClientInfo(): Promise<ClientInfo | null> {
  if (!isElectronRuntime()) return null
  const fn = window.flowcubeDesktop?.getClientInfo
  if (typeof fn !== 'function') return null
  try {
    const info = await fn()
    if (!info?.clientId || !info?.hostname) return null
    const origin = getEffectiveApiOrigin()
    const credential = origin ? await window.flowcubeDesktop?.getPrintClientCredential?.(origin) : null
    if (!credential) return null
    return { ...info, credential, origin: origin! }
  } catch {
    return null
  }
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
    { limit: 3 },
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
    await failClientJob(info, job.id, '打印机未配置本机名称', job.ackToken).catch(() => {})
    return
  }
  if (!content.trim()) {
    await failClientJob(info, job.id, '打印内容为空', job.ackToken).catch(() => {})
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
    await failClientJob(info, job.id, message, job.ackToken).catch(() => {})
    return
  }
  // RAW 已提交到操作系统：核销上报失败（网络卡顿/断网）不等于打印失败，不能再判为 fail，
  // 否则会把已经印好的标签误记为失败，后续人工重试会导致重复出纸。失败留给 TTL 兜底清扫。
  await completeClientJob(info, job.id, job.ackToken).catch(() => {})
}

export const PRINT_CLIENT_REGISTERED_EVENT = 'flowcube:print-client-registered'

export default function DesktopPrintClientBridge() {
  const [registrationRequired, setRegistrationRequired] = useState(false)
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  const { can } = usePermission()
  const canConsumePrint = can(PERMISSIONS.PRINT_CLIENT_CONSUME)

  useEffect(() => {
    if (!isElectronRuntime() || !isAuthenticated || !canConsumePrint) {
      setRegistrationRequired(false)
      setDesktopClientId(null)
      return
    }
    if (typeof window.flowcubeDesktop?.printZpl !== 'function') return

    let cancelled = false
    let claimBusy = false
    let heartbeatBusy = false
    // 本轮执行期间又被唤醒（页面刚入队新任务）：结束后立刻补跑一轮，
    // 否则这次唤醒会因为 busy 被丢弃，用户要多等一个轮询周期才出纸。
    let claimRerunRequested = false
    let cachedInfo: Awaited<ReturnType<typeof getDesktopClientInfo>> = null
    let claimBackoffIdx = 0
    const CLAIM_DELAYS_MS = [4000, 8000, 15000]
    let claimTimer: number | null = null

    const resolveClientInfo = async (forceRefresh = false): Promise<Awaited<ReturnType<typeof getDesktopClientInfo>>> => {
      if (!forceRefresh && cachedInfo) return cachedInfo
      const info = await getDesktopClientInfo()
      if (cancelled) return null
      cachedInfo = info
      setRegistrationRequired(!info)
      // 让入队请求能带上本机标识，实现「在哪台电脑点的就从哪台电脑的打印机出纸」
      setDesktopClientId(info?.clientId ?? null)
      return info
    }

    const handleCredentialError = (e: unknown) => {
      const failure = e as { status?: number; code?: string; response?: { status?: number } }
      if (failure.code === 'PRINT_CLIENT_CREDENTIAL_INVALID' || (failure.status ?? failure.response?.status) === 401) {
        cachedInfo = null
        setRegistrationRequired(true)
      }
    }

    const sendHeartbeat = async () => {
      if (cancelled || heartbeatBusy) return
      heartbeatBusy = true
      try {
        const info = await resolveClientInfo(true)
        if (!info || cancelled) return
        await heartbeatClient(info)
      } catch (e) {
        handleCredentialError(e)
      } finally {
        heartbeatBusy = false
      }
    }

    const scheduleNextClaim = () => {
      if (cancelled) return
      if (claimTimer != null) window.clearTimeout(claimTimer)
      const delay = CLAIM_DELAYS_MS[Math.min(claimBackoffIdx, CLAIM_DELAYS_MS.length - 1)]
      claimTimer = window.setTimeout(() => {
        claimTimer = null
        void runClaim(false)
      }, delay)
    }

    const runClaim = async (withHeartbeat: boolean) => {
      if (cancelled) return
      if (claimBusy) {
        claimRerunRequested = true
        return
      }
      claimBusy = true
      try {
        const info = await resolveClientInfo(withHeartbeat)
        if (!info || cancelled) return
        if (withHeartbeat) await heartbeatClient(info)
        const jobs = await claimClientJobs(info)
        if (jobs.length > 0) {
          claimBackoffIdx = 0
        } else {
          claimBackoffIdx = Math.min(claimBackoffIdx + 1, CLAIM_DELAYS_MS.length - 1)
        }
        for (const job of jobs) {
          if (cancelled) break
          await printClaimedJob(info, job)
        }
      } catch (e) {
        handleCredentialError(e)
        // 静默重试，避免桌面端每次轮询都弹错误
      } finally {
        claimBusy = false
        if (claimRerunRequested && !cancelled) {
          claimRerunRequested = false
          claimBackoffIdx = 0
          void runClaim(false)
        } else {
          scheduleNextClaim()
        }
      }
    }

    // 业务页面入队后通过 triggerPrintPoll() 唤醒本客户端立即领取，无需自己执行打印
    registerPrintPoller(() => {
      claimBackoffIdx = 0
      if (claimTimer != null) {
        window.clearTimeout(claimTimer)
        claimTimer = null
      }
      void runClaim(false)
    })

    // 管理员在本机重新注册工作站凭据后立即清理旧缓存并重新心跳领取，无需重启桌面端
    const handleRegistered = () => {
      cachedInfo = null
      claimBackoffIdx = 0
      setRegistrationRequired(false)
      if (claimTimer != null) {
        window.clearTimeout(claimTimer)
        claimTimer = null
      }
      void runClaim(true)
    }
    window.addEventListener(PRINT_CLIENT_REGISTERED_EVENT, handleRegistered)

    // 启动首轮完成心跳与领取；后续心跳（20s，低于后端 30s 离线阈值）与自适应退避领取（4s→8s→15s）解耦。
    void runClaim(true)
    const heartbeatTimer = window.setInterval(() => { void sendHeartbeat() }, 20_000)

    return () => {
      cancelled = true
      window.removeEventListener(PRINT_CLIENT_REGISTERED_EVENT, handleRegistered)
      registerPrintPoller(null)
      setDesktopClientId(null)
      window.clearInterval(heartbeatTimer)
      if (claimTimer != null) window.clearTimeout(claimTimer)
    }
  }, [isAuthenticated, canConsumePrint])

  return registrationRequired && isAuthenticated && canConsumePrint ? (
    <div
      role="status"
      className="fixed bottom-4 right-4 z-[45] max-w-md rounded-xl border border-warning/40 bg-popover px-4 py-3 text-sm text-warning-ink shadow-lg"
    >
      本机打印尚未注册或凭据已失效。请升级桌面端，由管理员打开「设置 → 打印机管理」注册本机后继续打印。
    </div>
  ) : null
}
