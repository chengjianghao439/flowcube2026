// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, test, vi } from 'vitest'
import { MonthlyAmountChart } from './MonthlyAmountChart'

test('多月图表聚焦滚动外框，保留可读明细，缩短后不多停一站', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  let resized: (() => void) | undefined
  vi.stubGlobal('ResizeObserver', class {
    private readonly notify: () => void
    constructor(notify: () => void) { this.notify = notify }
    observe(element: Element) {
      if (element.getAttribute('role') === 'region') resized = this.notify
    }
    unobserve() {}
    disconnect() {}
  })
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const rows = Array.from({ length: 12 }, (_, i) => ({
    month: `2026-${String(i + 1).padStart(2, '0')}`, totalAmount: i + 0.67, orderCount: 2,
  }))
  const draw = (n: number) => act(() => root.render(<MonthlyAmountChart rows={rows.slice(0, n)} label="采购额" />))
  try {
    draw(12)
    const panel = host.querySelector<HTMLElement>('[role="region"][aria-label="采购额"]')!
    expect(panel).not.toBeNull()
    Object.defineProperty(panel, 'clientHeight', { value: 320 })
    Object.defineProperty(panel, 'scrollHeight', { configurable: true, value: 540 })
    draw(12)
    expect(panel.tabIndex).toBe(0)
    panel.focus()
    expect(document.activeElement).toBe(panel)
    expect(host.querySelectorAll('tbody tr')).toHaveLength(12)
    expect(host.querySelector('tbody tr:last-child')?.textContent).toContain('11.67')
    expect(host.querySelector('table')?.closest('[aria-hidden="true"]')).toBeNull()
    draw(3)
    // 图框先变矮，图内 SVG 到下一帧才用新高度，外框尺寸无需再变化。
    resized!()
    Object.defineProperty(panel, 'scrollHeight', { value: 180 })
    await new Promise(resolve => requestAnimationFrame(resolve))
    expect(panel.hasAttribute('tabindex')).toBe(false)
  } finally {
    act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})
