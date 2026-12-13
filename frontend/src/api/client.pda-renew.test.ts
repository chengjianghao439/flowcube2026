// @vitest-environment jsdom
import '@/api/installClientSession'
import { setImmediate } from 'node:timers/promises'
import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { useAuthStore } from '@/store/authStore'
import {
  clearDeviceBinding, clearDeviceSession, getDeviceCredential, getDeviceSession, getPendingWarehouseChoice,
  saveDeviceCredential, saveDeviceSession,
} from '@/lib/pdaDeviceBinding'
import { toast } from '@/lib/toast'
import api, { setApiClientBaseURL } from './client'
import { getPdaTodoCountsApi } from './pda'
import { getPendingScanChecksApi, saveCheckItemScansApi, submitCheckApi } from './stockcheck'

vi.mock(import('@/lib/platform'), async original => ({ ...await original(), IS_CAPACITOR_PDA: true }))
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }))

const options = [{ id: 1, name: '甲仓', code: 'A' }, { id: 2, name: '乙仓', code: 'B' }]
const selected = { token: 'original', warehouseId: 1, warehouseOptions: options, expiresAt: null, scopes: [] }
const todo = '/pda/todo-counts'
const renew = '/pda/sessions/renew'
const exchange = '/pda/sessions'
const pending = '/stockcheck/scan/pending'
const capabilities = '/system/client-capabilities'
const originalAdapter = api.defaults.adapter
let now = Date.now()

function gate() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}

function ok(config: InternalAxiosRequestConfig, data: unknown) {
  return { config, data: { success: true, data }, status: 200, statusText: 'OK', headers: {} }
}

function failure(config: InternalAxiosRequestConfig, status = 403, code = 'PDA_SESSION_REQUIRED', data?: unknown) {
  return new AxiosError('test response', 'ERR_BAD_REQUEST', config, undefined, {
    ...ok(config, null), status, data: { success: false, code, data },
  })
}

beforeEach(async () => {
  // 各用例跨过心跳间隔，不改生产的节流条件。
  now += 5 * 60 * 60 * 1000
  vi.spyOn(Date, 'now').mockReturnValue(now)
  useAuthStore.getState().login('access', 'refresh', { id: 1, username: 'A', realName: 'A', roleId: 1, roleName: 'test' })
  await saveDeviceCredential('test-device', 'local-adapter-only')
  await saveDeviceSession({ ...selected }, true)
})

afterEach(async () => {
  api.defaults.adapter = originalAdapter
  useAuthStore.getState().logout()
  await clearDeviceBinding()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

test.each(['服务端过期', '本机过期', '本机缺票'])('共用设备%s，三次并发读取只换一次原仓票据', async state => {
  if (state === '本机过期') await saveDeviceSession({ ...selected, expiresAt: new Date(now - 1).toISOString() })
  if (state === '本机缺票') await clearDeviceSession()
  const calls: string[] = []
  const markers: unknown[] = []
  const requests: unknown[] = []
  let serverTicket: string | null = null
  let retries = 0
  api.defaults.adapter = async config => {
    calls.push(config.url!)
    if (config.url === capabilities) return ok(config, { schemaVersion: 1, sharedPdaWarehouse: true })
    if (config.url === exchange) {
      requests.push(JSON.parse(config.data).warehouse_id)
      if (!JSON.parse(config.data).warehouse_id) throw failure(config, 409, 'PDA_WAREHOUSE_SELECTION_REQUIRED', { warehouse_options: options })
      serverTicket = 'same'
      return ok(config, { session_token: serverTicket, warehouse_id: 1, warehouse_options: options })
    }
    const ticket = config.headers.get('X-PDA-Session')
    if (config.url === renew) {
      if (ticket !== serverTicket) throw failure(config)
      serverTicket = 'rotated'
      return ok(config, { session_token: serverTicket, warehouse_id: 1 })
    }
    markers.push(config.headers.get('X-Client'))
    // 旧服务只看请求头，缺少两种标记时会按 ERP 范围取数。
    if (!ticket && !config.headers.get('X-Client')) return ok(config, [{ id: 1 }, { id: 2 }])
    // 第二个重试推迟到第一个成功响应处理完才验票，服务端只认最后签发的票。
    if (ticket === 'same' && ++retries === 2) await setImmediate()
    if (!ticket || ticket !== serverTicket) throw failure(config)
    return ok(config, [{ id: 1 }])
  }
  const result = await Promise.allSettled(Array.from({ length: 3 }, () => getPendingScanChecksApi()))
  expect(result.map(r => r.status === 'fulfilled' ? r.value : 'rejected')).toEqual(Array(3).fill([{ id: 1 }]))
  expect(markers).toEqual(Array(6).fill('pda'))
  expect(calls.filter(url => url === capabilities)).toHaveLength(1)
  expect(requests).toEqual([1])
  expect(getPendingWarehouseChoice()).toBeNull()
  expect(calls).not.toContain(renew)
  expect(getDeviceSession()).toMatchObject({ token: 'same', warehouseId: 1, warehouseOptions: options })
  now += 4 * 60 * 60 * 1000
  vi.mocked(Date.now).mockReturnValue(now)
  await getPendingScanChecksApi()
  await setImmediate()
  expect(calls.filter(url => url === renew)).toHaveLength(1)
  expect(getDeviceSession()?.token).toBe('rotated')
})

test.each(['撤权', '停用', '改绑固定仓'])('%s后不借其他仓票据重放，不自动登录或重复换票', async reason => {
  if (reason === '改绑固定仓') await saveDeviceSession({ ...selected, warehouseOptions: undefined })
  const calls: string[] = []
  api.defaults.adapter = async config => {
    calls.push(config.url!)
    if (config.url === capabilities) return ok(config, { schemaVersion: 1, sharedPdaWarehouse: true })
    if (config.url === exchange) {
      if (reason === '停用') throw failure(config, 403, 'PDA_DEVICE_NOT_ACTIVE')
      if (JSON.parse(config.data).warehouse_id === 1) {
        throw failure(config, 403, 'PDA_WAREHOUSE_UNAVAILABLE', { warehouse_options: [options[1]] })
      }
      return ok(config, { session_token: 'wrong', warehouse_id: 2 })
    }
    if (config.headers.get('X-PDA-Session') === 'wrong') return ok(config, [{ id: 2 }])
    throw failure(config)
  }
  await expect(getPendingScanChecksApi()).rejects.toMatchObject({ status: 403 })
  await expect(getPendingScanChecksApi()).rejects.toMatchObject({ status: 403, code: 'PDA_SESSION_REQUIRED' })
  expect(getDeviceSession()).toBeNull()
  expect(calls.filter(url => url !== capabilities)).toEqual([pending, exchange, pending])
  if (reason === '撤权') expect(getPendingWarehouseChoice()?.options).toEqual([options[1]])
  if (reason === '停用') expect(getDeviceCredential()).toBeNull()
})

test('共用设备换票协商也遇到设备拒绝时不循环等待换票', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const calls: string[] = []
  api.defaults.adapter = async config => {
    calls.push(config.url!)
    throw failure(config)
  }
  await expect(getPendingScanChecksApi()).rejects.toMatchObject({ status: 403, code: 'PDA_SESSION_REQUIRED' })
  expect(calls).toEqual([pending, capabilities])
})

test('共用设备换票过程中改绑，旧请求不能使用新绑定', async () => {
  const waiting = gate()
  const calls: string[] = []
  api.defaults.adapter = async config => {
    calls.push(config.url!)
    if (config.url === capabilities) return ok(config, { schemaVersion: 1, sharedPdaWarehouse: true })
    if (config.url === exchange) {
      await waiting.promise
      return ok(config, { session_token: 'old-device', warehouse_id: 1, warehouse_options: options })
    }
    throw failure(config)
  }
  const request = getPendingScanChecksApi().catch(error => error)
  await setImmediate()
  expect(calls).toEqual([pending, capabilities, exchange])
  await saveDeviceCredential('different-device', 'local-adapter-only')
  await saveDeviceSession({ ...selected, token: 'new-device' })
  waiting.release()
  expect(axios.isCancel(await request)).toBe(true)
  expect(getDeviceSession()?.token).toBe('new-device')
  expect(calls).toEqual([pending, capabilities, exchange])
})

test.each(['待选仓', '没有原仓'])('%s 的读取和写入不自动选仓或重放', async state => {
  await clearDeviceSession(state === '待选仓' ? { choice: { options, message: '' } } : { resetKnownWarehouse: true })
  const calls: string[] = []
  api.defaults.adapter = async config => {
    calls.push(config.url!)
    if (config.url === exchange) return ok(config, { session_token: 'wrong', warehouse_id: 1 })
    throw failure(config)
  }
  await expect(getPendingScanChecksApi()).rejects.toMatchObject({ code: 'PDA_SESSION_REQUIRED' })
  await expect(saveCheckItemScansApi(42, 7, [], 'key', {}, 'v1')).rejects.toMatchObject({ code: 'PDA_SESSION_REQUIRED' })
  expect(calls).toEqual([pending, '/stockcheck/42/items/7/scan'])
})

async function startHeartbeat({ renewalFailure, fixedWarehouseId, rejectRetry = false }: {
  renewalFailure?: 'timeout' | 'denied'
  fixedWarehouseId?: number
  rejectRetry?: boolean
} = {}) {
  const heartbeat = gate()
  const oldRequest = gate()
  const calls: string[] = []
  const tickets: unknown[] = []
  const writes: { key: unknown; body: string }[] = []
  api.defaults.adapter = async config => {
    calls.push(config.url!)
    if (config.url === todo) return ok(config, { stockcheck: 1 })
    if (config.url === renew) {
      await heartbeat.promise
      if (config.headers.get('X-PDA-Session') === 'original') {
        if (renewalFailure === 'timeout') throw new AxiosError('timeout', 'ECONNABORTED', config)
        if (renewalFailure === 'denied') throw failure(config)
      }
      return ok(config, { session_token: 'rotated', warehouse_id: 1, scopes: [], expires_at: null })
    }
    if (config.url === exchange) {
      if (fixedWarehouseId) {
        expect(JSON.parse(config.data)).not.toHaveProperty('warehouse_id')
        return ok(config, { session_token: 'fixed', warehouse_id: fixedWarehouseId, scopes: [], expires_at: null })
      }
      throw failure(config, 409, 'PDA_WAREHOUSE_SELECTION_REQUIRED', { warehouse_options: options })
    }
    const ticket = config.headers.get('X-PDA-Session')
    tickets.push(ticket)
    if (config.method === 'post') writes.push({ key: config.headers.get('X-Request-Key'), body: config.data })
    if (ticket === 'original' || rejectRetry) {
      await oldRequest.promise
      throw failure(config)
    }
    if (config.method === 'post') return ok(config, { itemId: 7, scannedContainers: 1, actualQty: 1, bookQty: 1, diffQty: 0 })
    return ok(config, [{ id: 42 }])
  }
  await getPdaTodoCountsApi()
  expect(calls).toEqual([todo, renew])
  return { heartbeat, oldRequest, calls, tickets, writes }
}

test.each(['403 先到', '续期先到'])('共用 PDA 选仓后立即进入盘点，%s 时只用同仓新票重试', async order => {
  const { heartbeat, oldRequest, calls, tickets } = await startHeartbeat()
  const result = getPendingScanChecksApi().catch(error => error)
  const [first, second] = order === '403 先到' ? [oldRequest, heartbeat] : [heartbeat, oldRequest]
  first.release()
  await setImmediate() // 耗尽第一条响应的拦截器微任务，再交付第二条响应。
  second.release()
  const checks = await result
  expect(calls).toEqual([todo, renew, pending, pending])
  expect(tickets).toEqual(['original', 'rotated'])
  expect(checks).toEqual([{ id: 42 }])
  expect(getDeviceSession()).toMatchObject({ token: 'rotated', warehouseId: 1, warehouseOptions: options })
  expect(getPendingWarehouseChoice()).toBeNull()
  expect(toast.error).not.toHaveBeenCalled()
})

test('查询与扫码并发遇到旧票拒绝时共享一次心跳，扫码保留原请求键和正文', async () => {
  const { heartbeat, oldRequest, calls, tickets, writes } = await startHeartbeat()
  const scans = [{ barcode: 'BOX-A' }]
  const result = Promise.allSettled([
    getPendingScanChecksApi(),
    saveCheckItemScansApi(42, 7, scans, 'scan-key', {}, 'v1'),
  ])
  oldRequest.release()
  await setImmediate()
  heartbeat.release()
  const scan = '/stockcheck/42/items/7/scan'
  expect((await result).map(r => r.status)).toEqual(['fulfilled', 'fulfilled'])
  expect(calls).toEqual([todo, renew, pending, scan, pending, scan])
  expect(tickets).toEqual(['original', 'original', 'rotated', 'rotated'])
  const write = { key: 'scan-key', body: JSON.stringify({ scans, expectedFormalVersion: 'v1' }) }
  expect(writes).toEqual([write, write])
})

test.each(['换仓', '退出', '切服往返'])('等待心跳期间%s，不再换票或重放原作业', async change => {
  const { heartbeat, oldRequest, calls } = await startHeartbeat()
  const result = getPendingScanChecksApi().catch(error => error)
  oldRequest.release()
  await setImmediate()
  if (change === '换仓') await saveDeviceSession({ ...selected, warehouseId: 2, token: 'other' }, true)
  if (change === '退出') useAuthStore.getState().logout()
  if (change === '切服往返') {
    setApiClientBaseURL('/other-api')
    setApiClientBaseURL('/api')
  }
  heartbeat.release()
  expect(axios.isCancel(await result)).toBe(true)
  expect(calls).toEqual([todo, renew, pending])
  if (change === '换仓') expect(getDeviceSession()?.warehouseId).toBe(2)
})

test('设备在服务端改仓，迟到的 403 不能用已取得的异仓新票重试', async () => {
  const { heartbeat, oldRequest, calls } = await startHeartbeat()
  const result = getPendingScanChecksApi()
  await saveDeviceSession({ ...selected, warehouseId: 2, token: 'other' })
  heartbeat.release()
  oldRequest.release()
  await expect(result).rejects.toMatchObject({ status: 403, code: 'PDA_WAREHOUSE_CHANGED' })
  expect(calls).toEqual([todo, renew, pending])
})

test.each(['timeout', 'denied'] as const)('固定仓心跳失败 (%s)，没有可用新票时仍按原协议换票', async renewalFailure => {
  await saveDeviceSession({ ...selected, warehouseOptions: undefined })
  const { heartbeat, oldRequest, calls, tickets } = await startHeartbeat({ renewalFailure, fixedWarehouseId: 1 })
  const result = getPendingScanChecksApi().catch(error => error)
  oldRequest.release()
  await setImmediate()
  heartbeat.release()
  expect(await result).toEqual([{ id: 42 }])
  expect(calls).toEqual([todo, renew, pending, exchange, pending])
  expect(tickets).toEqual(['original', 'fixed'])
})

test('新票也被拒时不再换票，保留原业务错误', async () => {
  const { heartbeat, oldRequest, calls } = await startHeartbeat({ rejectRetry: true })
  const result = getPendingScanChecksApi()
  heartbeat.release()
  await setImmediate()
  oldRequest.release()
  await expect(result).rejects.toMatchObject({ status: 403, code: 'PDA_SESSION_REQUIRED' })
  expect(calls).toEqual([todo, renew, pending, pending])
})

test('盘点落账禁用自动重放，即使心跳已成功也不重试', async () => {
  const { heartbeat, oldRequest, calls } = await startHeartbeat()
  const result = submitCheckApi(42)
  heartbeat.release()
  await setImmediate()
  oldRequest.release()
  await expect(result).rejects.toMatchObject({ status: 403, code: 'PDA_SESSION_REQUIRED' })
  expect(calls).toEqual([todo, renew, '/stockcheck/42/submit'])
})
