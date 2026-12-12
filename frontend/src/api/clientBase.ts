import axios from 'axios'
import { resetCompanyScope } from '@/store/companyStore'

// 仅 client.ts 在此单例上安装拦截器。读地址与代次不需要加载会话业务或创建第二个实例。
export const apiClient = axios.create({
  baseURL: '/api',
  timeout: 15000,
  headers: {
    'Content-Type': 'application/json',
  },
})

let apiBaseRevision = 0
const apiBaseURLListeners = new Set<() => void>()
export function getApiClientBaseRevision(): number { return apiBaseRevision }
export function getApiClientBaseURL(): string | undefined { return apiClient.defaults.baseURL }
export function subscribeApiClientBaseURL(listener: () => void): () => void {
  apiBaseURLListeners.add(listener)
  return () => { apiBaseURLListeners.delete(listener) }
}
/** Runtime改址统一入口：同步默认请求地址后通知依赖服务器身份的读取界面。 */
export function setApiClientBaseURL(baseURL: string | undefined): void {
  if (apiClient.defaults.baseURL === baseURL) return
  apiClient.defaults.baseURL = baseURL
  apiBaseRevision++
  resetCompanyScope()
  for (const listener of apiBaseURLListeners) listener()
}

export function matchesActiveApiBase(requestBase: string | undefined) {
  const activeBase = apiClient.defaults.baseURL
  if (requestBase == null || requestBase === activeBase) return true
  const pageURL = typeof window === 'undefined' ? undefined : window.location.href
  try {
    const requested = new URL(requestBase, pageURL)
    const active = new URL(activeBase || '/', pageURL)
    return requested.href.replace(/\/+$/, '') === active.href.replace(/\/+$/, '')
  } catch { return false }
}
