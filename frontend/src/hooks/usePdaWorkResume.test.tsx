// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { onlineManager, QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { expect, test, vi } from 'vitest'
import { recheckNetworkStatus } from './useNetworkStatus'
import { pdaWorkRead, usePdaWorkResume } from './usePdaWorkResume'
import { usePdaTodoCounts } from './usePdaTodoCounts'
import { getPdaTodoCountsApi } from '@/api/pda'

vi.mock('@/api/pda', () => ({ getPdaTodoCountsApi: vi.fn(async () => ({ picking: 1 })) }))

test('服务心跳恢复只更新当前启用的作业，不刷新旧仓、基础资料、后台页面或重复在途请求', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 300_000, retry: false } } })
  const root = createRoot(document.createElement('div'))
  const health = vi.fn(async () => ({ ok: true }))
  vi.stubGlobal('fetch', health)
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  const current = vi.fn(async () => 1)
  const fixed = vi.fn(async () => 1)
  const disabled = vi.fn(async () => 1)
  const inactive = vi.fn(async () => 1)
  let finish!: (v: number) => void
  const waiting = new Promise<number>(resolve => { finish = resolve })
  const busy = vi.fn(() => waiting)
  function Work({ warehouse }: { warehouse: number }) {
    usePdaWorkResume()
    usePdaTodoCounts(true, warehouse)
    useQuery({ ...pdaWorkRead, queryKey: ['pda-task', warehouse], queryFn: warehouse === 1 ? inactive : current })
    useQuery({ ...pdaWorkRead, queryKey: ['pda-sku-pick-detail', 3], queryFn: disabled, enabled: false })
    useQuery({ ...pdaWorkRead, queryKey: ['pda-packages', 2], queryFn: busy })
    useQuery({ queryKey: ['static'], queryFn: fixed })
    return null
  }
  const show = (id: number) => act(async () => root.render(
    <QueryClientProvider client={client}><Work warehouse={id} /></QueryClientProvider>,
  ))
  const check = (ok: boolean) => act(async () => {
    health.mockResolvedValueOnce({ ok })
    expect(await recheckNetworkStatus()).toBe(ok)
  })
  try {
    await show(1)
    await show(2)
    expect(current).toHaveBeenCalledTimes(1)
    expect(getPdaTodoCountsApi).toHaveBeenCalledTimes(2)
    await check(false)
    await check(false)
    expect(current).toHaveBeenCalledTimes(1)
    await check(true)
    await check(true)
    expect(current).toHaveBeenCalledTimes(2)
    expect(getPdaTodoCountsApi).toHaveBeenCalledTimes(3)
    hidden.mockReturnValue(true)
    await check(false)
    await check(true)
    expect(current).toHaveBeenCalledTimes(2)
    hidden.mockReturnValue(false)
    await act(async () => { document.dispatchEvent(new Event('visibilitychange', { bubbles: true })) })
    expect(current).toHaveBeenCalledTimes(3)
    expect(getPdaTodoCountsApi).toHaveBeenCalledTimes(4)
    expect(inactive).toHaveBeenCalledTimes(1)
    expect(fixed).toHaveBeenCalledTimes(1)
    expect(disabled).not.toHaveBeenCalled()
    expect(busy).toHaveBeenCalledTimes(1)
    expect(client.getMutationCache().getAll()).toHaveLength(0)
  } finally {
    finish(1)
    await act(async () => root.unmount())
    client.clear()
    hidden.mockRestore()
    vi.unstubAllGlobals()
  }
})

test('浏览器尚未发出 online，手动探测恢复也能读取进度，不改全局网络状态或唤醒暂停的写入', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 300_000, retry: false } } })
  const root = createRoot(document.createElement('div'))
  const read = vi.fn(async () => 1)
  const write = vi.fn(async () => 1)
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true })))
  function Active() {
    usePdaWorkResume()
    useQuery({ ...pdaWorkRead, queryKey: ['pda-sorting-bin-detail', 11], queryFn: read })
    return null
  }
  try {
    await act(async () => root.render(<QueryClientProvider client={client}><Active /></QueryClientProvider>))
    await act(async () => { window.dispatchEvent(new Event('offline')) })
    expect(onlineManager.isOnline()).toBe(false)
    const paused = client.getMutationCache().build(client, { mutationFn: write })
    void paused.execute(undefined)
    expect(paused.state.isPaused).toBe(true)
    await act(async () => { expect(await recheckNetworkStatus()).toBe(true) })
    expect(read).toHaveBeenCalledTimes(2)
    expect(onlineManager.isOnline()).toBe(false)
    expect(paused.state.isPaused).toBe(true)
    expect(write).not.toHaveBeenCalled()
  } finally {
    await act(async () => root.unmount())
    client.clear()
    onlineManager.setOnline(true)
    vi.unstubAllGlobals()
  }
})

test('无 online 通知时，已因断网暂停的首次读取也能在服务恢复后取回数据', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const client = new QueryClient({ defaultOptions: { queries: { retry: 1, retryDelay: 0 } } })
  const root = createRoot(document.createElement('div'))
  const read = vi.fn(async () => 17).mockRejectedValueOnce(new Error('网络中断'))
  const key = ['pda-task', 17]
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true })))
  function Active({ enabled }: { enabled: boolean }) {
    usePdaWorkResume()
    useQuery({ ...pdaWorkRead, queryKey: key, queryFn: read, enabled })
    return null
  }
  const render = (enabled: boolean) => act(async () => root.render(
    <QueryClientProvider client={client}><Active enabled={enabled} /></QueryClientProvider>,
  ))
  try {
    await render(false)
    await act(async () => { window.dispatchEvent(new Event('offline')) })
    await render(true)
    await act(async () => { await vi.waitFor(() => expect(client.getQueryState(key)?.fetchStatus).toBe('paused')) })
    await act(async () => { expect(await recheckNetworkStatus()).toBe(true) })
    expect(read).toHaveBeenCalledTimes(2)
    expect(client.getQueryData(key)).toBe(17)
    expect(onlineManager.isOnline()).toBe(false)
  } finally {
    await act(async () => root.unmount())
    client.clear()
    onlineManager.setOnline(true)
    vi.unstubAllGlobals()
  }
})
