// @vitest-environment jsdom
import { webcrypto } from 'node:crypto'
import axios, { AxiosError, type AxiosAdapter, type InternalAxiosRequestConfig } from 'axios'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { HashRouter } from 'react-router-dom'
import { QueryClientProvider } from '@tanstack/react-query'
import { afterAll, beforeAll, beforeEach, afterEach, expect, test, vi } from 'vitest'
import { queryClient } from '@/lib/queryClient'
import { useAuthStore } from '@/store/authStore'
import { useCompanyStore } from '@/store/companyStore'
import type { User } from '@/types'

vi.mock('@/lib/pdaRuntime', () => ({ syncPdaLabelPrinterBinding: vi.fn(async () => null) }))
vi.mock('@/api/pda-session', () => ({ ensureDeviceSession: vi.fn(), renewDeviceSession: vi.fn(async () => null) }))
vi.mock('@/lib/apiOrigin', () => ({ applyErpApiBaseFromStorage: vi.fn() }))
vi.mock('@/config/api', () => ({ hasUserConfiguredApiOrigin: () => true, persistErpApiBaseAfterLogin: vi.fn() }))
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() } }))
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

const user: User = { id: 1, username: 'A', realName: 'A', roleId: 1, roleName: 'test' }
const calls: InternalAxiosRequestConfig[] = []
let transport: AxiosAdapter
let api: typeof import('./client').default
let useLogin: typeof import('@/hooks/useAuth').useLogin
let performSessionLogout: typeof import('@/lib/authSession').performSessionLogout
let root: Root | undefined
let login: ReturnType<typeof useLogin>
function ok(config: InternalAxiosRequestConfig, data: unknown = 'ok') {
  return { config, data: { success: true, data }, status: 200, statusText: 'OK', headers: {} }
}
function failure(config: InternalAxiosRequestConfig, status = 401, code?: string) {
  return new AxiosError('test response', 'ERR_BAD_REQUEST', config, undefined, { ...ok(config), status, data: { success: false, code } })
}
function deferred() { let release!: () => void; const promise = new Promise<void>(resolve => { release = resolve }); return { promise, release } }
async function mount(child: React.ReactNode) {
  const container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => { root!.render(<QueryClientProvider client={queryClient}><HashRouter>{child}</HashRouter></QueryClientProvider>) })
}
function LoginProbe() { login = useLogin('/dashboard'); return null }
async function loginAsB() {
  await act(async () => { await login.mutateAsync({ username: 'B', password: 'local-adapter-only' }); await new Promise(resolve => setTimeout(resolve, 5)) })
}
const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks')
beforeAll(async () => {
  vi.stubGlobal('crypto', webcrypto)
  vi.stubGlobal('BroadcastChannel', class extends EventTarget {
    postMessage() { /* This suite uses one document. */ }
    close() { /* No external resource. */ }
  })
  Object.defineProperty(navigator, 'locks', { configurable: true, value: {
    request: async (_: string, run: () => Promise<unknown>) => run(),
  } })
  axios.defaults.adapter = async config => { calls.push(config); return transport(config) }
  await import('./installClientSession')
  api = (await import('./client')).default
  useLogin = (await import('@/hooks/useAuth')).useLogin
  performSessionLogout = (await import('@/lib/authSession')).performSessionLogout
})
afterAll(() => {
  if (originalLocks) Object.defineProperty(navigator, 'locks', originalLocks)
  else Reflect.deleteProperty(navigator, 'locks')
  vi.unstubAllGlobals()
})
beforeEach(() => {
  localStorage.clear()
  calls.length = 0
  vi.clearAllMocks()
  useAuthStore.getState().logout()
  useAuthStore.getState().login('A-access', 'A-refresh', user)
  useCompanyStore.setState({ companyId: 1, companyName: null })
  window.location.hash = '#/dashboard'
  transport = async config => {
    if (config.url === '/auth/login') return ok(config, { token: 'B-access', refreshToken: 'B-refresh', user: { ...user, id: 2, username: 'B' } })
    if (config.url === '/auth/refresh') return ok(config, { token: 'renewed', refreshToken: 'rotated' })
    return ok(config)
  }
})
afterEach(async () => {
  await act(async () => { root?.unmount(); root = undefined; queryClient.clear() })
  document.body.innerHTML = ''
})

test('ERP 登录不借用也不清理 PDA 票据，保留原打印机同步流程', async () => {
  const { saveDeviceSession, getDeviceSession, clearDeviceSession } = await import('@/lib/pdaDeviceBinding')
  const { syncPdaLabelPrinterBinding } = await import('@/lib/pdaRuntime')
  const { ensureDeviceSession } = await import('@/api/pda-session')
  await saveDeviceSession({ token: 'fixture', warehouseId: 1, expiresAt: null, scopes: [] })
  try {
    await mount(<LoginProbe />)
    await loginAsB()
    expect(calls.map(c => c.url)).toEqual(['/auth/login'])
    expect(calls[0].headers.has('X-PDA-Session')).toBe(false)
    expect(calls[0].headers.has('X-Client')).toBe(false)
    expect(getDeviceSession()?.warehouseId).toBe(1)
    expect(ensureDeviceSession).not.toHaveBeenCalled()
    expect(syncPdaLabelPrinterBinding).toHaveBeenCalledOnce()
  } finally {
    await clearDeviceSession({ resetKnownWarehouse: true })
  }
})

test('服务端明确撤销登录后，统一退出清除缓存并且仅作废一次原会话', async () => {
  queryClient.setQueryData(['private'], 'A')
  transport = async config => {
    if (config.url === '/auth/logout') return ok(config)
    throw failure(config, 401, 'AUTH_SESSION_INVALID')
  }
  await expect(api.get('/private')).rejects.toMatchObject({ status: 401, code: 'AUTH_SESSION_INVALID' })
  expect(useAuthStore.getState().isAuthenticated).toBe(false)
  expect(queryClient.getQueryData(['private'])).toBeUndefined()
  expect(calls.map(c => c.url)).toEqual(['/private', '/auth/logout'])
  expect(JSON.parse(calls[1].data)).toEqual({ refreshToken: 'A-refresh' })
})

test.each([401, 200, 403, 500])('真实退出和登录 hook 后，旧请求迟到 %s 不重放也不污染新会话', async status => {
  await mount(<LoginProbe />)
  const gate = deferred()
  const fallback = transport
  transport = async config => {
    if (config.url === '/sale/901') {
      if (config.headers.Authorization === 'Bearer A-access') {
        await gate.promise
        if (status !== 200) throw failure(config, status, status === 403 ? 'PDA_SESSION_REQUIRED' : undefined)
      }
      return ok(config)
    }
    return fallback(config)
  }
  const pending = api.delete('/sale/901').catch(error => error)
  await vi.waitFor(() => expect(calls.some(c => c.url === '/sale/901')).toBe(true))
  await act(async () => { performSessionLogout(); await new Promise(resolve => setTimeout(resolve, 5)) })
  await loginAsB()
  await act(async () => { gate.release(); await pending })
  expect(axios.isCancel(await pending)).toBe(true)
  expect(calls.filter(c => c.url === '/sale/901')).toHaveLength(1)
  expect(calls.filter(c => c.url === '/auth/refresh')).toHaveLength(0)
  expect(useAuthStore.getState().user?.username).toBe('B')
  expect(useAuthStore.getState().token).toBe('B-access')
})

test('同一会话续期不取消迟到成功结果，多个401共用续期', async () => {
  const gate = deferred()
  const successGate = deferred()
  const fallback = transport
  transport = async config => {
    if (config.url === '/earlier-success') { await successGate.promise; return ok(config, 'earlier') }
    if (config.url === '/auth/refresh') { await gate.promise; return fallback(config) }
    if (config.url?.startsWith('/write') && config.headers.Authorization === 'Bearer A-access') throw failure(config)
    return fallback(config)
  }
  const success = api.get('/earlier-success')
  const writes = [api.post('/write/1'), api.post('/write/2')]
  await vi.waitFor(() => expect(calls.some(c => c.url === '/auth/refresh')).toBe(true))
  gate.release()
  await Promise.all(writes)
  successGate.release()
  await expect(success).resolves.toMatchObject({ data: { data: 'earlier' } })
  expect(calls.filter(c => c.url === '/auth/refresh')).toHaveLength(1)
})

test.each([false, true])('退出并重新登录后，已在途续期失败=%s 不覆盖新会话', async fails => {
  await mount(<LoginProbe />)
  const gate = deferred()
  const fallback = transport
  transport = async config => {
    if (config.url === '/auth/refresh') { await gate.promise; if (fails) throw failure(config); return fallback(config) }
    if (config.url === '/old') throw failure(config)
    return fallback(config)
  }
  const pending = api.post('/old').catch(error => error)
  await vi.waitFor(() => expect(calls.some(c => c.url === '/auth/refresh')).toBe(true))
  await act(async () => { performSessionLogout(); await new Promise(resolve => setTimeout(resolve, 5)) })
  await loginAsB()
  await act(async () => { gate.release(); await pending })
  expect(axios.isCancel(await pending)).toBe(true)
  expect(useAuthStore.getState().token).toBe('B-access')
  expect(calls.filter(c => c.url === '/old')).toHaveLength(1)
})

test('会话代次仅在真实登录/退出变化，正常续期和持久化不改变归属', () => {
  const original = useAuthStore.getState().sessionGeneration
  useAuthStore.getState().setTokens('rotated-access', 'rotated-refresh')
  expect(useAuthStore.getState().sessionGeneration).toBe(original)
  expect(JSON.parse(sessionStorage.getItem('flowcube-auth-v3')!).state).not.toHaveProperty('sessionGeneration')
  useAuthStore.getState().logout()
  expect(useAuthStore.getState().sessionGeneration).toBe(original + 1)
  useAuthStore.getState().login('rotated-access', 'rotated-refresh', user)
  expect(useAuthStore.getState().sessionGeneration).toBe(original + 2)
})

test('调用后立即退出和同token重新登录也不把旧请求发送到新会话', async () => {
  const gate = deferred()
  transport = async config => { await gate.promise; throw failure(config) }
  const pending = api.post('/write-immediate').catch(error => error)
  useAuthStore.getState().logout()
  useAuthStore.getState().login('A-access', 'A-refresh', user)
  gate.release()
  expect(axios.isCancel(await pending)).toBe(true)
  expect(calls.map(c => c.url)).toEqual(['/write-immediate'])
})

test.each([false, true])('设备换票等待期间切换会话=%s，重试只属于原会话', async changeSession => {
  const { ensureDeviceSession } = await import('@/api/pda-session')
  const gate = deferred()
  vi.mocked(ensureDeviceSession).mockImplementationOnce(async () => { await gate.promise; return { token: 'device-new', expiresAt: '2099-01-01', deviceId: 1, warehouseId: 1, scopes: [] } })
  transport = async config => {
    if (config.headers['X-PDA-Session'] !== 'device-new') throw failure(config, 403, 'PDA_SESSION_REQUIRED')
    return ok(config)
  }
  const pending = api.post('/pda-write').catch(error => error)
  await vi.waitFor(() => expect(ensureDeviceSession).toHaveBeenCalledOnce())
  if (changeSession) { useAuthStore.getState().logout(); useAuthStore.getState().login('B-access', 'B-refresh', { ...user, id: 2 }) }
  gate.release()
  expect(axios.isCancel(await pending)).toBe(changeSession)
  expect(calls.filter(c => c.url === '/pda-write')).toHaveLength(changeSession ? 1 : 2)
})

test('上一次登录的设备初始化晚到，不覆盖后来登录的用户名记忆', async () => {
  const { syncPdaLabelPrinterBinding } = await import('@/lib/pdaRuntime')
  const gate = deferred()
  vi.mocked(syncPdaLabelPrinterBinding).mockImplementationOnce(async () => { await gate.promise; return null })
  await mount(<LoginProbe />)
  let earlier!: Promise<unknown>
  await act(async () => { earlier = login.mutateAsync({ username: 'A', password: 'local-only' }); await new Promise(resolve => setTimeout(resolve, 5)) })
  await act(async () => { performSessionLogout(); await new Promise(resolve => setTimeout(resolve, 5)) })
  await loginAsB()
  expect(localStorage.getItem('flowcube-saved-username')).toBe('B')
  await act(async () => { gate.release(); await earlier })
  expect(localStorage.getItem('flowcube-saved-username')).toBe('B')
})

test('同会话已正常换令牌后，旧业务首次401仍可续期并重放', async () => {
  const gate = deferred()
  const fallback = transport
  transport = async config => {
    if (config.url === '/late-401' && config.headers.Authorization === 'Bearer A-access') { await gate.promise; throw failure(config) }
    return fallback(config)
  }
  const pending = api.post('/late-401')
  useAuthStore.getState().setTokens('already-renewed', 'already-rotated')
  gate.release()
  await expect(pending).resolves.toMatchObject({ data: { data: 'ok' } })
  expect(calls.filter(c => c.url === '/late-401')).toHaveLength(2)
  expect(useAuthStore.getState().isAuthenticated).toBe(true)
})

test.each([false,true])('切服往返后忽略原请求的成功或失败（错误=%s）', async fails => {
  const gate = deferred(), {setApiClientBaseURL} = await import('./client')
  transport = async config => {
    await gate.promise
    if (fails) throw failure(config,403,'PDA_SESSION_REQUIRED')
    return ok(config)
  }
  const result = api.get('/fixture',{skipGlobalError:true}).catch(e=>e)
  setApiClientBaseURL('/other-api')
  setApiClientBaseURL('/api')
  gate.release()
  expect(axios.isCancel(await result)).toBe(true)
  expect((await import('./pda-session')).ensureDeviceSession).not.toHaveBeenCalled()
})

test('切服和退出均清除账套，续期保持原账套和销售、退款归属', async () => {
  const {setApiClientBaseURL} = await import('./client')
  const reorder = await import('@/lib/saleReorder'), refund = await import('@/lib/supplierRefundRecovery')
  const r = reorder.captureReorderOwner(), f = refund.captureRefundOwner()
  useCompanyStore.getState().setCompany(3,'旧账套')
  useAuthStore.getState().setTokens('rotated','rotated-r')
  expect(reorder.reorderOwnerCurrent(r)).toBe(true)
  expect(refund.refundOwnerCurrent(f)).toBe(true)
  expect(useCompanyStore.getState().companyId).toBe(3)
  useAuthStore.getState().logout()
  expect(useCompanyStore.getState().companyId).toBe(1)
  useCompanyStore.getState().setCompany(5,'旧服务器')
  setApiClientBaseURL('/other-api')
  try { expect(useCompanyStore.getState().companyId).toBe(1) } finally {setApiClientBaseURL('/api')}
})

test('损坏的持久化账套选择不能变成请求头', async()=>{
  localStorage.setItem('flowcube-accounting-company', JSON.stringify({state:{companyId:-2,companyName:'损坏'},version:0}))
  await useCompanyStore.persist.rehydrate()
  expect(useCompanyStore.getState()).toMatchObject({companyId:1,companyName:null})
})

test('设备票据错误未附请求基址时使用当前 API', async () => {
  const { ensureDeviceSession } = await import('./pda-session')
  vi.mocked(ensureDeviceSession).mockResolvedValueOnce({ token: 'renewed-device', expiresAt: null, warehouseId: 1, scopes: [] })
  transport = async config => {
    if (calls.length === 1) throw failure({ ...config, baseURL: undefined }, 403, 'PDA_SESSION_REQUIRED')
    return ok(config)
  }
  await api.get('/fixture')
  expect(ensureDeviceSession).toHaveBeenCalledOnce()
  expect(calls.map(c => c.baseURL)).toEqual(['/api', '/api'])
})

test.each([401, 403])('同一 API 路径的相对及绝对地址可处理 %s 并重试一次', async status => {
  const { ensureDeviceSession } = await import('./pda-session')
  if (status === 403) vi.mocked(ensureDeviceSession).mockResolvedValueOnce({ token: 'renewed-device', expiresAt: null, warehouseId: 1, scopes: [] })
  const fallback = transport
  transport = async config => {
    if (config.url !== '/fixture') return fallback(config)
    if (calls.filter(request => request.url === '/fixture').length === 1) {
      throw failure(config, status, status === 401 ? 'AUTH_TOKEN_EXPIRED' : 'PDA_SESSION_REQUIRED')
    }
    return ok(config)
  }
  const baseURL = new URL('/api/', window.location.href).href
  const result = await api.get('/fixture', { baseURL, skipGlobalError: true })
  expect(result.status).toBe(200)
  expect(calls.filter(c => c.url === '/fixture').map(c => c.baseURL)).toEqual([baseURL, baseURL])
  expect(calls.filter(c => c.url === '/auth/refresh')).toHaveLength(status === 401 ? 1 : 0)
  expect(ensureDeviceSession).toHaveBeenCalledTimes(status === 403 ? 1 : 0)
})

test.each([
  [401, '/other-api'], [403, '/other-api'],
  [401, 'https://other.test/api'], [403, 'https://other.test/api'],
] as const)('收到 %s 时拒绝不同端点 %s 的认证结果', async (status, baseURL) => {
  transport = async config => { throw failure(config, status, status === 401 ? 'AUTH_SESSION_INVALID' : 'PDA_SESSION_REQUIRED') }
  const outcome = await api.get('/fixture', { baseURL, skipGlobalError: true }).catch(error => error)
  expect(axios.isCancel(outcome)).toBe(true)
  expect(calls).toHaveLength(1)
  expect(useAuthStore.getState().token).toBe('A-access')
  expect((await import('./pda-session')).ensureDeviceSession).not.toHaveBeenCalled()
})

test('审批操作已固定权限范围，撤权再恢复也不能发起原写入', async () => {
  const { getOperatorAccessRevision } = await import('@/lib/operatorAccess')
  const config = { _operatorAccessRevision: getOperatorAccessRevision() }
  useAuthStore.getState().updateUser({ roleId: 4 })
  useAuthStore.getState().updateUser({ roleId: user.roleId })
  const outcome = await api.post('/import/stock-batches/19/approve', {}, config).catch(e => e)
  expect(axios.isCancel(outcome)).toBe(true)
  expect(calls).toHaveLength(0)
})

test.each([200, 401, 409])('撤权并恢复后忽略在途审批响应 %i，不触发刷新或重放', async status => {
  const { getOperatorAccessRevision } = await import('@/lib/operatorAccess')
  const gate = deferred(), sent = deferred()
  transport = async config => {
    if (config.url !== '/import/stock-batches') return ok(config)
    sent.release()
    await gate.promise
    if (status !== 200) throw failure(config, status)
    return ok(config)
  }
  const pending = api.get('/import/stock-batches', { _operatorAccessRevision: getOperatorAccessRevision() }).catch(e => e)
  await sent.promise
  useAuthStore.getState().updateUser({ permissions: ['approve'] })
  useAuthStore.getState().updateUser({ permissions: user.permissions })
  gate.release()
  expect(axios.isCancel(await pending)).toBe(true)
  expect(calls).toHaveLength(1)
  expect(useAuthStore.getState().user?.id).toBe(user.id)
})

test('审批等待期间续票并调整权限顺序，同权限的原请求可以完成', async () => {
  const { getOperatorAccessRevision } = await import('@/lib/operatorAccess')
  useAuthStore.getState().updateUser({ permissions: ['read', 'approve'] })
  const config = { _operatorAccessRevision: getOperatorAccessRevision() }
  useAuthStore.getState().setTokens(crypto.randomUUID(), null)
  useAuthStore.getState().updateUser({ permissions: ['approve', 'read'] })
  await api.get('/import/stock-batches', config)
  expect(calls).toHaveLength(1)
})
