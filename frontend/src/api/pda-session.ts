import { isCancel } from 'axios'
import { supportsWarehouseSelection } from './client-capabilities'
import { getApiClientBaseURL, getApiClientBaseRevision } from './clientBase'
import { markPdaSessionIssued, payloadClient as client } from './client'
import { useAuthStore } from '@/store/authStore'
import { queryClient } from '@/lib/queryClient'
import {
  getDeviceBindingGeneration,
  getDeviceCredential,
  getDeviceSession,
  getDeviceSessionRevision,
  getLastKnownDeviceWarehouseId,
  wasSharedDeviceSession,
  saveDeviceSession,
  clearDeviceSession,
  clearDeviceBinding,
  type PdaDeviceSession,
  type PdaWarehouseOption,
} from '@/lib/pdaDeviceBinding'

interface CreateSessionResponse {
  session_token: string
  scopes: string[]
  expires_at: string | null
  warehouse_id: number | null
  warehouse_name?: string | null
  warehouse_options?: PdaWarehouseOption[]
}

const rejectedDeviceCredential = new Set(['PDA_DEVICE_SECRET_INVALID', 'PDA_DEVICE_NOT_ACTIVE', 'PDA_DEVICE_NOT_FOUND'])
const warehouseSelectionErrors = new Set([
  'PDA_WAREHOUSE_SELECTION_REQUIRED', 'PDA_WAREHOUSE_UNAVAILABLE', 'PDA_WAREHOUSE_MISMATCH', 'WAREHOUSE_SCOPE_DENIED',
])

function captureBinding() {
  let generation = getDeviceBindingGeneration()
  const loginGeneration = useAuthStore.getState().sessionGeneration
  const endpoint = getApiClientBaseURL()
  const endpointRevision = getApiClientBaseRevision()
  const session = getDeviceSession()
  let sessionRevision = getDeviceSessionRevision()
  const currentBinding = () => generation === getDeviceBindingGeneration()
    && loginGeneration === useAuthStore.getState().sessionGeneration
    && endpointRevision === getApiClientBaseRevision() && endpoint === getApiClientBaseURL()
  return {
    session,
    options: { baseURL: endpoint, skipGlobalError: true, _pdaBindingGeneration: generation, _authSessionGeneration: loginGeneration, _apiBaseRevision: endpointRevision },
    currentBinding,
    saveSession(next: PdaDeviceSession, switching: boolean) {
      const persisted = saveDeviceSession(next, switching)
      generation = getDeviceBindingGeneration()
      sessionRevision = getDeviceSessionRevision()
      return persisted
    },
    currentSession: () => currentBinding() && getDeviceSessionRevision() === sessionRevision,
  }
}

function validWarehouse(id: number | null): id is number {
  return id != null && Number.isSafeInteger(id) && id > 0
}

function fromResponse(data: CreateSessionResponse): PdaDeviceSession {
  return {
    token: data.session_token,
    warehouseId: data.warehouse_id ?? null,
    warehouseName: data.warehouse_name ?? null,
    warehouseOptions: data.warehouse_options,
    expiresAt: data.expires_at ?? null,
    scopes: Array.isArray(data.scopes) ? data.scopes : [],
  }
}

let exchangeInFlight: { current: () => boolean; warehouseId?: number; promise: Promise<PdaDeviceSession | null> } | null = null

/** 使用当前绑定凭据换票。明确拒绝当前设备凭据时清除绑定，网络错误保留凭据。 */
export async function ensureDeviceSession(warehouseId?: number, { recover = false } = {}): Promise<PdaDeviceSession | null> {
  const credential = getDeviceCredential()
  if (!credential) return null
  if (recover && (warehouseId === undefined || warehouseId !== getLastKnownDeviceWarehouseId())) return null
  if (exchangeInFlight?.current()) return warehouseId === undefined || warehouseId === exchangeInFlight.warehouseId
    ? exchangeInFlight.promise : null
  const binding = captureBinding()
  const flight = { current: binding.currentSession, warehouseId, promise: exchangeDeviceSession(credential, binding, warehouseId, recover) }
  exchangeInFlight = flight
  try {
    return await flight.promise
  } finally {
    if (exchangeInFlight === flight) exchangeInFlight = null
  }
}

async function exchangeDeviceSession(credential: NonNullable<ReturnType<typeof getDeviceCredential>>, binding: ReturnType<typeof captureBinding>, warehouseId: number | undefined, recover: boolean) {
  try {
    // 固定仓沿用旧版无选仓参数的协议。共用机恢复时只申请原仓，避免权限变化后自动选到别仓。
    const requestedId = recover && !wasSharedDeviceSession() ? undefined : warehouseId
    if (requestedId !== undefined && (!validWarehouse(requestedId) || !await supportsWarehouseSelection()
      || !binding.currentSession())) return null
    const data = await client.post<CreateSessionResponse>(
      '/pda/sessions',
      { device_code: credential.deviceCode, device_secret: credential.deviceSecret, warehouse_id: requestedId },
      binding.options,
    )
    if (!data?.session_token || !binding.currentSession() || !validWarehouse(data.warehouse_id)) return null
    if (warehouseId !== undefined && warehouseId !== data.warehouse_id) {
      if (recover) {
        queryClient.clear()
        await clearDeviceSession({ choice: { options: [], message: '' } })
      }
      return null
    }
    const session = fromResponse(data)
    // 无参取票也可能自动进入另一仓。旧票过期或被清理时仍按上一次作业仓判断。
    const switching = !recover && (warehouseId !== undefined || getLastKnownDeviceWarehouseId() !== session.warehouseId)
    if (switching) queryClient.clear()
    // 首个重试成功时不能立刻轮换这张票，其他并发重试可能仍在等待服务端验票。
    markPdaSessionIssued()
    await binding.saveSession(session, switching)
    return binding.currentBinding() && getDeviceSession() === session ? session : null
  } catch (error) {
    if (isCancel(error) || !binding.currentSession()) return null
    const { code, data, message } = error as { code?: string; data?: { warehouse_options?: PdaWarehouseOption[] }; message: string }
    if (code && warehouseSelectionErrors.has(code)) {
      queryClient.clear()
      await clearDeviceSession({ choice: {
        options: data?.warehouse_options ?? [],
        message: code === 'PDA_WAREHOUSE_SELECTION_REQUIRED' ? '' : message,
      } })
    } else if (code && rejectedDeviceCredential.has(code)) {
      await clearDeviceBinding()
    } else {
      console.warn('[device-session] 暂时无法取得设备票据', code ?? 'UNKNOWN')
    }
    return null
  }
}

/** 心跳只更新原登录、原绑定及原票据。失败只允许清理仍是本次请求持有的旧票据。 */
export async function renewDeviceSession(): Promise<PdaDeviceSession | null> {
  if (exchangeInFlight?.current()) return null
  const binding = captureBinding()
  if (!binding.session?.token) return null
  try {
    const data = await client.post<CreateSessionResponse>(
      '/pda/sessions/renew',
      {},
      { ...binding.options, headers: { 'X-PDA-Session': binding.session.token } },
    )
    if (!data?.session_token || !binding.currentSession() || exchangeInFlight?.current()
      || !validWarehouse(data.warehouse_id) || data.warehouse_id !== binding.session.warehouseId) return null
    const session = fromResponse(data)
    session.warehouseOptions = binding.session.warehouseOptions
    await saveDeviceSession(session)
    return binding.currentBinding() && getDeviceSession() === session ? session : null
  } catch (error) {
    const status = (error as { status?: number; response?: { status?: number } })?.status
      ?? (error as { response?: { status?: number } })?.response?.status
    // 仅在服务端明确拒绝当前票据（401/403）时清理旧票据；瞬时超时/断网/5xx 保留仍在 7 天有效期内的票据
    if (!isCancel(error) && (status === 401 || status === 403) && binding.currentSession() && !exchangeInFlight?.current()) {
      await clearDeviceSession()
    }
    return null
  }
}
