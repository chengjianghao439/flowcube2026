// @vitest-environment jsdom
import { act, StrictMode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Link, MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { bootstrapErpApiConnection } from '@/lib/erpApiBootstrap'
import { probeErpApiOrigin } from '@/config/api'
import ErpDesktopConnectionGate from './ErpDesktopConnectionGate'

const mock = vi.hoisted(() => ({ origin: '' }))
vi.mock('@/lib/apiOrigin', () => ({
  getStoredApiOrigin: () => mock.origin, applyErpApiBaseFromStorage: vi.fn(),
}))
vi.mock('@/config/env', () => ({ get ERP_PRODUCTION_ORIGIN() { return mock.origin } }))
let host: HTMLDivElement
let root: Root
let id = 0
beforeEach(() => {
  vi.useFakeTimers()
  vi.stubEnv('DEV', false)
  mock.origin = 'https://workstation-' + (++id) + '.example.test'
  window.flowcubeDesktop = { isDesktop: true }
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  host = document.createElement('div')
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  delete window.flowcubeDesktop
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})
const render = () => act(async () => root.render(<StrictMode><MemoryRouter><ErpDesktopConnectionGate><input /></ErpDesktopConnectionGate></MemoryRouter></StrictMode>))
const ok = () => new Response(JSON.stringify({success:true,status:'ok'}))

test('桌面引导不等响应正文，严格模式复用同一检查，五秒后允许重试', async () => {
  const fetch = vi.fn((_url: string, init: RequestInit) => Promise.resolve({
    ok: true,
    json: () => new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(Error('timeout')))),
  } as Response))
  vi.stubGlobal('fetch', fetch)
  let booted = false
  void bootstrapErpApiConnection().then(() => { booted = true })
  await vi.advanceTimersByTimeAsync(1)
  expect(booted).toBe(true)
  await render()
  expect(host.textContent).toContain('正在连接')
  await act(() => vi.advanceTimersByTimeAsync(5000))
  expect(host.textContent).toContain('重试')
  expect(fetch).toHaveBeenCalledTimes(1)
  fetch.mockResolvedValueOnce(ok())
  await act(async () => host.querySelectorAll('button')[1].click())
  expect(host.querySelector('input')).toBeTruthy()
  expect(fetch).toHaveBeenCalledTimes(2)
})

test('启动失败不串行重试，网络恢复重连一次，已打开工作区不卸载', async () => {
  const fetch = vi.fn().mockRejectedValueOnce(Error('offline')).mockResolvedValueOnce(ok())
  vi.stubGlobal('fetch', fetch)
  await bootstrapErpApiConnection()
  await vi.advanceTimersByTimeAsync(10)
  await render()
  expect(host.textContent).toContain('重试')
  expect(fetch).toHaveBeenCalledTimes(1)
  await act(async () => { window.dispatchEvent(new Event('online')) })
  const input = host.querySelector('input')!
  expect(input).toBeTruthy()
  input.value = '保留草稿'
  await act(async () => { window.dispatchEvent(new Event('online')) })
  expect(host.querySelector('input')?.value).toBe('保留草稿')
  expect(fetch).toHaveBeenCalledTimes(2)
})

test('收到响应头后仍保留正文超时控制', async () => {
  const fetch = vi.fn((_url: string, init: RequestInit) => Promise.resolve({
    ok: true, json: () => new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(Error('timeout')))),
  }))
  vi.stubGlobal('fetch', fetch)
  const result = vi.fn()
  void probeErpApiOrigin(mock.origin).then(result)
  await vi.advanceTimersByTimeAsync(5001)
  expect(result).toHaveBeenCalledWith(false)
})

test('检查途中恢复网络，旧请求超时后只补查一次', async () => {
  const fetch = vi.fn().mockImplementationOnce((_url: string, init: RequestInit) => Promise.resolve({
    ok: true,
    json: () => new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(Error('timeout')))),
  })).mockResolvedValueOnce(ok())
  vi.stubGlobal('fetch', fetch)
  await render()
  await act(() => vi.advanceTimersByTimeAsync(2000))
  await act(async () => {
    window.dispatchEvent(new Event('online'))
    window.dispatchEvent(new Event('online'))
  })
  expect(fetch).toHaveBeenCalledTimes(1)
  await act(() => vi.advanceTimersByTimeAsync(3100))
  expect(host.querySelector('input')).toBeTruthy()
  expect(fetch).toHaveBeenCalledTimes(2)
})

test('服务器恢复但本机未断网，从登录页返回时补查一次', async () => {
  const fetch = vi.fn().mockRejectedValueOnce(Error('offline')).mockResolvedValueOnce(ok())
  vi.stubGlobal('fetch', fetch)
  await act(async () => root.render(<MemoryRouter><ErpDesktopConnectionGate>
    <Link to="/sale">进入工作区</Link>
  </ErpDesktopConnectionGate></MemoryRouter>))
  await act(async () => host.querySelector('button')!.click())
  await act(async () => host.querySelector('a')!.click())
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(host.textContent).not.toContain('重试')
})
