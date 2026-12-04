import type { AxiosError } from 'axios'
import { DEFAULT_MAINTENANCE_MESSAGE } from '@/store/maintenanceStore'

export interface MaintenanceMatch {
  message: string
  retryAfterSeconds: number | null
}

function readRetryAfterSeconds(headers: unknown): number | null {
  if (!headers || typeof headers !== 'object') return null
  const record = headers as Record<string, unknown> & { get?: (key: string) => unknown }
  const raw = typeof record.get === 'function'
    ? record.get('retry-after') ?? record.get('Retry-After')
    : record['retry-after'] ?? record['Retry-After']
  if (raw == null) return null
  const parsed = Number(String(raw).trim())
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null
}

/**
 * 判断 Axios 错误是否来自生产反代（Caddy）或后端的维护窗口响应：
 * - HTTP 503 且业务码为 SERVICE_MAINTENANCE（Caddy 对 /api/* 的标准兜底 JSON）；
 * - HTTP 502/503 且返回体包含维护页中文标识（防止反代返回 HTML 维护页被误判为普通网络错误）。
 */
export function matchServiceMaintenanceError(error: AxiosError<unknown>): MaintenanceMatch | null {
  const status = error.response?.status
  if (status !== 503 && status !== 502) return null

  const data = error.response?.data
  const retryAfterSeconds = readRetryAfterSeconds(error.response?.headers)

  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const body = data as { code?: unknown; message?: unknown }
    if (body.code === 'SERVICE_MAINTENANCE') {
      const message = typeof body.message === 'string' && body.message.trim()
        ? body.message.trim()
        : DEFAULT_MAINTENANCE_MESSAGE
      return { message, retryAfterSeconds }
    }
  }

  if (typeof data === 'string' && data.includes('系统正在升级维护')) {
    return { message: DEFAULT_MAINTENANCE_MESSAGE, retryAfterSeconds }
  }

  return null
}

/**
 * 绕过 Axios 拦截器直探 /ready，避免维护窗口探测本身触发业务错误 toast 或 401 续期。
 */
export async function probeServiceRecovery(apiBaseUrl: string | undefined, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  const base = (apiBaseUrl || '/api').replace(/\/+$/, '')
  const url = `${base}/ready`
  try {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null
    const timer = controller ? setTimeout(() => controller.abort(), 5000) : null
    try {
      const response = await fetchImpl(url, {
        method: 'GET',
        cache: 'no-store',
        headers: { 'Cache-Control': 'no-cache' },
        ...(controller ? { signal: controller.signal } : {}),
      })
      return response.ok
    } finally {
      if (timer != null) clearTimeout(timer)
    }
  } catch {
    return false
  }
}
