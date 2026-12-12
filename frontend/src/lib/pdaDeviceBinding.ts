/**
 * PDA 设备绑定与设备会话票据
 *
 * 绑定：ERP 里登记设备拿到「设备码 + 密钥」，PDA 扫二维码把这对凭据存在本机。
 * 这对凭据是长期的，跟着机器走，换人登录不影响。
 *
 * 票据：每次登录后用凭据换一张设备会话票据（默认 7 天 + 心跳续期），之后所有请求都带上它。
 * 票据始终限定一个作业仓。共用设备按当前操作员的可用仓库选仓，切仓时换票。
 *
 * 存储（2026-08-21 权衡修复）：原生 APK 用 SecureStorage 插件（Android Keystore
 * AES-GCM 加密存 SharedPreferences），明文不再落盘；非原生（浏览器 dev）回退
 * 内存态（不持久化）。axios 请求拦截器必须同步读票据，因此维护内存缓存：
 * 启动时 initDeviceBinding() 从加密存储水合，此后 getter 同步读内存。
 */

import { secureStorage } from '@/lib/secureStorage'
import { ERP_PRODUCTION_ORIGIN } from '@/config/env'

const API_BASE_STORAGE_KEY = 'API_BASE_URL'
const CREDENTIAL_KEY = 'flowcube-pda-device'
const SESSION_KEY = 'flowcube-pda-session'
const PRINTER_ID_KEY = 'flowcube:pdaLabelPrinterId'
const PRINTER_META_KEY = 'flowcube:pdaLabelPrinterMeta'

function normalizeOrigin(raw?: string | null): string {
  const s = String(raw || '').trim().replace(/\/+$/, '')
  if (!s) return ''
  try {
    const u = new URL(s)
    return `${u.protocol}//${u.host}`.toLowerCase()
  } catch {
    return s.toLowerCase()
  }
}

function currentBindingServerOrigin(): string {
  try {
    const stored = typeof localStorage !== 'undefined' ? normalizeOrigin(localStorage.getItem(API_BASE_STORAGE_KEY)) : ''
    if (stored) return stored
  } catch { /* ignore */ }
  const envDefault = normalizeOrigin(ERP_PRODUCTION_ORIGIN)
  if (envDefault) return envDefault
  if (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null') {
    return normalizeOrigin(window.location.origin)
  }
  return ''
}

function matchesCurrentServerOrigin(savedOrigin?: string | null): boolean {
  if (!savedOrigin) return true
  const current = currentBindingServerOrigin()
  if (!current) return true
  return savedOrigin === current
}

function clearStoredPdaPrinterCache() {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(PRINTER_ID_KEY)
      localStorage.removeItem(PRINTER_META_KEY)
    }
  } catch { /* ignore */ }
}

interface PdaDeviceCredential {
  deviceCode: string
  deviceSecret: string
  boundAt: string
  serverOrigin?: string
}

export interface PdaWarehouseOption { id: number; code: string; name: string }
interface WarehouseChoice { options: PdaWarehouseOption[]; message: string }

export interface PdaDeviceSession {
  token: string
  warehouseId: number | null
  /** 绑定仓名称（2026-09-17 起随会话返回）；旧缓存会话可能为 undefined，展示时回退 #id */
  warehouseName?: string | null
  /** 仅共用设备有可选仓库。当前作业仓仍由服务端票据确定。 */
  warehouseOptions?: PdaWarehouseOption[]
  expiresAt: string | null
  scopes: string[]
  serverOrigin?: string
}

// ── 内存缓存（同步 getter 的数据源）──────────────────────────────────────
let bindingGeneration = 0
let sessionRevision = 0
let bindingVersion = 0
let persistence = Promise.resolve()
let cachedCredential: PdaDeviceCredential | null = null
let cachedSession: PdaDeviceSession | null = null
let pendingWarehouseChoice: WarehouseChoice | null = null
let lastKnownWarehouse: { id: number | null; shared: boolean } | undefined
let hydrated = false
let hydrationFailed = false
let hydrationPromise: Promise<boolean> | null = null
const bindingListeners = new Set<() => void>()

export function getLastKnownDeviceWarehouseId(): number | null | undefined {
  return lastKnownWarehouse?.id
}

/** 过期或丢票后只保留原仓和换票协议，退出、解绑和需要重新选仓时一并清除。 */
function rememberWarehouse(session: PdaDeviceSession | null) {
  lastKnownWarehouse = session
    ? { id: session.warehouseId ?? null, shared: Array.isArray(session.warehouseOptions) }
    : undefined
}

export function wasSharedDeviceSession() {
  return lastKnownWarehouse?.shared === true
}

export function getPendingWarehouseChoice() {
  return getDeviceCredential() ? pendingWarehouseChoice : null
}

function emitDeviceBindingChange() {
  bindingVersion++
  bindingListeners.forEach(listener => {
    try { listener() } catch { /* ignore */ }
  })
  if (typeof window !== 'undefined') {
    try { window.dispatchEvent(new Event('pda:device-binding-change')) } catch { /* ignore */ }
  }
}

export function subscribeDeviceBinding(listener: () => void): () => void {
  bindingListeners.add(listener)
  return () => { bindingListeners.delete(listener) }
}

export function getDeviceBindingSnapshot(): number {
  return bindingVersion
}

export function getDeviceBindingGeneration(): number {
  return bindingGeneration
}

export function getDeviceSessionRevision(): number {
  return sessionRevision
}

function persistChange(action: () => Promise<void>): Promise<boolean> {
  // 原生桥接写按调用顺序完成，较旧的异步操作不会回写掉较新的绑定；返回是否持久化成功供界面提示。
  let ok = true
  persistence = persistence.then(async () => {
    try {
      await action()
    } catch {
      ok = false
    }
  })
  return persistence.then(() => ok)
}

function parse<T>(raw: string | null): T | null {
  if (!raw) return null
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

/**
 * 启动时从加密存储水合内存缓存（2026-08-21 权衡修复）。
 * 必须在任何 getter 使用前调用（App 启动入口）；失败按未绑定处理。
 */
export function initDeviceBinding(): Promise<boolean> {
  if (hydrated) return Promise.resolve(!hydrationFailed)
  if (hydrationPromise) return hydrationPromise
  const generation = bindingGeneration
  hydrationPromise = (async () => {
    try {
      const [credRaw, sessRaw] = await Promise.all([
        secureStorage.getItem(CREDENTIAL_KEY),
        secureStorage.getItem(SESSION_KEY),
      ])
      const credential = parse<PdaDeviceCredential>(credRaw)
      const session = parse<PdaDeviceSession>(sessRaw)
      if ((credRaw && !credential) || (sessRaw && !session)) throw new Error('设备信息损坏')
      if (generation === bindingGeneration) {
        cachedCredential = credential
        cachedSession = credential ? session : null
        rememberWarehouse(cachedSession)
      }
      hydrationFailed = false
      return true
    } catch {
      if (generation !== bindingGeneration) return true
      cachedCredential = null
      cachedSession = null
      rememberWarehouse(null)
      hydrationFailed = true
      return false
    } finally {
      hydrated = true
      hydrationPromise = null
      emitDeviceBindingChange()
    }
  })()
  return hydrationPromise
}

/** 启动水合失败后重新尝试从加密存储加载，避免一次异常永久锁死门控 */
export function retryInitDeviceBinding(): Promise<boolean> {
  if (hydrationFailed) {
    hydrated = false
    hydrationFailed = false
  }
  return initDeviceBinding()
}

export function getDeviceCredential(): PdaDeviceCredential | null {
  if (!hydrated) return null
  if (!cachedCredential) return null
  if (!matchesCurrentServerOrigin(cachedCredential.serverOrigin)) return null
  return cachedCredential
}

export function saveDeviceCredential(deviceCode: string, deviceSecret: string) {
  const serverOrigin = currentBindingServerOrigin()
  const payload: PdaDeviceCredential = {
    deviceCode: deviceCode.trim(),
    deviceSecret: deviceSecret.trim(),
    boundAt: new Date().toISOString(),
    ...(serverOrigin ? { serverOrigin } : {}),
  }
  bindingGeneration++
  sessionRevision++
  hydrated = true
  hydrationFailed = false
  cachedCredential = payload
  cachedSession = null
  pendingWarehouseChoice = null
  rememberWarehouse(null)
  clearStoredPdaPrinterCache()
  emitDeviceBindingChange()
  return persistChange(async () => {
    await secureStorage.removeItem(SESSION_KEY)
    await secureStorage.setItem(CREDENTIAL_KEY, JSON.stringify(payload))
  })
}

/** 解绑：凭据和票据一起清掉，回到未绑定状态 */
export function clearDeviceBinding() {
  bindingGeneration++
  sessionRevision++
  hydrated = true
  hydrationFailed = false
  cachedCredential = null
  cachedSession = null
  pendingWarehouseChoice = null
  rememberWarehouse(null)
  clearStoredPdaPrinterCache()
  emitDeviceBindingChange()
  return persistChange(async () => {
    await secureStorage.removeItem(CREDENTIAL_KEY)
    await secureStorage.removeItem(SESSION_KEY)
  })
}

export function getDeviceSession(): PdaDeviceSession | null {
  if (!cachedSession?.token) return null
  if (!matchesCurrentServerOrigin(cachedSession.serverOrigin)) return null
  // 本地先按 expiresAt 判一次，省掉一次必然失败的请求；服务端仍会独立校验
  if (cachedSession.expiresAt && new Date(cachedSession.expiresAt).getTime() <= Date.now()) return null
  return cachedSession
}

export function saveDeviceSession(session: PdaDeviceSession, switching = false) {
  if (switching) bindingGeneration++
  pendingWarehouseChoice = null
  const serverOrigin = session.serverOrigin || currentBindingServerOrigin()
  if (serverOrigin && !session.serverOrigin) {
    session.serverOrigin = serverOrigin
  }
  const stored: PdaDeviceSession = session
  const nextWarehouseId = stored.warehouseId ?? null
  if (lastKnownWarehouse && lastKnownWarehouse.id !== nextWarehouseId) {
    clearStoredPdaPrinterCache()
  }
  sessionRevision++
  cachedSession = stored
  rememberWarehouse(stored)
  emitDeviceBindingChange()
  return persistChange(() => secureStorage.setItem(SESSION_KEY, JSON.stringify(stored)))
}

export function clearDeviceSession(options?: { resetKnownWarehouse?: boolean; choice?: WarehouseChoice }) {
  pendingWarehouseChoice = options?.choice ?? null
  if (pendingWarehouseChoice) bindingGeneration++
  sessionRevision++
  cachedSession = null
  if (options?.resetKnownWarehouse || pendingWarehouseChoice) {
    rememberWarehouse(null)
    clearStoredPdaPrinterCache()
  }
  emitDeviceBindingChange()
  return persistChange(() => secureStorage.removeItem(SESSION_KEY))
}

/**
 * 解析绑定二维码。只接受本系统自己生成的格式，扫到别的码给明确提示，
 * 不做"尽力猜"——猜错会把一串无关内容当成密钥存下来，后面报的错更难懂。
 */
export function parseBindingPayload(raw: string): { deviceCode: string; deviceSecret: string } | null {
  const text = String(raw || '').trim()
  if (!text) return null
  try {
    const parsed = JSON.parse(text)
    if (parsed?.t !== 'flowcube-pda-bind') return null
    if (!parsed.code || !parsed.secret) return null
    return { deviceCode: String(parsed.code), deviceSecret: String(parsed.secret) }
  } catch {
    return null
  }
}
