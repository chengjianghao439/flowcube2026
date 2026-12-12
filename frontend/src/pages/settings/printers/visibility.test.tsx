// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { expect, test, vi } from 'vitest'
import { SectionVisibilityContext } from '@/components/layout/SectionVisibilityContext'
import { usePrinters } from '@/hooks/usePrinters'

const load = vi.hoisted(() => vi.fn(async () => []))
vi.mock('@/api/client', () => ({ payloadClient: { get: load } }))
function List() {
  usePrinters()
  return null
}
test('电脑状态只在当前面板更新，切回立即刷新', async () => {
  vi.useFakeTimers()
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const root = createRoot(document.createElement('div'))
  const client = new QueryClient({defaultOptions:{queries:{staleTime:300000,refetchOnWindowFocus:false}}})
  const show = (active: boolean) => act(async () => {
    root.render(<QueryClientProvider client={client}><SectionVisibilityContext.Provider value={active}>
      <List />
    </SectionVisibilityContext.Provider></QueryClientProvider>)
  })
  try {
    await show(true)
    expect(load).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(15_100) })
    expect(load).toHaveBeenCalledTimes(2)
    await show(false)
    await act(async () => { await vi.advanceTimersByTimeAsync(40_000) })
    expect(load).toHaveBeenCalledTimes(2)
    await show(true)
    expect(load).toHaveBeenCalledTimes(3)
  } finally {
    act(() => root.unmount())
    client.clear()
    vi.useRealTimers()
  }
})
