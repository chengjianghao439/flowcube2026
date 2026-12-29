// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, test } from 'vitest'
import { vi } from 'vitest'
import PdaHeader, { PdaRefreshButton } from './PdaHeader'

test('数量进度保留合法小数，百分比仍为整数', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const host = document.createElement('div')
  const root = createRoot(host)
  try {
    await act(async () => { root.render(<PdaHeader title="扫码拣货" progress={{ current: 1.25, total: 2.5 }} />) })
    expect(host.textContent).toContain('1.25/2.5 (50%)')
    expect(host.querySelector('h1')?.textContent).toBe('扫码拣货')
  } finally { await act(async () => { root.unmount() }) }
})

test.each([[0, 200, 0], [0.01, 200, 1], [199, 200, 99], [200, 200, 100], [201, 200, 100], [0, 0, 0]])(
  '进度 %s / %s 显示 %s，不提前报完成或抹去已做数量', async (current, total, expected) => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    const host = document.createElement('div')
    const root = createRoot(host)
    try {
      await act(async () => root.render(<PdaHeader title="上架" progress={{ current, total }} />))
      expect(host.querySelector('[role=progressbar]')?.getAttribute('aria-valuenow')).toBe(String(expected))
      expect(host.textContent).toContain('(' + expected + '%)')
    } finally { await act(async () => root.unmount()) }
  },
)

test('刷新中防连点，受控加载和请求结束都满足后允许再试，失败也可恢复', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const host = document.createElement('div')
  const root = createRoot(host)
  let finish!: () => void
  const refresh = vi.fn(() => new Promise<void>(resolve => { finish = resolve }))
  const render = (loading: boolean) => act(async () => root.render(<PdaRefreshButton loading={loading} onRefresh={refresh} />))
  try {
    await render(true)
    const button = host.querySelector('button')!
    act(() => button.click())
    expect(refresh).not.toHaveBeenCalled()
    await render(false)
    act(() => { button.click(); button.click() })
    expect(refresh).toHaveBeenCalledOnce()
    expect(button.disabled).toBe(true)
    await render(true)
    await act(async () => finish())
    expect(button.disabled).toBe(true)
    await render(false)
    refresh.mockRejectedValueOnce(new Error('network'))
    await act(async () => button.click())
    expect(refresh).toHaveBeenCalledTimes(2)
    expect(button.disabled).toBe(false)
    expect(button.getAttribute('aria-busy')).toBe('false')
  } finally { await act(async () => root.unmount()) }
})
