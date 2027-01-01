// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { expect, test, vi } from 'vitest'
import { SectionVisibilityContext } from '@/components/layout/SectionVisibilityContext'
import { usePollingReport } from './usePollingReport'

test('切回报表立即获取当前筛选；隐藏、权限拒绝后不轮询也不随窗口唤醒', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.useFakeTimers()
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 300_000, retry: false } } })
  const root = createRoot(document.createElement('div'))
  const read = vi.fn(async () => 1)
  function Report() {
    usePollingReport({ queryKey: ['pda-anomaly', 'day'], queryFn: read, stopOnForbidden: true })
    return null
  }
  const render = (active: boolean) => act(async () => root.render(<QueryClientProvider client={client}>
    <MemoryRouter><SectionVisibilityContext.Provider value={active}><Report /></SectionVisibilityContext.Provider></MemoryRouter>
  </QueryClientProvider>))
  const resume = () => act(async () => { document.dispatchEvent(new Event('visibilitychange', { bubbles: true })) })
  try {
    await render(true)
    expect(read).toHaveBeenCalledTimes(1)
    await render(false)
    await resume()
    await act(async () => { await vi.advanceTimersByTimeAsync(65_000) })
    expect(read).toHaveBeenCalledTimes(1)
    await render(true)
    expect(read).toHaveBeenCalledTimes(2)
    read.mockRejectedValueOnce({ status: 403 })
    await resume()
    expect(read).toHaveBeenCalledTimes(3)
    await resume()
    await act(async () => { await vi.advanceTimersByTimeAsync(65_000) })
    expect(read).toHaveBeenCalledTimes(3)
  } finally { await act(async () => root.unmount()); client.clear(); vi.useRealTimers() }
})

test('启用默认重试时，临时错误可重试，权限拒绝立即停读，主动复核成功后恢复轮询', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.useFakeTimers()
  const client = new QueryClient({ defaultOptions: { queries: { retry: 1, retryDelay: 10 } } })
  const host = document.createElement('div')
  const root = createRoot(host)
  const read = vi.fn(async () => 1).mockRejectedValueOnce({ status: 503 })
  function Report() {
    const report = usePollingReport({ queryKey: ['pda-anomaly'], queryFn: read, stopOnForbidden: true })
    return <button onClick={() => void report.refetch()}>复核</button>
  }
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  try {
    await act(async () => root.render(
      <QueryClientProvider client={client}><MemoryRouter><Report /></MemoryRouter></QueryClientProvider>,
    ))
    await advance(20)
    expect(read).toHaveBeenCalledTimes(2)
    read.mockRejectedValueOnce({ status: 403 })
    await advance(60_100)
    expect(read).toHaveBeenCalledTimes(3)
    expect(client.getQueryState(['pda-anomaly'])?.error).toMatchObject({ status: 403 })
    await advance(60_100)
    expect(read).toHaveBeenCalledTimes(3)
    await act(async () => { host.querySelector('button')!.click() })
    expect(read).toHaveBeenCalledTimes(4)
    await advance(60_100)
    expect(read).toHaveBeenCalledTimes(5)
  } finally { await act(async () => root.unmount()); client.clear(); vi.useRealTimers() }
})
