// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { useAuthStore } from '@/store/authStore'
import type { User } from '@/types'
import { getApiClientBaseURL, payloadClient, setApiClientBaseURL } from './client'
import { decodeCapabilities, useClientCapabilities } from './client-capabilities'

const all = { schemaVersion: 1, printerAreas: true, sharedPdaWarehouse: true, disabledPdaDelete: true }
const initial = getApiClientBaseURL()
let cache: QueryClient, root: ReturnType<typeof createRoot>
let rendered: ReturnType<typeof useClientCapabilities>
function View() {
  rendered = useClientCapabilities()
  return null
}
function login(id: number) {
  useAuthStore.getState().login('synthetic-only', null, { id, roleId: 1 } as User)
}
async function draw() {
  await act(async () => root.render(<QueryClientProvider client={cache}><View /></QueryClientProvider>))
}
async function flush() {
  await act(async () => new Promise(resolve => setTimeout(resolve, 15)))
}
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  cache = new QueryClient()
  root = createRoot(document.createElement('div'))
  useAuthStore.getState().logout()
})
afterEach(async () => {
  await act(async () => root.unmount())
  cache.clear()
  setApiClientBaseURL(initial)
  vi.restoreAllMocks()
})

test('只认协议 1 逐项布尔 true，允许扩展字段，缺项默认关闭', () => {
  expect(decodeCapabilities({ schemaVersion: 1 })).toStrictEqual({
    schemaVersion: 1, sharedPdaWarehouse: false, disabledPdaDelete: false, printerAreas: false,
  })
  expect(decodeCapabilities({ ...all, extra: 'ignored' })).toEqual(all)
  expect(decodeCapabilities({ schemaVersion: 1, sharedPdaWarehouse: true, printerAreas: 'true' }))
    .toEqual({ ...all, printerAreas: false, disabledPdaDelete: false })
  for (const value of [null, false, [], {}, { ...all, schemaVersion: 2 }, { ...all, schemaVersion: '1' }]) {
    expect(decodeCapabilities(value)).toBeNull()
  }
})

test('匿名不查，旧地址与旧会话的回调不能使用新能力，凭据不进入缓存键', async () => {
  const read = vi.spyOn(payloadClient, 'get').mockResolvedValue(all)
  await draw()
  expect(read).not.toHaveBeenCalled()
  await act(async () => login(1))
  await flush()
  const first = rendered
  expect(first.supports('sharedPdaWarehouse')).toBe(true)
  await act(async () => {
    setApiClientBaseURL('/api-2')
    setApiClientBaseURL(initial)
    expect(first.supports('sharedPdaWarehouse')).toBe(false)
  })
  await flush()
  const second = rendered
  expect(second.supports('printerAreas')).toBe(true)
  await act(async () => login(1))
  await flush()
  expect(second.supports('printerAreas')).toBe(false)
  expect(rendered.ownerKey).not.toBe(first.ownerKey)
  expect(rendered.supports('printerAreas')).toBe(true)
  expect(read).toHaveBeenCalledTimes(3)
  expect(JSON.stringify(cache.getQueryCache().getAll().map(q => q.queryKey))).not.toContain('synthetic-only')
})

test.each([0, 31_000])('同址服务降级时，%i 毫秒前的声明在写入前重查且不能自动切换协议', async age => {
  const read = vi.spyOn(payloadClient, 'get').mockResolvedValueOnce(all).mockResolvedValueOnce(all).mockRejectedValueOnce({ status: 404 })
  login(1)
  await draw()
  await flush()
  const active = rendered
  expect(active.supports('sharedPdaWarehouse')).toBe(true)
  await act(async () => { expect(await active.confirm('disabledPdaDelete')).toBe(true) })
  expect(read).toHaveBeenCalledTimes(2)
  const past = Date.now() - age
  const [query] = cache.getQueryCache().findAll({ queryKey: ['client-capabilities'] })
  cache.setQueryData(query.queryKey, query.state.data, { updatedAt: past })
  await act(async () => { expect(await active.confirm('sharedPdaWarehouse')).toBe(false) })
  await flush()
  expect(read).toHaveBeenCalledTimes(3)
  expect(active.supports('printerAreas')).toBe(false)
  expect(rendered.isLegacy()).toBe(true)
})

test.each([404, 403])('状态 %i 不重试，只有路由不存在才兼容旧库区', async status => {
  const read = vi.spyOn(payloadClient, 'get').mockRejectedValue({ status })
  login(1)
  await draw()
  await flush()
  expect(rendered.isLegacy()).toBe(status === 404)
  expect(rendered.supports('printerAreas')).toBe(false)
  expect(read).toHaveBeenCalledTimes(1)
})

test.each([{ status: 503 }, { code: 'REQUEST_TIMEOUT' }])('暂时失效 %j 后可恢复，不缓存成旧服务', async error => {
  const read = vi.spyOn(payloadClient, 'get').mockRejectedValueOnce(error).mockResolvedValue(all)
  login(1)
  await draw()
  expect(rendered.isLegacy()).toBe(false)
  await act(async () => { await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2), { timeout: 2500 }) })
  await flush()
  expect(rendered.supports('printerAreas')).toBe(true)
  const old = rendered
  read.mockRejectedValue({ status: 403 })
  await act(async () => { await cache.invalidateQueries({ queryKey: ['client-capabilities'] }) })
  expect(old.supports('printerAreas')).toBe(false)
})
