// @vitest-environment jsdom
import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { fireEvent, getByRole } from '@testing-library/dom'
import { DatePicker } from './DatePicker'
import { AppDialog } from './AppDialog'
// Keep the real Popover/FocusScope; the calendar date rules are outside this
// keyboard-return test and a single focusable day avoids layout-only jsdom work.
vi.mock('@/components/ui/calendar', () => ({ Calendar: () => <button type="button">合成日历日</button> }))
let host: HTMLDivElement, root: ReturnType<typeof createRoot>
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
})
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals() })
async function until(predicate: () => boolean) {
  // FloatingUI has ongoing layout work in jsdom; wait for this concrete
  // dismissal/focus result, rather than draining every asynchronous task.
  for (let attempt = 0; attempt < 25 && !predicate(); attempt++) await new Promise(resolve => setTimeout(resolve, 0))
  expect(predicate()).toBe(true)
}
test('两个日期字段在隐式和显式标签下保持各自可访问名称', () => {
  act(() => root.render(<><label>创建日期（起）<DatePicker value="2026-10-02" onChange={vi.fn()} /></label><label htmlFor="end-date">创建日期（止）</label><DatePicker id="end-date" value="2026-10-08" onChange={vi.fn()} /></>))
  const [start, end] = host.querySelectorAll('input')
  expect(start.labels?.item(0)?.textContent).toBe('创建日期（起）')
  expect(end.labels?.item(0)?.textContent).toBe('创建日期（止）')
  expect(start.value).toBe('2026-10-02'); expect(end.value).toBe('2026-10-08')
})
test('查询日期的固定名称不混入展开日历的月份、按钮或日期文字', async () => {
  const change = vi.fn()
  act(() => root.render(<label>创建日期（起）<DatePicker aria-label="创建日期（起）" value="2026-10-08" onChange={change} /></label>))
  const input = host.querySelector('input')!
  act(() => input.focus())
  expect(getByRole(document.body, 'dialog', { name: '选择日期' })).toBeTruthy()
  expect(getByRole(document.body, 'textbox', { name: '创建日期（起）' })).toBe(input)
  act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
  await until(() => !document.querySelector('[role="dialog"]'))
  expect(getByRole(document.body, 'textbox', { name: '创建日期（起）' })).toBe(input)
  expect(input.value).toBe('2026-10-08')
  expect(change).not.toHaveBeenCalled()
})
test('Escape关闭日历后返回该日期输入，不再次展开或提交日期', async () => {
  const change = vi.fn()
  act(() => root.render(<DatePicker id="return-date" value="2026-10-08" onChange={change} />))
  const input = host.querySelector('input')!
  act(() => input.focus())
  expect(document.querySelector('[role="dialog"]')).not.toBeNull()
  change.mockClear()
  act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
  await until(() => !document.querySelector('[role="dialog"]') && document.activeElement === input)
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(document.activeElement).toBe(input)
  expect(change).not.toHaveBeenCalled()
})
test('嵌套查询窗中 Escape 只退出日历，第二次才关闭查询窗', async () => {
  const change = vi.fn()
  function Fixture() {
    const [open, setOpen] = useState(true)
    return <AppDialog open={open} onOpenChange={setOpen} dialogId="date-nested-fixture" title="查询条件">
      <input aria-label="单号" />
      <label htmlFor="nested-date">创建日期</label>
      <DatePicker id="nested-date" value="2026-10-08" onChange={change} />
    </AppDialog>
  }
  act(() => root.render(<Fixture />))
  const input = document.getElementById('nested-date')!
  act(() => input.focus())
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(2)
  change.mockClear()
  act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
  await until(() => document.querySelectorAll('[role="dialog"]').length === 1)
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('查询条件')
  expect(document.activeElement).toBe(input)
  expect(change).not.toHaveBeenCalled()
  act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
  await until(() => !document.querySelector('[role="dialog"]'))
})

test('非法日期在失焦后保留并关联原因，修正后才提交新值', async () => {
  const change = vi.fn()
  act(() => root.render(<DatePicker aria-label="业务日期" value="2026-10-08" onChange={change} />))
  const input = getByRole(host, 'textbox', { name: '业务日期' }) as HTMLInputElement
  act(() => { fireEvent.change(input, { target: { value: '2026-02-31' } }); fireEvent.focusOut(input) })
  expect(input.value).toBe('2026-02-31')
  expect(input.getAttribute('aria-invalid')).toBe('true')
  const feedback = document.getElementById(input.getAttribute('aria-describedby')!)!
  expect(feedback.textContent).toContain('有效日期')
  expect(change).not.toHaveBeenCalled()
  act(() => { fireEvent.change(input, { target: { value: '2026-2-28' } }); fireEvent.focusOut(input) })
  expect(input.value).toBe('2026-02-28')
  expect(input.getAttribute('aria-invalid')).not.toBe('true')
  expect(change).toHaveBeenCalledExactlyOnceWith('2026-02-28')
})

test('输入未变时 Tab 能直接进入查询日历，退出时回原输入且不触发查询', async () => {
  const change = vi.fn()
  act(() => root.render(<AppDialog open onOpenChange={vi.fn()} dialogId="date-tab" title="查询条件">
    <input aria-label="单号" />
    <DatePicker aria-label="创建日期" value="2026-10-08" onChange={change} />
  </AppDialog>))
  const input = getByRole(document.body, 'textbox', { name: '创建日期' })
  act(() => input.focus())
  const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
  act(() => { input.dispatchEvent(tab) })
  expect(document.activeElement).toBe(getByRole(document.body, 'button', { name: '合成日历日' }))
  act(() => { fireEvent.keyDown(document.activeElement!, { key: 'Escape' }) })
  await until(() => document.querySelectorAll('[role="dialog"]').length === 1 && document.activeElement === input)
  expect(change).not.toHaveBeenCalled()
})

test('非法日期按 Tab 不进入遮住错误的日历，也不拦截离开输入的键盘操作', async () => {
  const change = vi.fn()
  act(() => root.render(<><DatePicker aria-label="创建日期" value="2024-02-29" onChange={change} /><button>下一项</button></>))
  const input = host.querySelector('input')!
  act(() => {
    input.focus()
    fireEvent.change(input, { target: { value: '2025-02-29' } })
  })
  const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
  act(() => { input.dispatchEvent(tab) })
  expect(tab.defaultPrevented).toBe(false)
  await until(() => !document.querySelector('[role="dialog"]'))
  const next = getByRole(host, 'button', { name: '下一项' })
  act(() => next.focus())
  expect(input.value).toBe('2025-02-29')
  expect(document.activeElement).toBe(next)
  expect(getByRole(host, 'alert').id).toBe(input.getAttribute('aria-describedby'))
  expect(change).not.toHaveBeenCalled()
})

test('隐式标签下日历按钮不再激活输入框，保留选择和关闭行为', async () => {
  const change = vi.fn()
  act(() => root.render(<label>日期<DatePicker value="2026-10-08" onChange={change} /></label>))
  const input = host.querySelector('input')!
  act(() => input.focus())
  const day = getByRole(host, 'button', { name: '合成日历日' })
  const clear = getByRole(host, 'button', { name: '清除' })
  act(() => {
    day.focus()
    expect(fireEvent.click(day)).toBe(false)
    clear.focus()
    expect(fireEvent.click(clear)).toBe(false)
  })
  expect(change.mock.calls).toEqual([['']])
  await until(() => !host.querySelector('[role="dialog"]') && document.activeElement === input)
})

test('独立日历按钮不会阻止外层无关的默认事件', () => {
  act(() => root.render(<DatePicker aria-label="日期" value="" onChange={vi.fn()} />))
  act(() => host.querySelector('input')!.focus())
  const day = getByRole(host, 'button', { name: '合成日历日' })
  act(() => { expect(fireEvent.click(day)).toBe(true) })
})

test('非法日期按 Enter 保留输入焦点且不触发表单默认提交', () => {
  const change = vi.fn()
  act(() => root.render(<form><DatePicker aria-label="报表日期" value="2026-10-08" onChange={change} /><button>查询</button></form>))
  const input = getByRole(host, 'textbox', { name: '报表日期' }) as HTMLInputElement
  const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
  act(() => {
    input.focus()
    fireEvent.change(input, { target: { value: '2026-13-01' } })
    input.dispatchEvent(enter)
  })
  expect(enter.defaultPrevented).toBe(true)
  expect(document.activeElement).toBe(input)
  expect(input.value).toBe('2026-13-01')
  expect(input.getAttribute('aria-invalid')).toBe('true')
  expect(change).not.toHaveBeenCalled()
})
