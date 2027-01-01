// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, test, vi } from 'vitest'
import { checkOrderHabitsApi, type OrderHabitCheckItemInput, type OrderHabitCheckResult } from '@/api/assistant'
import { useXiaomanPetStore } from '@/store/xiaomanPetStore'
import { OrderXiaomanGuard } from './OrderXiaomanGuard'

vi.mock('@/api/assistant', () => ({ checkOrderHabitsApi: vi.fn() }))
vi.mock('@/hooks/usePermission', () => ({ usePermission: () => ({ can: () => true }) }))
vi.mock('@/hooks/useActiveWorkspaceTab', () => ({ useActiveWorkspaceTab: () => true }))

test.each(['sale', 'purchase'] as const)('%s 数字相同只改单位也重新巡检，迟到的件价不会替换箱价结果', async orderType => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  const root = createRoot(document.createElement('div'))
  const api = vi.mocked(checkOrderHabitsApi).mockReset()
  const item: OrderHabitCheckItemInput = {
    productId: 1, unit: '件', entryUnit: '件', conversionRate: 1, kind: 'ordinary', quantity: 1, unitPrice: 120,
  }
  const render = async (row: OrderHabitCheckItemInput) => {
    await act(async () => root.render(<OrderXiaomanGuard orderType={orderType} partyId={3} items={[row]} />))
    await act(async () => { await vi.advanceTimersByTimeAsync(460) })
  }
  const response: OrderHabitCheckResult = { orderType, partyId: 3, partyName: '合成单位', alerts: [] }
  let complete!: (r: OrderHabitCheckResult) => void
  api.mockImplementationOnce(() => new Promise(resolve => { complete = resolve })).mockResolvedValue(response)
  try {
    await render(item)
    expect(api.mock.calls[0][0].items[0]).toMatchObject(item)
    // 父表单可用全新的对象重新渲染相同内容。进行中的巡检应保持有效。
    await render({ ...item })
    expect(api).toHaveBeenCalledTimes(1)
    expect(api.mock.calls[0][1]?.aborted).toBe(false)
    const box = { ...item, entryUnit: '箱', conversionRate: 12 }
    await render(box)
    expect(api.mock.calls[0][1]?.aborted).toBe(true)
    expect(api.mock.calls[1][0].items[0]).toMatchObject(box)
    await act(async () => complete({ ...response, alerts: [
      { code: 'PRICE_DEVIATION', severity: 'warning', title: '迟到的件价', detail: '合成' },
    ] }))
    expect(useXiaomanPetStore.getState().alerts).toEqual([])
    if (orderType === 'sale') {
      await render({ ...box, kind: 'kit' })
      expect(api.mock.calls[2][0].items[0].kind).toBe('kit')
    }
    expect(useXiaomanPetStore.getState().inspection?.status).toBe('checked')
    expect(JSON.stringify(useXiaomanPetStore.getState().inspection?.lines)).not.toContain('unitPrice')
    api.mockRejectedValueOnce(new Error('模拟超时'))
    await render({ ...box, quantity: 3 })
    expect(useXiaomanPetStore.getState().inspection?.status).toBe('failed')
    await act(async () => useXiaomanPetStore.getState().inspection?.retry())
    expect(useXiaomanPetStore.getState().inspection?.status).toBe('checking')
    await act(async () => { await vi.advanceTimersByTimeAsync(460) })
    expect(useXiaomanPetStore.getState().inspection?.status).toBe('checked')
  } finally {
    await act(async () => root.unmount())
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
