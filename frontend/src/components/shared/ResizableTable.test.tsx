// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { ResizableTable } from './ResizableTable'

let host: HTMLDivElement, root: Root
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  localStorage.clear()
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
})
afterEach(() => { act(() => root.unmount()); host.remove(); localStorage.clear() })
const columns = [{ key: 'code', title: '编码', width: 160 }, { key: 'quantity', title: '数量', width: 100 }, { key: 'actions', title: '操作', width: 120 }]
function render() {
  act(() => root.render(<ResizableTable columns={columns} columnStorageKey="plain-review"><tbody><tr><td>SKU-01</td><td><input aria-label="数量" defaultValue="80" /></td><td><button type="button">删除</button></td></tr></tbody></ResizableTable>))
}
test('内侧列提供相同的列宽把手且最右列不渲染外侧把手，调整不重建数量输入或产生占位列', () => {
  render()
  const input = host.querySelector('input')!
  const handles = host.querySelectorAll<HTMLButtonElement>('thead button')
  expect([...handles].map(button => button.getAttribute('aria-label'))).toEqual(['调整编码列宽', '调整数量列宽'])
  act(() => handles[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })))
  expect([...host.querySelectorAll('col')].map(col => col.style.width)).toEqual(['170px', '90px', '120px'])
  expect(host.querySelector('input')).toBe(input)
  expect(input.value).toBe('80')
  expect(host.querySelectorAll('thead th')).toHaveLength(3)
  expect(host.querySelectorAll('tbody td')).toHaveLength(3)
})
test('普通明细固定业务字段顺序，旧列宽记忆不能令表头与行错位', () => {
  localStorage.setItem('flowcube:table-columns:plain-review', JSON.stringify({ order: ['actions', 'quantity', 'code'], widths: { code: 210, quantity: 100, actions: 120 }, widthUnit: 'px' }))
  render()
  expect([...host.querySelectorAll('thead th')].map(cell => cell.textContent)).toEqual(['编码', '数量', '操作'])
  expect([...host.querySelectorAll('col')].map(col => col.style.width)).toEqual(['210px', '100px', '120px'])
  expect(host.querySelector('tbody td')?.textContent).toBe('SKU-01')
})

test.each([
  ['单位', -1, null],
  ['单位', 0, null],
  ['单位', 'ArrowLeft', null],
  ['数量', -1, null],
  ['数量', 'ArrowLeft', null],
  ['单位', 1, [80, 80, 96, 80]],
  ['单位', 'ArrowRight', [80, 80, 96, 80]],
  ['单价', -30, [64, 80, 80, 96]],
  ['单价', 'ArrowLeft', [64, 80, 86, 90]],
] as const)('采购退货明细的%s列调整 %s，窄列不反向放大，实际变更才保存', (title, adjustment, saved) => {
  const fields = [
    { key: 'unit', title: '单位', width: 64 },
    { key: 'quantity', title: '数量', width: 80 },
    { key: 'unitPrice', title: '单价', width: 96 },
    { key: 'actions', title: '操作', width: 80 },
  ]
  act(() => root.render(<ResizableTable columns={fields} columnStorageKey="plain-review">
    <tbody><tr><td>套</td><td>2</td><td>10</td><td>删</td></tr></tbody>
  </ResizableTable>))
  const handle = host.querySelector(`[aria-label="调整${title}列宽"]`)!
  if (typeof adjustment === 'number') {
    act(() => handle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 300 })))
    act(() => window.dispatchEvent(new MouseEvent('mouseup', { clientX: 300 + adjustment })))
  } else {
    act(() => handle.dispatchEvent(new KeyboardEvent('keydown', { key: adjustment, bubbles: true })))
  }
  const storage = localStorage.getItem('flowcube:table-columns:plain-review')
  if (saved) {
    expect(JSON.parse(storage!)).toEqual({
      order: ['unit', 'quantity', 'unitPrice', 'actions'], widthUnit: 'px',
      widths: { unit: saved[0], quantity: saved[1], unitPrice: saved[2], actions: saved[3] },
    })
  } else {
    expect(storage).toBeNull()
    expect(host.querySelector('table')!.style.width).toBe('100%')
  }
  expect([...host.querySelectorAll('col')].map(col => col.style.width)).toEqual((saved ?? [64, 80, 96, 80]).map(w => `${w}px`))
})

test('按 Enter 适配没有子元素的纯文本，保持其他列与原单元格', () => {
  render()
  const cell = host.querySelector<HTMLTableCellElement>('tbody td')!
  const longCode = 'SKU-01 合成加长规格标识'
  cell.textContent = longCode
  const measure = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return { width: this.parentElement === cell && this.textContent === longCode ? 280.4 : 0 } as DOMRect
  })
  try {
    const handle = host.querySelector<HTMLButtonElement>('[aria-label="调整编码列宽"]')!
    act(() => handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    expect([...host.querySelectorAll('col')].map(col => col.style.width)).toEqual(['317px', '100px', '120px'])
    expect(cell.textContent).toBe(longCode)
    expect(cell.children).toHaveLength(0)
  } finally {
    measure.mockRestore()
  }
})
