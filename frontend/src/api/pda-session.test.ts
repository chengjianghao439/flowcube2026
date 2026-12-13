// @vitest-environment jsdom
import axios, { AxiosError, type AxiosAdapter, type InternalAxiosRequestConfig } from 'axios'
import { beforeAll, beforeEach, afterEach, expect, test, vi } from 'vitest'
import { useAuthStore } from '@/store/authStore'
import { clearDeviceBinding, clearDeviceSession, getDeviceBindingGeneration, getDeviceCredential, getDeviceSession, getPendingWarehouseChoice, initDeviceBinding, saveDeviceCredential, saveDeviceSession } from '@/lib/pdaDeviceBinding'
import type { User } from '@/types'

vi.mock('@/lib/platform', () => ({ IS_CAPACITOR_PDA: false }))
vi.mock('@/config/api', () => ({ hasUserConfiguredApiOrigin: () => true }))
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }))

const user: User = { id: 1, username: 'A', realName: 'A', roleId: 1, roleName: 'test' }
let transport: AxiosAdapter
let ensureDeviceSession: typeof import('./pda-session').ensureDeviceSession
let renewDeviceSession: typeof import('./pda-session').renewDeviceSession
const calls: InternalAxiosRequestConfig[] = []
const capabilityPath = '/system/client-capabilities'
function declaration(config: InternalAxiosRequestConfig, data: unknown) {
  return { ...ok(config, ''), data: { success: true, data } }
}
const session = (token: string) => ({ token, warehouseId: 1, expiresAt: null, scopes: [] })
function ok(config: InternalAxiosRequestConfig, token: string) {
  return { config, data: { success: true, data: { session_token: token, warehouse_id: 1, expires_at: null, scopes: [] } }, status: 200, statusText: 'OK', headers: {} }
}
function deferred() { let release!: () => void; const promise = new Promise<void>(resolve => { release = resolve }); return { promise, release } }

beforeAll(async () => {
  axios.defaults.adapter = async config => { calls.push(config); return transport(config) }
  await import('./installClientSession')
  ;({ ensureDeviceSession, renewDeviceSession } = await import('./pda-session'))
  await initDeviceBinding()
})
beforeEach(async () => {
  calls.length = 0
  await clearDeviceBinding()
  await saveDeviceCredential('test-device', 'local-adapter-only')
  await saveDeviceSession(session('A-device'))
  useAuthStore.getState().logout()
  useAuthStore.getState().login('A-access', 'A-refresh', user)
  transport = async config => ok(config, 'renewed-device')
})
afterEach(() => { vi.restoreAllMocks() })

test('旧固定仓换票和续期不读取能力，不带选仓字段', async () => {
  expect((await ensureDeviceSession())?.warehouseId).toBe(1)
  expect((await renewDeviceSession())?.warehouseId).toBe(1)
  expect(calls.map(c => c.url)).toEqual(['/pda/sessions', '/pda/sessions/renew'])
  expect(JSON.parse(calls[0].data)).not.toHaveProperty('warehouse_id')
})

test.each(['已有新登录令牌', '等待登录续期', '成功响应迟到', '同仓续期', '仅票据仓变化'])('设备换票后%s，分拣格分配只可在原仓继续', async scenario => {
  const { autoAssignSortingBinsApi } = await import('./sorting-bins')
  const warehouse = scenario === '同仓续期' ? 1 : 2
  const pending = deferred()
  const generation = getDeviceBindingGeneration()
  useAuthStore.getState().setTokens('old', 'refresh-' + scenario)
  transport = async config => {
    if (config.url === '/pda/sessions') {
      expect(JSON.parse(config.data)).not.toHaveProperty('warehouse_id')
      return declaration(config, { session_token: 'replacement', warehouse_id: warehouse })
    }
    if (config.url === '/auth/refresh') {
      await pending.promise
      return declaration(config, { token: 'new', refreshToken: 'next' })
    }
    if (config.headers.get('Authorization') === 'Bearer old') {
      if (scenario !== '等待登录续期') await pending.promise
      if (scenario !== '成功响应迟到') throw new AxiosError('expired', 'ERR_BAD_REQUEST', config, undefined, {
        ...ok(config, ''), status: 401, data: { code: 'AUTH_TOKEN_EXPIRED' },
      })
    }
    return declaration(config, { assignedCount: 1 })
  }
  const assignment = autoAssignSortingBinsApi('assign-key').catch(error => error)
  if (scenario === '等待登录续期') await vi.waitFor(() => expect(calls.some(c => c.url === '/auth/refresh')).toBe(true))
  await clearDeviceSession()
  if (scenario === '已有新登录令牌' || scenario === '仅票据仓变化') useAuthStore.getState().setTokens('new', 'next')
  if (scenario === '仅票据仓变化') await saveDeviceSession({ ...session('replacement'), warehouseId: warehouse })
  else expect((await ensureDeviceSession())?.warehouseId).toBe(warehouse)
  pending.release()
  const result = await assignment
  const writes = calls.filter(c => c.url === '/sorting-bins/auto-assign')
  const original = ['A-device', 'assign-key', '{}']
  expect(writes.map(c => [c.headers.get('X-PDA-Session'), c.headers.get('X-Request-Key'), c.data]))
    .toEqual(warehouse === 1 ? [original, ['replacement', 'assign-key', '{}']] : [original])
  if (warehouse === 1) expect(result).toEqual({ assignedCount: 1 })
  else expect(axios.isCancel(result)).toBe(true)
  if (scenario !== '仅票据仓变化') expect(getDeviceBindingGeneration() === generation).toBe(warehouse === 1)
})

test('派发时作业仓未知，登录续期不能让旧读写借用后来取得的首张票据', async () => {
  const { autoAssignSortingBinsApi } = await import('./sorting-bins')
  const { default: api } = await import('./client')
  const original = window.location.hash
  const pending = deferred()
  try {
    window.location.hash = '#/pda'
    await clearDeviceSession({ resetKnownWarehouse: true })
    transport = async config => {
      if (config.url === '/pda/sessions') return ok(config, 'first')
      await pending.promise
      if (!config.headers.get('X-PDA-Session')) throw new AxiosError('expired', 'ERR_BAD_REQUEST', config, undefined, {
        ...ok(config, ''), status: 401, data: { code: 'AUTH_TOKEN_EXPIRED' },
      })
      return declaration(config, { assignedCount: 1 })
    }
    const result = Promise.allSettled([api.get('/warehouse-tasks/my'), autoAssignSortingBinsApi('unknown')])
    useAuthStore.getState().setTokens('updated', 'next')
    expect((await ensureDeviceSession())?.warehouseId).toBe(1)
    pending.release()
    expect((await result).map(r => r.status)).toEqual(['rejected', 'rejected'])
    expect(calls.map(c => c.url)).toEqual(['/warehouse-tasks/my', '/sorting-bins/auto-assign', '/pda/sessions'])
  } finally { window.location.hash = original }
})

test('浏览器仅在 PDA 作业路由补端标记，缺票不影响登录、协商或换票', async () => {
  const { default: api } = await import('./client')
  await clearDeviceBinding()
  const original = window.location.hash
  try {
    for (const path of ['/dashboard', '/pda-devices', '/pda', '/pda/stockcheck']) {
      window.location.hash = '#' + path
      await api.get('/warehouse-tasks/my')
    }
    await api.post('/auth/login')
    await api.get(capabilityPath)
    await api.post('/pda/sessions')
    await api.post('/pda/sessions/renew')
    expect(calls.map(c => c.headers.get('X-Client'))).toEqual([
      undefined, undefined, 'pda', 'pda', undefined, undefined, undefined, undefined,
    ])
  } finally { window.location.hash = original }
})

test('请求派发时没有设备和作业仓，迟到的设备拒绝不能借用之后绑定的票据重放写入', async () => {
  const { default: api } = await import('./client')
  await clearDeviceBinding()
  const gate = deferred()
  transport = async config => {
    await gate.promise
    if (!config.headers.get('X-PDA-Session')) throw new AxiosError('missing', 'ERR_BAD_REQUEST', config, undefined, {
      ...ok(config, ''), status: 403, data: { code: 'PDA_SESSION_REQUIRED' },
    })
    return ok(config, 'wrong')
  }
  const request = api.post('/warehouse-tasks/42/complete', { qty: 5 })
  await saveDeviceCredential('new-device', 'local-adapter-only')
  await saveDeviceSession(session('new-ticket'))
  gate.release()
  await expect(request).rejects.toMatchObject({ status: 403 })
  expect(calls).toHaveLength(1)
})

test.each([404, 403, { schemaVersion: 2, sharedPdaWarehouse: true }, { schemaVersion: 1 }])('协商不支持切仓时不发换票请求，并保留原仓 (%j)', async value => {
  transport = async config => {
    if (config.url !== capabilityPath) return ok(config, 'fixed')
    if (typeof value !== 'number') return declaration(config, value)
    throw new AxiosError('old', 'ERR_BAD_REQUEST', config, undefined, { ...ok(config, ''), status: value, data: {} })
  }
  expect(await ensureDeviceSession(2)).toBeNull()
  expect(calls.map(c => c.url)).toEqual([capabilityPath])
  expect(getDeviceSession()?.warehouseId).toBe(1)
})

test.each([-1, 1.5, '1', null])('无有效数字作业仓的票据不能保存 (%s)', async warehouseId => {
  transport = async config => declaration(config, { session_token: 'invalid', warehouse_id: warehouseId, scopes: [] })
  expect(await ensureDeviceSession()).toBeNull()
  expect(getDeviceSession()?.warehouseId).toBe(1)
})

test('换票前协商期间服务地址往返变更，不发旧选择', async () => {
  const { setApiClientBaseURL, getApiClientBaseURL } = await import('./client')
  const initial = getApiClientBaseURL()
  const gate = deferred()
  transport = async config => {
    await gate.promise
    return declaration(config, { schemaVersion: 1, sharedPdaWarehouse: true })
  }
  const exchange = ensureDeviceSession(2)
  await vi.waitFor(() => expect(calls.length).toBe(1))
  setApiClientBaseURL('/api-b')
  setApiClientBaseURL(initial)
  gate.release()
  expect(await exchange).toBeNull()
  expect(calls.map(c => c.url)).toEqual([capabilityPath])
})

test('共用设备待选仓时保留凭据，选仓后续期保留选项，切仓清理原仓打印机', async () => {
  const options = [{ id: 1, name: '甲仓', code: 'A' }, { id: 2, name: '乙仓', code: 'B' }]
  transport = async config => {
    if (config.url === capabilityPath) return declaration(config, { schemaVersion: 1, sharedPdaWarehouse: true })
    if (config.url === '/pda/sessions/renew') return ok(config, 'renewed')
    const id = JSON.parse(config.data).warehouse_id
    if (!id) throw new AxiosError('choose', 'ERR_BAD_REQUEST', config, undefined, {
      ...ok(config, ''), status: 409, data: { code: 'PDA_WAREHOUSE_SELECTION_REQUIRED', data: { warehouse_options: options } },
    })
    const response = ok(config, 'selected-' + id)
    Object.assign(response.data.data, { warehouse_id: id, warehouse_options: options })
    return response
  }
  expect(await ensureDeviceSession()).toBeNull()
  expect(getDeviceCredential()).toBeTruthy()
  expect(getDeviceSession()).toBeNull()
  expect(getPendingWarehouseChoice()?.options).toEqual(options)
  expect((await ensureDeviceSession(1))?.warehouseId).toBe(1)
  expect(getPendingWarehouseChoice()).toBeNull()
  expect((await renewDeviceSession())?.warehouseOptions).toEqual(options)
  localStorage.setItem('flowcube:pdaLabelPrinterId', '8')
  expect((await ensureDeviceSession(2))?.warehouseId).toBe(2)
  expect(localStorage.getItem('flowcube:pdaLabelPrinterId')).toBeNull()
})

test('共用设备改回固定仓后，旧选项被拒绝时保留凭据并允许重新获取票据', async () => {
  transport = async config => {
    if (config.url === capabilityPath) return declaration(config, { schemaVersion: 1, sharedPdaWarehouse: true })
    if (!JSON.parse(config.data).warehouse_id) return ok(config, 'fixed')
    throw new AxiosError('changed', 'ERR_BAD_REQUEST', config, undefined, {
      ...ok(config, ''), status: 403, data: { code: 'PDA_WAREHOUSE_MISMATCH', message: '固定仓设备不能切换作业仓库' },
    })
  }
  expect(await ensureDeviceSession(2)).toBeNull()
  expect(getDeviceSession()).toBeNull()
  expect(getPendingWarehouseChoice()?.message).toContain('固定仓')
  expect((await ensureDeviceSession())?.warehouseId).toBe(1)
  expect(getPendingWarehouseChoice()).toBeNull()
})

test.each([false, true])('真实旧心跳迟到失败=%s，不清除新登录换得的设备票据', async fails => {
  const gate = deferred()
  transport = async config => {
    if (config.url === '/pda/sessions/renew') {
      await gate.promise
      if (fails) throw new AxiosError('offline', 'ECONNABORTED', config)
      return ok(config, 'A-late-device')
    }
    return ok(config, 'B-device')
  }
  const oldRenewal = renewDeviceSession()
  await vi.waitFor(() => expect(calls.some(c => c.url === '/pda/sessions/renew')).toBe(true))
  useAuthStore.getState().logout()
  useAuthStore.getState().login('B-access', 'B-refresh', { ...user, id: 2, username: 'B' })
  await ensureDeviceSession()
  expect(getDeviceSession()?.token).toBe('B-device')
  gate.release()
  expect(await oldRenewal).toBeNull()
  expect(getDeviceSession()?.token).toBe('B-device')
})

test('同一登录会话内旧心跳失败，不清除已被换新的设备票据', async () => {
  const gate = deferred()
  transport = async config => { await gate.promise; throw new AxiosError('offline', 'ECONNABORTED', config) }
  const oldRenewal = renewDeviceSession()
  await saveDeviceSession(session('newer-device'))
  gate.release()
  expect(await oldRenewal).toBeNull()
  expect(getDeviceSession()?.token).toBe('newer-device')
})

test('主动取消当前心跳保留仍有效的设备票据', async () => {
  transport = async () => { throw new axios.CanceledError('cancelled') }
  expect(await renewDeviceSession()).toBeNull()
  expect(getDeviceSession()?.token).toBe('A-device')
})

test('当前心跳遇到 403 拒绝时清理旧票据，后续凭据换票可恢复', async () => {
  transport = async config => {
    if (config.url === '/pda/sessions/renew') {
      throw new AxiosError('revoked', 'ERR_BAD_REQUEST', config, undefined, {
        ...ok(config, ''), status: 403, data: { code: 'PDA_SESSION_REQUIRED' },
      })
    }
    return ok(config, 'recovered-device')
  }
  expect(await renewDeviceSession()).toBeNull()
  expect(getDeviceSession()).toBeNull()
  expect((await ensureDeviceSession())?.token).toBe('recovered-device')
  expect(getDeviceSession()?.token).toBe('recovered-device')
})

test('当前心跳遇到瞬时网络超时保留仍有效的设备票据', async () => {
  transport = async config => {
    if (config.url === '/pda/sessions/renew') throw new AxiosError('offline', 'ECONNABORTED', config)
    return ok(config, 'recovered-device')
  }
  expect(await renewDeviceSession()).toBeNull()
  expect(getDeviceSession()?.token).toBe('A-device')
})

test('当前心跳成功保存续期票据', async () => {
  expect((await renewDeviceSession())?.token).toBe('renewed-device')
  expect(getDeviceSession()?.token).toBe('renewed-device')
})

test.each([false, true])('真实旧凭据换票迟到失败=%s，不覆盖新登录票据或清理设备凭据', async fails => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const gate = deferred()
  transport = async config => {
    if (config.headers.Authorization === 'Bearer A-access') {
      await gate.promise
      if (fails) throw new AxiosError('inactive', 'ERR_BAD_REQUEST', config, undefined, { ...ok(config, ''), status: 403, data: { code: 'PDA_DEVICE_NOT_ACTIVE' } })
      return ok(config, 'A-late-device')
    }
    return ok(config, 'B-device')
  }
  const oldEnsure = ensureDeviceSession()
  useAuthStore.getState().logout()
  useAuthStore.getState().login('B-access', 'B-refresh', { ...user, id: 2, username: 'B' })
  expect((await ensureDeviceSession())?.token).toBe('B-device')
  gate.release()
  expect(await oldEnsure).toBeNull()
  expect(getDeviceSession()?.token).toBe('B-device')
  expect(getDeviceCredential()?.deviceCode).toBe('test-device')
})

test('当前设备凭据被服务端明确拒绝时仍清理绑定', async () => {
  transport = async config => { throw new AxiosError('inactive', 'ERR_BAD_REQUEST', config, undefined, { ...ok(config, ''), status: 403, data: { code: 'PDA_DEVICE_NOT_ACTIVE' } }) }
  expect(await ensureDeviceSession()).toBeNull()
  expect(getDeviceSession()).toBeNull()
  expect(getDeviceCredential()).toBeNull()
})

test('同一登录下旧设备心跳迟到成功，无法覆盖新绑定票据', async () => {
  const gate = deferred()
  transport = async config => {
    if (config.url === '/pda/sessions/renew') {
      await gate.promise
      return ok(config, 'old-device-renewal')
    }
    return ok(config, 'new-binding-ticket')
  }
  const oldRenewal = renewDeviceSession()
  await vi.waitFor(() => expect(calls.some(request => request.url === '/pda/sessions/renew')).toBe(true))
  await saveDeviceCredential('new-device', 'fixture-new-device-key')
  expect((await ensureDeviceSession())?.token).toBe('new-binding-ticket')
  gate.release()
  expect(await oldRenewal).toBeNull()
  expect(getDeviceCredential()?.deviceCode).toBe('new-device')
  expect(getDeviceSession()?.token).toBe('new-binding-ticket')
})

test('重新绑定同一设备后，旧代次迟到的凭据拒绝不能清除本次新绑定', async () => {
  const gate = deferred()
  let started = 0
  transport = async config => {
    if (++started === 1) {
      await gate.promise
      throw new AxiosError('inactive', 'ERR_BAD_REQUEST', config, undefined, {
        ...ok(config, ''), status: 403, data: { code: 'PDA_DEVICE_NOT_ACTIVE' },
      })
    }
    return ok(config, 'new-generation-ticket')
  }
  const oldEnsure = ensureDeviceSession()
  await vi.waitFor(() => expect(started).toBe(1))
  await saveDeviceCredential('test-device', 'local-adapter-only')
  expect((await ensureDeviceSession())?.token).toBe('new-generation-ticket')
  gate.release()
  expect(await oldEnsure).toBeNull()
  expect(getDeviceCredential()?.deviceCode).toBe('test-device')
  expect(getDeviceSession()?.token).toBe('new-generation-ticket')
})

test('选择新绑定时立即停止携带旧票据', async () => {
  const persisting = saveDeviceCredential('new-device', 'fixture-new-device-key')
  expect(getDeviceSession()).toBeNull()
  await persisting
  expect(getDeviceCredential()?.deviceCode).toBe('new-device')
})

test('设备密钥错误由设备绑定处理，保留 ERP 登录且不触发令牌轮换', async () => {
  transport = async config => {
    throw new AxiosError('invalid device secret', 'ERR_BAD_REQUEST', config, undefined, {
      ...ok(config, ''), status: 401, data: { code: 'PDA_DEVICE_SECRET_INVALID' },
    })
  }
  const auth = useAuthStore.getState()
  expect(await ensureDeviceSession()).toBeNull()
  expect(getDeviceCredential()).toBeNull()
  expect(calls.map(request => request.url)).toEqual(['/pda/sessions'])
  expect(useAuthStore.getState()).toMatchObject({ token: auth.token, sessionGeneration: auth.sessionGeneration })
})

test('创建设备票据的普通 401 没有设备拒绝证据时保留绑定', async () => {
  transport = async config => {
    throw new AxiosError('upstream unauthorized', 'ERR_BAD_REQUEST', config, undefined, {
      ...ok(config, ''), status: 401, data: {},
    })
  }
  await ensureDeviceSession()
  expect(getDeviceCredential()?.deviceCode).toBe('test-device')
  expect(getDeviceSession()?.token).toBe('A-device')
})

test('旧绑定作业的设备拒绝晚到时不使用新绑定重发作业', async () => {
  const { default: api } = await import('./client')
  const gate = deferred()
  transport = async config => {
    if (config.url === '/warehouse-tasks/42/complete' && config.headers.get('X-PDA-Session') === 'A-device') {
      await gate.promise
      throw new AxiosError('old device ticket invalid', 'ERR_BAD_REQUEST', config, undefined, {
        ...ok(config, ''), status: 403, data: { code: 'PDA_SESSION_REQUIRED' },
      })
    }
    return ok(config, 'new-binding-ticket')
  }
  const oldWrite = api.post('/warehouse-tasks/42/complete', { qty: 5 }).catch(error => error)
  await vi.waitFor(() => expect(calls).toHaveLength(1))
  await saveDeviceCredential('new-device', 'fixture-new-device-key')
  await ensureDeviceSession()
  gate.release()
  expect(axios.isCancel(await oldWrite)).toBe(true)
  expect(calls.map(request => request.url)).toEqual(['/warehouse-tasks/42/complete', '/pda/sessions'])
  expect(getDeviceSession()?.token).toBe('new-binding-ticket')
})

test('同一登录设备的两次并发换票共享一次成功结果', async () => {
  const gate = deferred()
  transport = async config => { await gate.promise; return ok(config,'renewed-device') }
  const first = ensureDeviceSession(), second = ensureDeviceSession()
  gate.release()
  const tickets = await Promise.all([first,second])
  expect(tickets.map(ticket=>ticket?.token)).toEqual(['renewed-device','renewed-device'])
  expect(calls.filter(call=>call.url==='/pda/sessions')).toHaveLength(1)
})

test('原生票据已在内存生效但持久化尚未完成时仍共享原换票', async () => {
  const {secureStorage} = await import('@/lib/secureStorage')
  const gate = deferred()
  const save = vi.spyOn(secureStorage,'setItem').mockImplementation(async () => gate.promise)
  const first = ensureDeviceSession()
  await vi.waitFor(() => expect(save).toHaveBeenCalled())
  const second = ensureDeviceSession()
  gate.release()
  const tickets = await Promise.all([first,second])
  expect(calls).toHaveLength(1)
  expect(tickets.map(item=>item?.token)).toEqual(['renewed-device','renewed-device'])
})

test('切换服务器地址后不复用原服务器设备凭据与票据，且切服重置清除旧登录但保留待核对记录', async () => {
  localStorage.setItem('API_BASE_URL', 'https://custom-a.example.com')
  await saveDeviceCredential('dev-server-a', 'secret-a')
  await saveDeviceSession(session('ticket-a'))
  expect(getDeviceCredential()?.deviceCode).toBe('dev-server-a')
  expect(getDeviceSession()?.token).toBe('ticket-a')

  // 切到另一服务器后，原服务器的凭据与票据立即隔离不可读
  localStorage.setItem('API_BASE_URL', 'https://default-b.example.com')
  expect(getDeviceCredential()).toBeNull()
  expect(getDeviceSession()).toBeNull()

  // 切回原服务器并写入待核对记录后执行 resetSessionForServerSwitch
  localStorage.setItem('API_BASE_URL', 'https://custom-a.example.com')
  localStorage.setItem('pda_pending_request_confirmations', JSON.stringify({ version: 2, userId: 1, records: [{ action: 'warehouse.pack-done', requestKey: 'k-1' }] }))
  const { resetSessionForServerSwitch } = await import('@/lib/authSession')
  await resetSessionForServerSwitch({ redirect: false })

  expect(useAuthStore.getState().isAuthenticated).toBe(false)
  expect(useAuthStore.getState().token).toBeNull()
  expect(useAuthStore.getState().refreshToken).toBeNull()
  expect(getDeviceCredential()).toBeNull()
  expect(getDeviceSession()).toBeNull()
  // 待核对记录保留，防止丢失原服务器未核对操作
  expect(localStorage.getItem('pda_pending_request_confirmations')).toContain('k-1')
  localStorage.removeItem('API_BASE_URL')
  localStorage.removeItem('pda_pending_request_confirmations')
})
