/**
 * 极序 Flow 桌面端本机打印的环境探测与上报工具。
 *
 * 物理打印本身只由桌面轮询客户端（DesktopPrintClientBridge）执行 —— 业务页面负责入队后
 * 调 triggerPrintPoll() 唤醒它（见 lib/printQueue）。本文件不再提供「页面直接打印」的入口，
 * 那条并行路径曾与轮询争抢同一任务、导致同一张标签被打印两次。
 */
import axios from 'axios'
import { ApiClientError, payloadClient as apiClient } from '@/api/client'
import { isElectronRuntime } from '@/lib/platform'
import { getDesktopClientId } from '@/lib/printQueue'

/**
 * 打印入队请求头。
 * - X-Flowcube-Desktop-Local-Print：标识来自桌面端，便于后端日志区分
 * - X-Print-Client-Id 仅标识来源电脑，服务器按仓库、用途与区域选机。
 */
export function desktopLocalPrintRequestHeaders(): Record<string, string> {
  if (!isElectronRuntime()) return {}
  const headers: Record<string, string> = { 'X-Flowcube-Desktop-Local-Print': '1' }
  const clientId = getDesktopClientId()
  if (clientId) headers['X-Print-Client-Id'] = clientId
  return headers
}

/** 按实际运行时判断本机打印能力；桌面接口存在但缺少打印方法时为 electron_no_bridge。 */
export function getLocalPrintEnvironmentKind():
  | 'ok'
  | 'browser'
  | 'electron_no_bridge' {
  if (!isElectronRuntime()) return 'browser'
  return typeof window.flowcubeDesktop?.printZpl === 'function' ? 'ok' : 'electron_no_bridge'
}

function isConflictError(e: unknown): boolean {
  if (e instanceof ApiClientError) return e.status === 409
  return axios.isAxiosError(e) && e.response?.status === 409
}

/**
 * 打印终态上报（complete/fail）专用：网络卡顿时短退避重试；409 表示任务状态或领取令牌
 * 已变化，继续提交同一回执没有意义，停止重试。它不证明本次回执已生效或纸张已打印。
 */
export async function reportPrintOutcomeWithRetry(
  url: string,
  data: unknown,
  config?: { headers?: Record<string, string>; baseURL?: string; _erpApiFallbackTried?: boolean; skipGlobalError?: boolean },
  attempts = 3,
): Promise<void> {
  let lastErr: unknown
  for (let i = 0; i < attempts; i += 1) {
    try {
      await apiClient.post(url, data, config)
      return
    } catch (e) {
      if ((e as { code?: string } | null)?.code === 'PRINT_CLIENT_CREDENTIAL_INVALID') throw e
      if (isConflictError(e)) return
      lastErr = e
      if (i < attempts - 1) {
        await new Promise((resolve) => setTimeout(resolve, 400 * (i + 1)))
      }
    }
  }
  throw lastErr
}
