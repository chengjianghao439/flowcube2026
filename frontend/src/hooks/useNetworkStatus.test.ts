// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { recheckNetworkStatus, useNetworkStatus } from './useNetworkStatus'

vi.mock('@/lib/platform', () => ({ IS_CAPACITOR_PDA: true }))
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => false } }))
vi.mock('@/lib/apiOrigin', () => ({ getApiHealthUrl: () => '/native', getRelativeApiHealthUrl: () => '/api/health' }))

const request = vi.fn<typeof fetch>()
const response = (ok: boolean) => ({ ok }) as Response
let root: Root
let host: HTMLDivElement

function Status() {
  return createElement('span', null, useNetworkStatus())
}

function holdNext() {
  let release!: (value: Response) => void
  request.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
  return async (ok: boolean) => { await act(async () => release(response(ok))) }
}

async function tick(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
}

beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  vi.stubGlobal('fetch', request.mockReset().mockResolvedValue(response(true)))
  host = document.createElement('div')
  root = createRoot(host)
  await act(async () => root.render(createElement(Status)))
  await act(async () => { await recheckNetworkStatus() })
  request.mockClear()
})

afterEach(async () => {
  await act(async () => root.unmount())
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

test('共用心跳，最后一个订阅离开时立即取消探测，迟到失败和线上事件不重启请求', async () => {
  await act(async () => root.render(createElement('div', null, createElement(Status), createElement(Status))))
  const release = holdNext()
  await tick(10_000)
  expect(request).toHaveBeenCalledTimes(1)
  const [url, options] = request.mock.calls[0]
  expect(url).toBe('/api/health')
  await act(async () => root.render(createElement('div', null, createElement(Status))))
  expect(options?.signal?.aborted).toBe(false)
  await act(async () => root.render(null))
  expect(options?.signal?.aborted).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
  await release(false)
  window.dispatchEvent(new Event('online'))
  document.dispatchEvent(new Event('visibilitychange'))
  await tick(15_000)
  expect(request).toHaveBeenCalledTimes(1)
  expect(vi.getTimerCount()).toBe(0)
})

test('断网事件优先于旧心跳成功，重新上线事件触发新探测', async () => {
  const release = holdNext()
  await tick(10_000)
  await act(async () => { window.dispatchEvent(new Event('offline')) })
  expect(host.textContent).toBe('offline')
  await release(true)
  expect(host.textContent).toBe('offline')
  await act(async () => { window.dispatchEvent(new Event('online')) })
  expect(host.textContent).toBe('online')
  expect(request).toHaveBeenCalledTimes(2)
})

test('人工重试成功后旧失败不能再次发起确认或改变状态', async () => {
  const release = holdNext()
  await tick(10_000)
  await act(async () => { expect(await recheckNetworkStatus()).toBe(true) })
  request.mockResolvedValue(response(false))
  await release(false)
  await tick(1_500)
  expect(request).toHaveBeenCalledTimes(2)
  expect(host.textContent).toBe('online')
})

test('保留 10 秒轮询、5 秒超时和 1.5 秒复探，页面隐藏暂停定时请求但允许手动重试', async () => {
  request.mockImplementationOnce((_url, options) => new Promise((_, reject) => {
    options?.signal?.addEventListener('abort', () => reject(new Error('合成超时')), { once: true })
  })).mockResolvedValueOnce(response(false))
  await tick(9_999)
  expect(request).not.toHaveBeenCalled()
  await tick(5_000)
  expect(request.mock.calls[0][1]?.signal?.aborted).toBe(false)
  await tick(1_500)
  expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true)
  expect(request).toHaveBeenCalledTimes(1)
  expect(host.textContent).toBe('online')
  await tick(1)
  expect(host.textContent).toBe('offline')
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  await tick(10_000)
  expect(request).toHaveBeenCalledTimes(2)
  await act(async () => { expect(await recheckNetworkStatus()).toBe(true) })
  expect(host.textContent).toBe('online')
})

test('即使旧请求忽略超时信号，也不阻止下一轮心跳，晚到成功不能覆盖新状态', async () => {
  const release = holdNext()
  request.mockResolvedValue(response(false))
  await tick(16_500)
  expect(request).toHaveBeenCalledTimes(2)
  expect(host.textContent).toBe('offline')
  await tick(3_500)
  expect(request).toHaveBeenCalledTimes(3)
  await release(true)
  expect(host.textContent).toBe('offline')
})
