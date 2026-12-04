// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ServiceMaintenanceBanner } from './ServiceMaintenanceBanner'
import { useMaintenanceStore } from '@/store/maintenanceStore'

const probeMock = vi.fn()
const invalidateQueriesMock = vi.fn()
const toastSuccessMock = vi.fn()

vi.mock('@/lib/maintenance', async () => {
  const actual = await vi.importActual<typeof import('@/lib/maintenance')>('@/lib/maintenance')
  return {
    ...actual,
    probeServiceRecovery: (...args: unknown[]) => probeMock(...args),
  }
})

vi.mock('@/lib/queryClient', () => ({
  queryClient: { invalidateQueries: (...args: unknown[]) => invalidateQueriesMock(...args) },
}))

vi.mock('@/lib/toast', () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccessMock(...args),
    error: vi.fn(),
  },
}))

vi.mock('@/api/client', () => ({
  default: { defaults: { baseURL: '/api' } },
}))

describe('ServiceMaintenanceBanner', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    useMaintenanceStore.getState().clearMaintenance()
    probeMock.mockReset()
    invalidateQueriesMock.mockReset()
    toastSuccessMock.mockReset()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    useMaintenanceStore.getState().clearMaintenance()
    vi.useRealTimers()
  })

  it('非维护状态下不渲染任何横幅', async () => {
    await act(async () => {
      root.render(<ServiceMaintenanceBanner />)
    })
    expect(container.querySelector('[data-testid="service-maintenance-banner"]')).toBeNull()
  })

  it('进入维护状态后展示友好提示，点击立即重试并探测恢复后自动清除横幅并刷新数据', async () => {
    useMaintenanceStore.getState().enterMaintenance({
      message: '系统正在升级维护，预计数分钟内恢复',
      retryAfterSeconds: 10,
    })
    probeMock.mockResolvedValueOnce(false).mockResolvedValueOnce(true)

    await act(async () => {
      root.render(<ServiceMaintenanceBanner />)
    })
    const banner = container.querySelector('[data-testid="service-maintenance-banner"]')
    expect(banner?.textContent).toContain('系统正在升级维护')

    const retryBtn = container.querySelector('button')!
    await act(async () => {
      retryBtn.click()
      await Promise.resolve()
    })
    expect(probeMock).toHaveBeenCalledTimes(1)
    expect(useMaintenanceStore.getState().active).toBe(true)

    await act(async () => {
      retryBtn.click()
      await Promise.resolve()
    })
    expect(useMaintenanceStore.getState().active).toBe(false)
    expect(invalidateQueriesMock).toHaveBeenCalledTimes(1)
    expect(toastSuccessMock).toHaveBeenCalledWith('服务已恢复正常，数据已自动刷新')
    expect(container.querySelector('[data-testid="service-maintenance-banner"]')).toBeNull()
  })

  it('自动轮询在服务恢复后自动解除维护横幅', async () => {
    vi.useFakeTimers()
    useMaintenanceStore.getState().enterMaintenance({
      message: '系统正在升级维护',
      retryAfterSeconds: 5,
    })
    probeMock.mockResolvedValueOnce(true)

    await act(async () => {
      root.render(<ServiceMaintenanceBanner />)
    })
    expect(container.querySelector('[data-testid="service-maintenance-banner"]')).not.toBeNull()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000)
    })
    expect(probeMock).toHaveBeenCalledTimes(1)
    expect(useMaintenanceStore.getState().active).toBe(false)
    expect(invalidateQueriesMock).toHaveBeenCalledTimes(1)
  })
})
