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
    act(() => { fireEvent.click(getByRole(host, 'button', { name: '下个月' })) })
    expect(month()).not.toBe(initial)
    act(() => { fireEvent.click(getByRole(host, 'button', { name: '上个月' })) })
    expect(month()).toBe(initial)
  } finally {
    act(() => root.unmount())
    host.remove()
  }
})
