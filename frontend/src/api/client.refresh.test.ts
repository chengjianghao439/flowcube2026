import axios, { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

const session = vi.hoisted(() => ({ sessionGeneration: 0, token: 'old' as string | null, refreshToken: 'refresh' as string | null, setTokens: vi.fn(), logout: vi.fn() }))
vi.mock('@/store/authStore', () => ({ useAuthStore: { getState: () => session } }))
vi.mock('@/store/companyStore', () => ({ useCompanyStore: { getState: () => company } }))
vi.mock('@/lib/platform', () => ({ IS_CAPACITOR_PDA: false }))
vi.mock('@/lib/authSession', () => ({ performSessionLogout: session.logout }))
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }))
vi.mock('@/config/api', () => ({ hasUserConfiguredApiOrigin: () => true }))
vi.mock('@/lib/pdaDeviceBinding', () => ({ getDeviceSession: () => null }))
vi.mock('./pda-session', () => ({ ensureDeviceSession: vi.fn(), renewDeviceSession: vi.fn() }))

const company = vi.hoisted(() => ({ companyId: 1 }))
const requests: InternalAxiosRequestConfig[] = []
let failRefresh = false
let failReplay = false
let rejectRefresh: ((config: InternalAxiosRequestConfig) => AxiosError) | undefined
let nextRefreshPause: Promise<void> | null = null
function unauthorized(config: InternalAxiosRequestConfig, code?: string) {
  return new AxiosError('unauthorized', 'ERR_BAD_REQUEST', config, undefined,
    { data: { message: 'unauthorized', code }, status: 401, statusText: 'Unauthorized', config, headers: {} })
}
beforeEach(async () => {
  vi.resetModules()
  vi.clearAllMocks()
  session.sessionGeneration = 1
  session.token = 'old'
  session.refreshToken = 'refresh'
  session.setTokens.mockImplementation((token: string, refresh: string) => { session.token = token; session.refreshToken = refresh })
  company.companyId = 1
  requests.length = 0
  failRefresh = false
  failReplay = false
  rejectRefresh = undefined
  nextRefreshPause = null
  axios.defaults.adapter = async config => {
    requests.push({ ...config, headers: new AxiosHeaders(config.headers) })
    if (config.url?.endsWith('/auth/refresh')) {
      const pause = nextRefreshPause
      nextRefreshPause = null
      if (pause) await pause
      await new Promise(resolve => setTimeout(resolve, 5))
      if (failRefresh) throw unauthorized(config, 'AUTH_REFRESH_INVALID')
      if (rejectRefresh) throw rejectRefresh(config)
      return { data: { data: { token: 'new', refreshToken: 'next' } }, status: 200, statusText: 'OK', headers: {}, config }
    }
    if (config.headers.Authorization !== 'Bearer new') throw unauthorized(config)
    if (failReplay) throw unauthorized(config, 'AUTH_SESSION_INVALID')
    return { data: 'ok', status: 200, statusText: 'OK', headers: {}, config }
  }
  await import('./installClientSession')
})

afterEach(() => vi.unstubAllGlobals())

test.each([
  [409, 'PURCHASE_EDIT_BASELINE_CONFLICT', true, false],
  [409, 'PURCHASE_EDIT_BASELINE_CONFLICT', false, true],
  [409, 'REQUEST_BODY_CONFLICT', true, true],
  [400, 'BUSINESS_ERROR', true, true],
  [403, 'FORBIDDEN', true, true],
  [500, 'PURCHASE_EDIT_BASELINE_CONFLICT', true, true],
] as const)('采购保存 %i %s 带明细版本 %s 时，全局提示为 %s', async (status, code, bound, global) => {
  const { toast } = await import('@/lib/toast')
  const { default: api } = await import('./client')
  const { updatePurchaseApi } = await import('./purchase')
  const adapter = vi.fn(async (config: InternalAxiosRequestConfig) => {
    throw new AxiosError('采购保存失败', 'ERR_BAD_REQUEST', config, undefined,
      { data: { message: '合成保存失败', code }, status, statusText: 'Error', config, headers: {} })
  })
  api.defaults.adapter = adapter
  await expect(updatePurchaseApi(9, {
    ...(bound ? { expectedEditFingerprint: 'a'.repeat(64) } : {}),
    supplierId: 1, supplierName: '合成供应商', warehouseId: 2, warehouseName: '测试仓', items: [],
  })).rejects.toMatchObject({ status, code })
  expect(adapter).toHaveBeenCalledTimes(1)
  expect(toast.error).toHaveBeenCalledTimes(global ? 1 : 0)
})

test.each([
  ['browser', '/api'],
  ['desktop file origin', 'https://erp.example.test/api'],
  ['PDA localhost origin', 'https://pda.example.test/api'],
])('%s refresh uses the active API base and bounded timeout', async (_name, baseURL) => {
  const { default: api } = await import('./client')
  api.defaults.baseURL = baseURL
  api.defaults.timeout = 12345
  await api.get('/orders')
  const refresh = requests.find(r => r.url?.endsWith('/auth/refresh'))!
  expect(axios.getUri(refresh)).toBe(`${baseURL}/auth/refresh`)
  expect(refresh.timeout).toBe(12345)
  expect(session.logout).not.toHaveBeenCalled()
})

test('runtime API changes are used by the next refresh', async () => {
  const { default: api } = await import('./client')
  api.defaults.baseURL = 'https://first.example.test/api'
  await api.get('/orders')
  session.token = 'old'
  session.refreshToken = 'second-server-refresh'
  api.defaults.baseURL = 'https://second.example.test/api'
  await api.get('/orders')
  expect(requests.filter(r => r.url?.endsWith('/auth/refresh')).map(r => axios.getUri(r)))
    .toEqual(['https://first.example.test/api/auth/refresh', 'https://second.example.test/api/auth/refresh'])
})

test('concurrent 401 responses share one refresh and all replay', async () => {
  const { default: api } = await import('./client')
  await Promise.all([api.get('/one'), api.get('/two'), api.get('/three')])
  expect(requests.filter(r => r.url?.endsWith('/auth/refresh'))).toHaveLength(1)
  expect(requests.filter(r => r.headers.Authorization === 'Bearer new')).toHaveLength(3)
})

test.each(['refresh', 'replay'])('401 in %s terminates without a refresh loop', async failure => {
  const { default: api } = await import('./client')
  failRefresh = failure === 'refresh'
  failReplay = failure === 'replay'
  await expect(api.get('/orders')).rejects.toMatchObject({ status: 401 })
  expect(requests.filter(r => r.url?.endsWith('/auth/refresh'))).toHaveLength(1)
  expect(session.logout).toHaveBeenCalledOnce()
})

test.each(['refresh', null])('打印工作站凭据401保留ERP会话（refreshToken=%s）', async refreshToken => {
  session.refreshToken = refreshToken
  const { default: api, ApiClientError } = await import('./client')
  api.defaults.adapter = async config => {
    requests.push(config)
    throw new AxiosError('print credential invalid', 'ERR_BAD_REQUEST', config, undefined, {
      data: { success: false, code: 'PRINT_CLIENT_CREDENTIAL_INVALID', message: '打印工作站凭据无效' },
      status: 401, statusText: 'Unauthorized', config, headers: {},
    })
  }
  const error = await api.post('/printers/clients/heartbeat', {}, {
    headers: { 'X-Client-Id': 'desktop:test', 'X-Print-Client-Credential': 'invalid-fixture' },
    skipGlobalError: true,
  }).catch(error => error)
  expect(error).toBeInstanceOf(ApiClientError)
  expect(error).toMatchObject({ status: 401, code: 'PRINT_CLIENT_CREDENTIAL_INVALID', message: '打印工作站凭据无效' })
  expect(requests).toHaveLength(1)
  expect(session.setTokens).not.toHaveBeenCalled()
  expect(session.logout).not.toHaveBeenCalled()
  expect(session.token).toBe('old')
  expect(session.refreshToken).toBe(refreshToken)
})

test.each(['refresh', null])('原业务恢复请求禁止自动重放时401保留ERP会话（refreshToken=%s）', async refreshToken => {
  session.refreshToken = refreshToken
  const { default: api } = await import('./client')
  await expect(api.post('/sale', {}, { automaticReplay: false })).rejects.toMatchObject({ status: 401, code: 'UNAUTHORIZED' })
  expect(requests).toHaveLength(1)
  expect(session.setTokens).not.toHaveBeenCalled()
  expect(session.logout).not.toHaveBeenCalled()
  expect(session.token).toBe('old')
  expect(session.refreshToken).toBe(refreshToken)
})

test('a 401 without a refresh token does not poison refresh after a later login', async () => {
  const { default: api } = await import('./client')
  session.refreshToken = null
  await expect(api.get('/orders')).rejects.toMatchObject({ status: 401 })
  session.token = 'old'
  session.refreshToken = 'new-login-refresh'
  await expect(api.get('/orders')).resolves.toMatchObject({ data: 'ok' })
  expect(requests.filter(r => r.url?.endsWith('/auth/refresh'))).toHaveLength(1)
})

test.each([
  ['logout', false], ['new login', false], ['logout', true], ['new login', true],
] as const)('a pending refresh after %s (refresh fails=%s) cannot replace or log out the current session', async (change, refreshFails) => {
  const { default: api } = await import('./client')
  let release!: () => void
  nextRefreshPause = new Promise(resolve => { release = resolve })
  const oldRequest = api.get('/orders').catch(error => error)
  await vi.waitFor(() => expect(requests.some(r => r.url?.endsWith('/auth/refresh'))).toBe(true))
  session.sessionGeneration += 1
  session.token = change === 'logout' ? null : 'other-access'
  session.refreshToken = change === 'logout' ? null : 'other-refresh'
  failRefresh = refreshFails
  release()
  expect(axios.isCancel(await oldRequest)).toBe(true)
  expect(session.setTokens).not.toHaveBeenCalled()
  expect(session.logout).not.toHaveBeenCalled()
  expect(session.token).toBe(change === 'logout' ? null : 'other-access')
  expect(requests.filter(r => r.url === '/orders')).toHaveLength(1)
})

test('a new session can refresh while the previous session refresh is still pending', async () => {
  const { default: api } = await import('./client')
  let release!: () => void
  nextRefreshPause = new Promise(resolve => { release = resolve })
  const oldRequest = api.get('/old-session').catch(error => error)
  await vi.waitFor(() => expect(requests.some(r => r.url?.endsWith('/auth/refresh'))).toBe(true))
  session.sessionGeneration += 1
  session.token = 'other-access'
  session.refreshToken = 'other-refresh'
  const currentRequest = api.get('/current-session').catch(error => error)
  try {
    await vi.waitFor(() => expect(requests.filter(r => r.url?.endsWith('/auth/refresh'))).toHaveLength(2))
    expect(await currentRequest).toMatchObject({ data: 'ok' })
  } finally { release(); await oldRequest; await currentRequest }
  expect(session.setTokens).toHaveBeenCalledOnce()
  expect(session.logout).not.toHaveBeenCalled()
})

test('会计导出续期保留原账套及二进制参数，返回主账套不沿用旧头', async () => {
  const { default: api } = await import('./client')
  company.companyId = 2
  await api.get('/export/fixed-assets', { responseType: 'blob' })
  expect(requests.filter(r => r.url === '/export/fixed-assets').map(r => [r.headers['X-Company-Id'], r.responseType])).toEqual([['2', 'blob'], ['2', 'blob']])
  company.companyId = 1
  await api.get('/accounting/vouchers', { headers: { 'X-Company-Id': '2' } })
  expect(requests.at(-1)?.headers['X-Company-Id']).toBe('1')
})

test('续期中切换账套取消旧请求，不重放到新账套', async () => {
  const { default: api } = await import('./client')
  let release!: () => void
  nextRefreshPause = new Promise(resolve => { release = resolve })
  company.companyId = 2
  const request = api.get('/export/fixed-assets', { responseType: 'blob' }).catch(e => e)
  try {
    await vi.waitFor(() => expect(requests.some(r => r.url === '/auth/refresh')).toBe(true))
    company.companyId = 1
  } finally { release() }
  expect(axios.isCancel(await request)).toBe(true)
  expect(requests.filter(r => r.url === '/export/fixed-assets')).toHaveLength(1)
})

test('旧账套迟到的成功响应不能进入新账套页面', async () => {
  const { default: api } = await import('./client')
  let release!: () => void
  const pause = new Promise<void>(resolve => { release = resolve })
  let started = false
  api.defaults.adapter = async config => { started = true; await pause; return { data: 'old', status: 200, statusText: 'OK', headers: {}, config } }
  company.companyId = 2
  const request = api.get('/fixed-assets').catch(e => e)
  try { await vi.waitFor(() => expect(started).toBe(true)); company.companyId = 1 } finally { release() }
  expect(axios.isCancel(await request)).toBe(true)
})

test('列表自动取齐，旧 URL 页码失效，所有批次保持筛选与账套', async () => {
  const { default: api, payloadClient } = await import('./client')
  api.defaults.adapter = async config => {
    requests.push(config)
    const p = Number(config.params.page)
    const pageSize = Number(config.params.pageSize)
    return {config,status:200,statusText:'OK',headers:{},data:{success:true,data:{list:Array.from({length:p===1?200:5},(_,i)=>({id:(p-1)*pageSize+i})),pagination:{page:p,pageSize,total:205},summary:{amount:123}}}}
  }
  const response = await payloadClient.get<{list:unknown[];summary:{amount:number}}>('/accounting/invoices?page=9&pageSize=20&keyword=%E5%AE%A2%E6%88%B7', {params:{warehouseId:7}})
  expect(response.list).toHaveLength(205)
  expect(response.summary.amount).toBe(123)
  expect(requests.map(r=>r.params.page)).toEqual([1,2])
  expect(requests.every(r=>r.params.warehouseId===7 && r.headers['X-Company-Id']==='1')).toBe(true)
  expect(requests[0].url).not.toContain('page=9')
  expect(requests[1].url).toContain('keyword=')
})

test.each(['session','company'])('完整列表读取中 %s 改变，不再接入新范围续批', async kind => {
  const { default: api, payloadClient } = await import('./client')
  api.defaults.adapter = async config => {
    requests.push(config)
    if(kind==='session') session.sessionGeneration++
    else company.companyId=2
    return {config,status:200,statusText:'OK',headers:{},data:{success:true,data:{list:[{id:1}],pagination:{page:1,pageSize:1,total:2}}}}
  }
  await expect(payloadClient.get('/accounting/invoices',{params:{page:1,pageSize:20}})).rejects.toThrow()
  expect(requests).toHaveLength(1)
})

const refreshRequests = () => requests.filter(request => request.url === '/auth/refresh')

test.each(['503', 'timeout', 'network after dispatch'])('refresh %s retains the session and never reuses an uncertain rotation token', async failure => {
  rejectRefresh = config => {
    if (failure === '503') {
      return new AxiosError('upstream unavailable', 'ERR_BAD_RESPONSE', config, undefined, {
        data: {}, status: 503, statusText: 'Service Unavailable', config, headers: {},
      })
    }
    return new AxiosError(failure, failure === 'timeout' ? 'ECONNABORTED' : 'ERR_NETWORK', config)
  }
  const { default: api } = await import('./client')
  await expect(api.post('/write', { value: '草稿' })).rejects.toMatchObject({ code: 'AUTH_REFRESH_OUTCOME_UNKNOWN' })
  await expect(api.get('/same-session')).rejects.toMatchObject({ code: 'AUTH_REFRESH_OUTCOME_UNKNOWN' })
  expect(refreshRequests()).toHaveLength(1)
  expect(requests.filter(request => request.url === '/write')).toHaveLength(1)
  expect(session.token).toBe('old')
  expect(session.refreshToken).toBe('refresh')
  expect(session.logout).not.toHaveBeenCalled()
})

test('known offline state retains the session without consuming rotation and can recover when online', async () => {
  vi.stubGlobal('navigator', { onLine: false })
  const { default: api } = await import('./client')
  await expect(api.get('/orders')).rejects.toMatchObject({ code: 'AUTH_REFRESH_UNAVAILABLE' })
  expect(refreshRequests()).toHaveLength(0)
  expect(session.logout).not.toHaveBeenCalled()
  vi.stubGlobal('navigator', { onLine: true })
  await expect(api.get('/orders')).resolves.toMatchObject({ data: 'ok' })
  expect(refreshRequests()).toHaveLength(1)
})

test('code-less gateway 401 from refresh does not establish a session revocation', async () => {
  rejectRefresh = config => unauthorized(config)
  const { default: api } = await import('./client')
  await expect(api.get('/orders')).rejects.toMatchObject({ code: 'AUTH_REFRESH_OUTCOME_UNKNOWN' })
  expect(session.logout).not.toHaveBeenCalled()
})

test('explicit access-session revocation exits without sending another rotation request', async () => {
  const { default: api } = await import('./client')
  api.defaults.adapter = async config => { throw unauthorized(config, 'AUTH_SESSION_INVALID') }
  await expect(api.get('/orders')).rejects.toMatchObject({ status: 401, code: 'AUTH_SESSION_INVALID' })
  expect(refreshRequests()).toHaveLength(0)
  expect(session.logout).toHaveBeenCalledOnce()
})

test('an older business 401 after a successful rotation reuses the new access token without rotating again', async () => {
  const { default: api } = await import('./client')
  const adapter = api.defaults.adapter as typeof axios.defaults.adapter
  if (typeof adapter !== 'function') throw new Error('缺少测试传输')
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  api.defaults.adapter = async config => {
    if (config.url === '/slow' && config.headers.Authorization === 'Bearer old') {
      await wait
      throw unauthorized(config, 'AUTH_TOKEN_EXPIRED')
    }
    return adapter(config)
  }
  const slow = api.get('/slow')
  await api.get('/fast')
  release()
  await expect(slow).resolves.toMatchObject({ data: 'ok' })
  expect(refreshRequests()).toHaveLength(1)
})
