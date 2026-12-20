// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { expect, test, vi } from 'vitest'
import { payloadClient } from '@/api/client'
import { useAuthStore } from '@/store/authStore'
import { useUpdateSaleUrgent } from './useSale'
import { useUpdatePurchaseExpectedDate } from './usePurchase'

vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/hooks/useInvalidate', () => ({ useInvalidate: () => vi.fn() }))

async function withChangeQueries(run: (
  urgent: ReturnType<typeof useUpdateSaleUrgent>['mutateAsync'],
  date: ReturnType<typeof useUpdatePurchaseExpectedDate>['mutateAsync'],
) => Promise<void>) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const root = createRoot(document.createElement('div'))
  const cache = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
  const original = useAuthStore.getState()
  let urgent!: ReturnType<typeof useUpdateSaleUrgent>
  let date!: ReturnType<typeof useUpdatePurchaseExpectedDate>
  function Probe() {
    urgent = useUpdateSaleUrgent(82)
    date = useUpdatePurchaseExpectedDate()
    return null
  }
  try {
    await act(async () => root.render(<QueryClientProvider client={cache}><Probe /></QueryClientProvider>))
    await act(async () => run(urgent.mutateAsync, date.mutateAsync))
  } finally {
    await act(async () => root.unmount())
    cache.clear()
    useAuthStore.setState(original)
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
}

test('加急在响应丢失后重试原键，改状态和成功后的新操作各用新键', async () => {
  const api = vi.spyOn(payloadClient, 'put')
    .mockRejectedValueOnce(new Error('无回执'))
    .mockRejectedValueOnce(new Error('仍未确认'))
    .mockResolvedValue({ id: 82, isUrgent: false, syncedTaskCount: 1 })
  await withChangeQueries(async urgent => {
    await expect(urgent(true)).rejects.toThrow('无回执')
    await expect(urgent(true)).rejects.toThrow('仍未确认')
    await urgent(false)
    await urgent(false)
  })
  const keys = api.mock.calls.map(([url, , config]) => {
    expect(url).toBe('/sale/82/urgent')
    return config?.headers?.['X-Request-Key']
  })
  expect(keys.every(key => typeof key === 'string' && key.length > 0)).toBe(true)
  expect(keys[0]).toBe(keys[1])
  expect(new Set(keys).size).toBe(3)
})

test('日期、备注、单号和账号会话独立，迟到的成功不能清空后一次失败的重试键', async () => {
  let finish!: () => void
  const api = vi.spyOn(payloadClient, 'patch')
    .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ id: 82, expectedDate: null }) }))
    .mockRejectedValue(new Error('无回执'))
  await withChangeQueries(async (_, date) => {
    const old = date({ id: 82, expectedDate: null })
    await vi.waitFor(() => expect(api).toHaveBeenCalledTimes(1))
    const next = { id: 82, expectedDate: '2040-02-29', reason: '改期' }
    await expect(date(next)).rejects.toThrow('无回执')
    finish()
    await old
    await expect(date({ ...next, reason: '  改期  ' })).rejects.toThrow('无回执')
    await expect(date({ ...next, reason: '另约时间' })).rejects.toThrow('无回执')
    await expect(date({ ...next, reason: '另约时间', id: 83 })).rejects.toThrow('无回执')
    useAuthStore.setState(s => ({ sessionGeneration: s.sessionGeneration + 1 }))
    await expect(date({ ...next, reason: '另约时间', id: 83 })).rejects.toThrow('无回执')
  })
  const keys = api.mock.calls.map(([, , config]) => config?.headers?.['X-Request-Key'])
  expect(api.mock.calls[0]?.slice(0, 2)).toEqual(['/purchase/82/expected-date', { expectedDate: null }])
  expect(keys.every(key => typeof key === 'string' && key.length > 0)).toBe(true)
  expect(keys[1]).toBe(keys[2])
  expect(new Set(keys).size).toBe(5)
})
