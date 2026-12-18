// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { fireEvent, getByRole } from '@testing-library/dom'
import { expect, test } from 'vitest'
import { Calendar } from './calendar'

test('日历切换月份使用中文控件名，前后翻月可回到原月份', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  try {
    act(() => root.render(<Calendar mode="single" defaultMonth={new Date(2026, 5, 17)} />))
    const month = () => host.querySelector('[aria-live]')?.textContent
    const initial = month()
    expect(initial).toBeTruthy()
    const arrows = () => ['上个月', '下个月'].map(name => getByRole(host, 'button', { name }).querySelector('svg'))
    const previous = arrows()
    expect(previous.every(Boolean)).toBe(true)
    act(() => root.render(<Calendar mode="single" defaultMonth={new Date(2026, 5, 17)} />))
    // 弹窗的 FocusScope 会监听移除节点。输入框失焦时不应重建导航图标。
    arrows().forEach((icon, i) => expect(icon).toBe(previous[i]))
    act(() => { fireEvent.click(getByRole(host, 'button', { name: '下个月' })) })
    expect(month()).not.toBe(initial)
    act(() => { fireEvent.click(getByRole(host, 'button', { name: '上个月' })) })
    expect(month()).toBe(initial)
  } finally {
    act(() => root.unmount())
    host.remove()
  }
})
