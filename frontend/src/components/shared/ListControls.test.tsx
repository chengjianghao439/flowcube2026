// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { within } from '@testing-library/dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { DocumentNumberLink } from './DocumentNumberLink'
import { ImportFilePicker } from './ImportSteps'
import { ReportRefresh } from './ReportRefresh'
import { TableScrollArea } from './TableScrollArea'

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

test('双击单号只打开一次，键盘激活仍能打开，双击行的其他位置保留原入口', () => {
  const open = vi.fn()
  const row = vi.fn()
  act(() => root.render(<div onDoubleClick={row}><DocumentNumberLink value="PO-1" onOpen={open} /></div>))
  const link = within(host).getByRole('button', { name: 'PO-1' })
  for (const detail of [1, 2]) link.dispatchEvent(new MouseEvent('click', { bubbles: true, detail }))
  link.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, detail: 2 }))
  expect(open).toHaveBeenCalledOnce()
  expect(row).not.toHaveBeenCalled()
  link.click()
  expect(open).toHaveBeenCalledTimes(2)
  link.parentElement!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, detail: 2 }))
  expect(row).toHaveBeenCalledOnce()
})

test('导入正在进行时按钮与关联的文件字段都不可再次打开，空闲时选择器与提示格式一致', () => {
  const select = vi.fn()
  const render = (busy: boolean) => act(() => root.render(<ImportFilePicker busy={busy} onSelect={select} compact />))
  render(false)
  const input = host.querySelector<HTMLInputElement>('input[type=file]')!
  expect(input.accept).toBe('.xlsx,.csv')
  const label = input.labels![0]
  expect(label.textContent).toContain('.xlsx、.csv（UTF-8）')
  const click = vi.fn()
  input.addEventListener('click', click)
  within(host).getByRole('button', { name: '选择文件并上传' }).click()
  expect(click).toHaveBeenCalledOnce()
  render(true)
  within(host).getByRole('button', { name: '导入中…' }).click()
  label.click()
  expect(click).toHaveBeenCalledOnce()
  expect(input.disabled).toBe(true)
  expect(select).not.toHaveBeenCalled()
})

test('报表请求中或查询不可用时禁止再次刷新', () => {
  const refresh = vi.fn()
  for (const [busy, disabled] of [[true, false], [false, true], [false, false]]) {
    act(() => root.render(<ReportRefresh busy={busy} disabled={disabled} onRefresh={refresh} />))
    within(host).getByRole('button', { name: busy ? '刷新中…' : '立即刷新' }).click()
    expect(refresh).toHaveBeenCalledTimes(busy || disabled ? 0 : 1)
  }
})

test('明细表横向溢出时不显示导航栏，保留读屏说明、键盘横移和边缘状态', () => {
  let measure: () => void
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { measure = callback }
    observe() {}
    disconnect() {}
  })
  act(() => root.render(<TableScrollArea aria-label="明细"><table><tbody /></table></TableScrollArea>))
  const page = within(host)
  const region = page.getByRole('region', { name: '明细' })
  let width = 500
  Object.defineProperties(region, {
    clientWidth: { value: 500 }, scrollWidth: { get: () => width },
    clientHeight: { value: 200 }, scrollHeight: { value: 400 },
  })
  act(() => measure())
  expect(region.tabIndex).toBe(0)
  expect(page.queryByRole('button')).toBeNull()
  expect(region.hasAttribute('aria-describedby')).toBe(false)
  width = 800
  act(() => measure())
  expect(page.queryByRole('button')).toBeNull()
  expect(region.parentElement!.querySelector(':scope > :not(.sr-only)')).toBe(region)
  const hint = page.getByText(/可横向滚动/)
  expect(hint.classList.contains('sr-only')).toBe(true)
  expect(region.getAttribute('aria-describedby')).toBe(hint.id)
  expect(hint.textContent).toContain('左右方向键')
  const checkEdges = (left: boolean, right: boolean) => {
    region.dispatchEvent(new Event('scroll'))
    expect(region.hasAttribute('data-scroll-left')).toBe(left)
    expect(region.hasAttribute('data-scroll-right')).toBe(right)
  }
  checkEdges(false, true)
  region.dispatchEvent(new KeyboardEvent('keydown', { key: 'End' }))
  expect(region.scrollLeft).toBe(300)
  checkEdges(true, false)
  region.scrollLeft = 120
  checkEdges(true, true)
  region.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home' }))
  expect(region.scrollLeft).toBe(0)
  checkEdges(false, true)
  width = 500
  act(() => measure())
  expect(page.queryByRole('button')).toBeNull()
  expect(region.hasAttribute('aria-describedby')).toBe(false)
  checkEdges(false, false)
})
