// @vitest-environment jsdom
import axios, { AxiosError, type AxiosAdapter, type InternalAxiosRequestConfig } from 'axios'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import apiClient, { setApiClientBaseURL } from '@/api/client'
import { useAuthStore } from '@/store/authStore'
import { triggerPrintPoll } from '@/lib/printQueue'
import { PERMISSIONS } from '@/lib/permission-codes'
import type { User } from '@/types'
import DesktopPrintClientBridge, { PRINT_CLIENT_REGISTERED_EVENT } from './DesktopPrintClientBridge'

const origin = 'https://print-test.invalid'
vi.mock('@/config/api', async importOriginal => ({
  ...await importOriginal<typeof import('@/config/api')>(),
  getEffectiveApiOrigin: () => origin,
}))
const transport = vi.fn<AxiosAdapter>()
const print = vi.fn()
const initialAdapter = apiClient.defaults.adapter
const initialBaseURL = apiClient.defaults.baseURL
const initialAuth = useAuthStore.getState()
let root: Root
let host: HTMLDivElement
const raw = '^XA^FDABC^FS^XZ'
const job = { id: 123, printerName: '虚拟标签机', content: raw, contentType: 'zpl', ackToken: 'claim-current' }

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.useFakeTimers()
  transport.mockReset()
  print.mockReset().mockResolvedValue(undefined)
  apiClient.defaults.adapter = transport
  useAuthStore.setState({
    isAuthenticated: true,
    token: 'fixture-desktop-token',
    user: { id: 1, roleId: 2, permissions: [PERMISSIONS.PRINT_CLIENT_CONSUME] } as User,
  })
  Object.defineProperty(window, 'flowcubeDesktop', { configurable: true, value: {
    isDesktop: true,
    getClientInfo: async () => ({ clientId: 'test-client', hostname: 'test-only' }),
    getPrintClientCredential: async () => 'a'.repeat(64),
    getSystemPrinters: async () => [{ name: '虚拟标签机' }], printZpl: print,
  } })
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  delete window.flowcubeDesktop
  apiClient.defaults.adapter = initialAdapter
  setApiClientBaseURL(initialBaseURL)
  useAuthStore.setState(initialAuth)
  localStorage.clear()
  vi.useRealTimers()
})

function rejectResponse(config: InternalAxiosRequestConfig, status: number, code: string) {
  return new AxiosError('打印请求被拒绝', 'ERR_BAD_REQUEST', config, undefined, {
    config, status, statusText: 'Rejected', headers: {}, data: { success: false, code, message: '打印请求被拒绝' },
  })
}

async function run(extra: Record<string, unknown> = {}, completionError?: 'network' | 'conflict') {
  let claimed = false
  transport.mockImplementation(async (config) => {
    let data: unknown = null
    if (config.url === '/print-jobs/claim-client') {
      data = claimed ? [] : [{ ...job, ...extra }]
      claimed = true
    }
    if (config.url === `/print-jobs/${job.id}/complete-client`) {
      if (completionError === 'network') throw new AxiosError('Network Error', 'ERR_NETWORK', config)
      if (completionError === 'conflict') throw rejectResponse(config, 409, 'CONFLICT')
    }
    return { config, status: 200, statusText: 'OK', headers: {}, data: { success: true, data } }
  })
  await act(async () => { root.render(<DesktopPrintClientBridge />) })
  await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
}
function requests() {
  return transport.mock.calls.map(([config]) => ({
    config,
    url: axios.getUri(config),
    method: config.method,
    body: JSON.parse(String(config.data)) as unknown,
  }))
}
function reports(kind: string) { return requests().filter(({ url }) => url.endsWith(`/${kind}-client`)) }

test('共享 ERP 构建中的网页即使存在同名方法也不领取桌面打印任务', async () => {
  window.flowcubeDesktop!.isDesktop = false
  await run()
  expect(host.textContent).toBe('')
  expect(transport).not.toHaveBeenCalled()
  expect(print).not.toHaveBeenCalled()
})

test('三份标签以单份内容和份数提交，携带工作站凭据完成核销', async () => {
  await run({ copies: 3 })
  expect(print).toHaveBeenCalledExactlyOnceWith({ printerName: job.printerName, content: raw, copies: 3 }, expect.any(Function))
  expect(requests().map(({ url, method, body }) => ({ url, method, body }))).toEqual([
    { url: `${origin}/api/printers/client-heartbeat`, method: 'post', body: { hostname: 'test-only' } },
    { url: `${origin}/api/print-jobs/claim-client`, method: 'post', body: { limit: 1 } },
    { url: `${origin}/api/print-jobs/${job.id}/complete-client`, method: 'post', body: { ackToken: job.ackToken } },
    { url: `${origin}/api/print-jobs/claim-client`, method: 'post', body: { limit: 1 } },
  ])
  for (const { config } of requests()) {
    expect(config.headers.get('X-Client-Id')).toBe('test-client')
    expect(config.headers.get('X-Print-Client-Credential')).toBe('a'.repeat(64))
    expect(config.headers.get('Authorization')).toBe('Bearer fixture-desktop-token')
    expect(config._erpApiFallbackTried).toBe(true)
  }
})
test('旧任务缺省份数保持单份', async () => { await run(); expect(print).toHaveBeenCalledWith({ printerName: job.printerName, content: raw, copies: 1 }, expect.any(Function)) })
test('单份保留原始 ^PQ 模板', async () => { const content = '^XA^PQ2^FDABC^FS^XZ'; await run({ copies: 1, content }); expect(print).toHaveBeenCalledWith({ printerName: job.printerName, content, copies: 1 }, expect.any(Function)) })
test('模板内已有份数时拒绝叠加，避免意外多打', async () => {
  await run({ copies: 2, content: '^XA^PQ2^FDABC^FS^XZ' })
  expect(print).not.toHaveBeenCalled()
  expect(reports('fail')[0].body).toEqual({ ackToken: job.ackToken, errorMessage: expect.stringContaining('模板已设置打印份数') })
})
test.each([0, -1, 1.5, 101, null, true, '3'])('非法份数 %s 不送往打印机', async copies => {
  await run({ copies }); expect(print).not.toHaveBeenCalled(); expect(reports('fail')[0].body).toEqual({ ackToken: job.ackToken, errorMessage: expect.stringContaining('1–100') })
})
test.each([{ printerName: '' }, { content: '' }])('缺少打印数据仍带领取令牌报错', async extra => {
  await run(extra); expect(print).not.toHaveBeenCalled(); expect(reports('fail')[0].body).toMatchObject({ ackToken: job.ackToken })
})
test('本机 RAW 错误使用本次令牌标记失败', async () => {
  print.mockRejectedValue(new Error('虚拟打印失败'))
  await run({ copies: 2 })
  expect(reports('fail')).toEqual([expect.objectContaining({
    url: `${origin}/api/print-jobs/${job.id}/fail-client`,
    method: 'post',
    body: { ackToken: job.ackToken, errorMessage: '虚拟打印失败' },
  })])
  expect(reports('complete')).toHaveLength(0)
})
test('提交后核销网络失败只重试回执，不补打也不改报失败', async () => {
  await run({ copies: 2 }, 'network')
  expect(print).toHaveBeenCalledTimes(1)
  expect(reports('claim')).toHaveLength(1)
  expect(reports('complete').map(({ url, body }) => ({ url, body }))).toEqual(Array.from({ length: 3 }, () => ({
    url: `${origin}/api/print-jobs/${job.id}/complete-client`, body: { ackToken: job.ackToken },
  })))
  expect(reports('fail')).toHaveLength(0)
})
test('完成回执收到服务器 409 时停止重试且不触发重复打印', async () => {
  await run({ copies: 2 }, 'conflict')
  expect(print).toHaveBeenCalledTimes(1)
  expect(reports('complete')).toHaveLength(1)
  expect(reports('fail')).toHaveLength(0)
})

test('最大份数只传单份内容，Electron主进程逐份处理', async () => {
  const content = raw + '^XA^FDSECOND^FS^XZ'
  await run({ copies: 100, content })
  expect(print).toHaveBeenCalledTimes(1)
  const sent = print.mock.calls[0][0].content as string
  expect(sent).toBe(content)
  expect(print.mock.calls[0][0].copies).toBe(100)
  expect(reports('complete')).toHaveLength(1)
})

test('未注册工作站不发心跳或领取，不触发RAW', async () => {
  window.flowcubeDesktop!.getPrintClientCredential = async () => null
  await run()
  expect(host.textContent).toBe('')
  expect(transport).not.toHaveBeenCalled()
  expect(print).not.toHaveBeenCalled()
})

test('撤销凭据错误按实际ApiClientError形状显示重新绑定指引', async () => {
  setApiClientBaseURL(`${origin}/api`)
  transport.mockImplementation(async (config) => { throw rejectResponse(config, 401, 'PRINT_CLIENT_CREDENTIAL_INVALID') })
  await act(async () => { root.render(<DesktopPrintClientBridge />) })
  expect(print).not.toHaveBeenCalled()
  expect(host.textContent).toContain('重新绑定')
  expect(useAuthStore.getState().token).toBe('fixture-desktop-token')
})

test('缺少 PRINT_CLIENT_CONSUME 权限的账号不轮询打印接口也不显示未注册横幅', async () => {
  useAuthStore.setState({
    isAuthenticated: true,
    token: 'fixture-desktop-token',
    user: { id: 9, roleId: 9, permissions: [PERMISSIONS.DASHBOARD_VIEW] } as User,
  })
  window.flowcubeDesktop!.getPrintClientCredential = async () => null
  await run()
  expect(host.textContent).toBe('')
  expect(transport).not.toHaveBeenCalled()
  expect(print).not.toHaveBeenCalled()
})

test('重注册工作站事件立即刷新本地凭据缓存并恢复心跳与领取', async () => {
  let credential: string | null = null
  window.flowcubeDesktop!.getPrintClientCredential = async () => credential
  await run()
  expect(host.textContent).toBe('')
  expect(transport).not.toHaveBeenCalled()

  credential = 'b'.repeat(64)
  await act(async () => {
    window.dispatchEvent(new CustomEvent(PRINT_CLIENT_REGISTERED_EVENT))
    await vi.advanceTimersByTimeAsync(1500)
  })
  expect(host.textContent).toBe('')
  expect(requests().some(r => r.url === `${origin}/api/printers/client-heartbeat`)).toBe(true)
  expect(print).toHaveBeenCalledTimes(1)
})

test('明确未绑定后没有空转，业务入队不反复检查本机，恢复网络可以重新检测', async () => {
  const credential = vi.fn(async (): Promise<string | null> => null)
  window.flowcubeDesktop!.getPrintClientCredential = credential
  await run()
  await act(async () => {
    triggerPrintPoll()
    await vi.advanceTimersByTimeAsync(60_000)
  })
  expect(transport).not.toHaveBeenCalled()
  expect(credential).toHaveBeenCalledTimes(1)
  credential.mockResolvedValue('a'.repeat(64))
  await act(async () => { window.dispatchEvent(new Event('online')) })
  expect(print).toHaveBeenCalledTimes(1)
  await act(async () => { await vi.advanceTimersByTimeAsync(21_000) })
  expect(requests().filter(r => r.url.endsWith('/client-heartbeat')).length).toBeGreaterThan(1)
})

test('短时读取失败恢复后会先发心跳再领取', async () => {
  window.flowcubeDesktop!.getPrintClientCredential = vi.fn().mockRejectedValueOnce(Error('读取暂不可用')).mockResolvedValue('a'.repeat(64))
  await run()
  expect(print).not.toHaveBeenCalled()
  await act(async () => { await vi.advanceTimersByTimeAsync(16_000) })
  expect(requests()[0].url).toMatch(/client-heartbeat$/)
  expect(print).toHaveBeenCalledTimes(1)
})

test('旧凭据查询未完成时刚绑定，本轮结束后重新读取并启动', async () => {
  let finish!: (value: null) => void
  window.flowcubeDesktop!.getPrintClientCredential = vi.fn().mockImplementationOnce(() => new Promise(r => { finish = r })).mockResolvedValue('a'.repeat(64))
  await run()
  await act(async () => {
    window.dispatchEvent(new CustomEvent(PRINT_CLIENT_REGISTERED_EVENT))
    finish(null)
  })
  expect(requests()[0].url).toMatch(/client-heartbeat$/)
  expect(print).toHaveBeenCalledTimes(1)
})

test('长批次出纸期间网络恢复，心跳持续且不重领同一批次', async () => {
  let finish!: () => void
  print.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
  await run()
  expect(print).toHaveBeenCalledTimes(1)
  await act(async () => {
    window.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(42_000)
  })
  expect(requests().filter(r => r.url.endsWith('/client-heartbeat')).length).toBeGreaterThanOrEqual(3)
  expect(reports('claim')).toHaveLength(1)
  await act(async () => { finish() })
  expect(print).toHaveBeenCalledTimes(1)
  expect(reports('complete')).toHaveLength(1)
})

test('首件耗时 150 秒，断网后失联回收，复联不把已经回收的旧任务交给 RAW', async () => {
  const queue = [123, 124, 125]
  const active = new Set<number>()
  const recovered: number[] = []
  const completed: number[] = []
  const sentAfterRecovery: number[] = []
  let online = true
  print.mockImplementation(({ content }) => {
    const id = Number(content.match(/\^FD(\d+)/)[1])
    if (!active.has(id)) sentAfterRecovery.push(id)
    if (id === 123) return new Promise<void>(resolve => setTimeout(resolve, 150_000))
  })
  transport.mockImplementation(async config => {
    if (!online) throw new AxiosError('Network Error', 'ERR_NETWORK', config)
    let data: unknown = []
    if (config.url === '/print-jobs/claim-client') {
      const { limit } = JSON.parse(String(config.data))
      data = queue.splice(0, limit).map(id => {
        active.add(id)
        return { ...job, id, copies: id === 123 ? 100 : 1, content: `^XA^FD${id}^FS^XZ`, ackToken: `claim-${id}` }
      })
    } else if (config.url?.endsWith('/complete-client')) {
      const id = Number(config.url.split('/')[2])
      if (!active.delete(id)) throw rejectResponse(config, 409, 'PRINT_JOB_STATE_CONFLICT')
      completed.push(id)
    }
    return { config, status: 200, statusText: 'OK', headers: {}, data: { success: true, data } }
  })
  await act(async () => root.render(<DesktopPrintClientBridge />))
  online = false
  await act(async () => { await vi.advanceTimersByTimeAsync(125_000) })
  // 领取和最近心跳均已超过服务端默认 120 秒，模拟清扫所有已领取项。
  recovered.push(...active)
  active.clear()
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10_000)
    online = true
    window.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(15_000)
  })
  expect(sentAfterRecovery).toEqual([])
  expect(recovered).toEqual([123])
  expect(completed).toEqual([124, 125])
  expect(print.mock.calls.map(([p]) => p.content)).toEqual([123, 124, 125].map(id => `^XA^FD${id}^FS^XZ`))
  expect(reports('complete').map(r => r.body)).toEqual([123, 124, 125].map(id => ({ ackToken: `claim-${id}` })))
  expect(reports('fail')).toHaveLength(0)
  expect(reports('claim').map(r => r.body)).toEqual([{ limit: 1 }, { limit: 1 }, { limit: 1 }])
})

test('网络恢复前发出的领取请求迟到时丢弃旧结果，立即重新查询', async () => {
  let finish!: () => void
  let claimed = false
  transport.mockImplementation(async config => {
    let data: unknown = []
    if (config.url === '/print-jobs/claim-client' && !claimed) {
      claimed = true
      await new Promise<void>(resolve => { finish = resolve })
      data = [job]
    }
    return { config, status: 200, statusText: 'OK', headers: {}, data: { success: true, data } }
  })
  await act(async () => root.render(<DesktopPrintClientBridge />))
  await act(async () => {
    window.dispatchEvent(new Event('online'))
    finish()
  })
  expect(print).not.toHaveBeenCalled()
  expect(reports('complete')).toHaveLength(0)
  expect(reports('fail')).toHaveLength(0)
  expect(reports('claim')).toHaveLength(2)
})

test.each(['claim', 'printing'] as const)('桥接在 %s 阶段卸载后停止轮询和送印，已发出的 RAW 只处理原回执', async stage => {
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  if (stage === 'printing') print.mockReturnValueOnce(pending)
  transport.mockImplementation(async config => {
    let data: unknown = []
    if (config.url === '/print-jobs/claim-client') {
      if (stage === 'claim') await pending
      data = [job]
    }
    return { config, status: 200, statusText: 'OK', headers: {}, data: { success: true, data } }
  })
  await act(async () => root.render(<DesktopPrintClientBridge />))
  await act(async () => root.render(null))
  await act(async () => {
    finish()
    triggerPrintPoll()
    window.dispatchEvent(new Event('online'))
    window.dispatchEvent(new CustomEvent(PRINT_CLIENT_REGISTERED_EVENT))
    await vi.advanceTimersByTimeAsync(180_000)
  })
  expect(print).toHaveBeenCalledTimes(stage === 'claim' ? 0 : 1)
  expect(reports('complete')).toHaveLength(stage === 'claim' ? 0 : 1)
  expect(reports('fail')).toHaveLength(0)
  expect(reports('claim')).toHaveLength(1)
  expect(requests().filter(r => r.url.endsWith('/client-heartbeat'))).toHaveLength(1)
})

test('每轮最多三件，逐件完成后领取，有任务等 4 秒，空轮退避到 8 和 15 秒', async () => {
  const start = Date.now()
  const claimTimes: number[] = []
  const queue = [123, 124, 125, 126]
  transport.mockImplementation(async config => {
    let data: unknown = []
    if (config.url === '/print-jobs/claim-client') {
      claimTimes.push(Date.now() - start)
      const { limit } = JSON.parse(String(config.data))
      data = queue.splice(0, limit).map(id => ({ ...job, id }))
    }
    return { config, status: 200, statusText: 'OK', headers: {}, data: { success: true, data } }
  })
  await act(async () => root.render(<DesktopPrintClientBridge />))
  expect(requests().slice(1).map(r => r.config.url)).toEqual([123, 124, 125].flatMap(id => [
    '/print-jobs/claim-client', `/print-jobs/${id}/complete-client`,
  ]))
  await act(async () => { await vi.advanceTimersByTimeAsync(31_000) })
  expect(claimTimes).toEqual([0, 0, 0, 4000, 4000, 8000, 16_000, 31_000])
  expect(print).toHaveBeenCalledTimes(4)
  expect(requests().filter(r => r.url.endsWith('/client-heartbeat'))).toHaveLength(2)
})

test('本机信息持续不可读时退避，恢复后单次领取，无误报未绑定', async () => {
  const read = vi.fn().mockRejectedValue(Error('暂时无法读取本机打印信息'))
  window.flowcubeDesktop!.getPrintClientCredential = read
  await run()
  await act(async () => { await vi.advanceTimersByTimeAsync(74_000) })
  expect(read).toHaveBeenCalledTimes(3)
  expect(host.textContent).toBe('')
  expect(transport).not.toHaveBeenCalled()
  read.mockResolvedValue('a'.repeat(64))
  await act(async () => { await vi.advanceTimersByTimeAsync(12_000) })
  expect(print).toHaveBeenCalledTimes(1)
})

test.each(['heartbeat', 'complete', 'claim'] as const)('批次中 %s 发现绑定已失效，不再提交后续标签', async stage => {
  let finish!: () => void
  setApiClientBaseURL(`${origin}/api`)
  let beats = 0
  const pending = new Promise<void>(resolve => { finish = resolve })
  if (stage === 'heartbeat') print.mockReturnValueOnce(pending)
  transport.mockImplementation(async config => {
    let data: unknown = null
    if (config.url === '/print-jobs/claim-client') {
      if (stage === 'claim') await pending
      data = [job, { ...job, id: 124 }]
    }
    if ((config.url === '/printers/client-heartbeat' && ++beats > 1)
      || (stage === 'complete' && config.url?.endsWith('/complete-client'))) {
      throw rejectResponse(config, 401, 'PRINT_CLIENT_CREDENTIAL_INVALID')
    }
    return { config, status: 200, statusText: 'OK', headers: {}, data: { success: true, data } }
  })
  await act(async () => root.render(<DesktopPrintClientBridge />))
  await act(async () => { await vi.advanceTimersByTimeAsync(stage === 'complete' ? 1600 : 20500) })
  await act(async () => { finish() })
  expect(host.textContent).toContain('重新绑定')
  expect(print).toHaveBeenCalledTimes(stage === 'claim' ? 0 : 1)
  expect(reports('fail')).toHaveLength(0)
  expect(reports('complete')).toHaveLength(stage === 'claim' ? 0 : 1)
})

test('已有绑定反复解密失败才引导处理，恢复后自动隐藏', async () => {
  const read = vi.fn().mockResolvedValue({ unreadable: true })
  window.flowcubeDesktop!.getPrintClientCredential = read
  await run()
  expect(host.textContent).toBe('')
  await act(async () => { await vi.advanceTimersByTimeAsync(24_000) })
  expect(host.textContent).toContain('无法读取')
  expect(transport).not.toHaveBeenCalled()
  read.mockResolvedValue('b'.repeat(64))
  await act(async () => { window.dispatchEvent(new Event('online')) })
  expect(host.textContent).toBe('')
  expect(print).toHaveBeenCalledTimes(1)
})

test('同一电脑沿用有效绑定新增打印机时，已领取批次仍按原序出纸', async () => {
  let finish!: () => void
  let claimed = false
  print.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
  transport.mockImplementation(async config => {
    let data: unknown = []
    if (config.url === '/print-jobs/claim-client' && !claimed) {
      data = [job, { ...job, id: 124 }, { ...job, id: 125 }]
      claimed = true
    }
    return { config, status: 200, statusText: 'OK', headers: {}, data: { success: true, data } }
  })
  await act(async () => root.render(<DesktopPrintClientBridge />))
  expect(print).toHaveBeenCalledTimes(1)
  await act(async () => {
    window.dispatchEvent(new CustomEvent(PRINT_CLIENT_REGISTERED_EVENT, { detail: { reusedClientId: 'test-client' } }))
    finish()
  })
  expect(print).toHaveBeenCalledTimes(3)
  expect(reports('complete').map(r => r.config.url)).toEqual([123, 124, 125].map(id => '/print-jobs/' + id + '/complete-client'))
  expect(requests().filter(r => r.url.endsWith('/client-heartbeat'))).toHaveLength(1)
})

async function holdPrint({
  ttl = 300_000, offline = 120, beat = 'ok', legacy = false, claimDelay = 0,
}: { ttl?: number; offline?: number; beat?: 'ok' | 'lost' | 'invalid' | 'forbidden'; legacy?: boolean; claimDelay?: number } = {}) {
  setApiClientBaseURL(`${origin}/api`)
  let sent = false
  let beats = 0
  let release!: () => void
  let check!: () => boolean
  const gate = new Promise<void>(resolve => { release = resolve })
  const dispatched = new Date('2026-12-17T11:00:00Z').valueOf()
  const lease = legacy ? {} : {
    dispatchedAt: new Date(dispatched).toISOString(), expiresAt: new Date(dispatched + ttl).toISOString(),
    clientOfflineReclaimSeconds: offline,
  }
  let online = beat === 'ok'
  transport.mockImplementation(async config => {
    let data: unknown = []
    if (config.url === '/printers/client-heartbeat' && ++beats > 1 && !online) {
      if (beat === 'invalid') throw rejectResponse(config, 401, 'PRINT_CLIENT_CREDENTIAL_INVALID')
      if (beat === 'forbidden') throw rejectResponse(config, 403, 'PERMISSION_DENIED')
      throw new AxiosError('Network Error', 'ERR_NETWORK', config)
    }
    if (config.url === '/print-jobs/claim-client' && !sent) {
      sent = true
      data = [{ ...job, ...lease, copies: 100 }]
      if (claimDelay) await new Promise<void>(resolve => setTimeout(resolve, claimDelay))
    }
    return { config, status: 200, statusText: 'OK', headers: {}, data: { success: true, data } }
  })
  print.mockImplementationOnce((_opts, beforeSend) => { check = beforeSend ?? (() => true); return gate })
  await act(async () => root.render(<DesktopPrintClientBridge />))
  return {
    ready: () => check(),
    resume: async () => {
      online = true
      await act(async () => { window.dispatchEvent(new Event('online')) })
    },
    done: async () => { await act(async () => { release() }) },
    tick: async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }) },
  }
}

test('正常心跳可持续 100 份长批次，不能延长本次领取的固定时长，已投递仍只上报原回执', async () => {
  const f = await holdPrint({ ttl: 160_000, offline: 40 })
  expect(f.ready()).toBe(true)
  await f.tick(150_000)
  expect(f.ready()).toBe(true)
  expect(requests().filter(r => r.url.endsWith('/client-heartbeat'))).toHaveLength(8)
  await f.tick(10_000)
  expect(f.ready()).toBe(false)
  await f.done()
  expect(print).toHaveBeenCalledTimes(1)
  expect(reports('complete').map(r => r.body)).toEqual([{ ackToken: job.ackToken }])
  expect(reports('fail')).toHaveLength(0)
})

test.each([false, true])('离线超过回收时长后即使心跳恢复也不能续印旧批次，旧服务=%s', async legacy => {
  const f = await holdPrint({ legacy, offline: 45, beat: 'lost' })
  await f.tick(legacy ? 119_999 : 44_999)
  expect(f.ready()).toBe(true)
  await f.tick(10)
  await f.resume()
  expect(f.ready()).toBe(false)
  await f.done()
  expect(print).toHaveBeenCalledTimes(1)
  expect(reports('fail')).toHaveLength(0)
})

test.each(['invalid', 'forbidden', 'logout'] as const)('打印准备期间 %s，后续份不再送出', async stage => {
  const f = await holdPrint({ beat: stage === 'logout' ? 'ok' : stage })
  expect(f.ready()).toBe(true)
  if (stage !== 'logout') await f.tick(21_000)
  else await act(async () => { useAuthStore.setState({ isAuthenticated: false }) })
  expect(f.ready()).toBe(false)
  await f.done()
  expect(print).toHaveBeenCalledTimes(1)
})

test.each([-3_600_000, 3_600_000])('系统时钟变动 %i 毫秒不能延长送印期限', async jump => {
  const f = await holdPrint({ ttl: 60_000, offline: 45 })
  expect(f.ready()).toBe(true)
  vi.setSystemTime(Date.now() + jump)
  if (jump < 0) await f.tick(61_000)
  expect(f.ready()).toBe(false)
  await f.done()
})

test('领取响应迟到超过有效时长，连首份也不能发给本地打印机', async () => {
  const f = await holdPrint({ ttl: 5_000, claimDelay: 6_000 })
  await f.tick(6_000)
  expect(print).not.toHaveBeenCalled()
  expect(reports('complete')).toHaveLength(0)
})

test.each(['driver', 'zpl_raw', 'tspl_raw'])('领取的 %s 模式与原任务送印确认一起交给本机', async printMode => {
  const content = '^XA^PW8^LL2^FO0,0^GFA,2,2,1,80FF^FS^XZ'
  await run({ printMode, content, copies: 2 })
  expect(print).toHaveBeenCalledExactlyOnceWith({ printerName: job.printerName, printMode, content, copies: 2 }, expect.any(Function))
  expect(reports('complete')).toHaveLength(1)
  expect(reports('complete')[0].body).toEqual({ ackToken: job.ackToken })
  expect(reports('fail')).toHaveLength(0)
})
