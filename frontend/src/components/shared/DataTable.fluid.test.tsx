// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import DataTable from './DataTable'
import type { TableColumn } from '@/types'

type Row = { id: number; identity: string }
const storageKey = 'flowcube:table-columns:fluid-test'
let host: HTMLDivElement
let root: Root

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  localStorage.clear()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => window.dispatchEvent(new Event('blur')))
  act(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
})

function render(columns: TableColumn<Row>[], selectable = false) {
  act(() => root.render(<DataTable columns={columns} data={[{ id: 1, identity: 'GL76c9c150P0完整商品身份' }]} fluid selectable={selectable} columnStorageKey="fluid-test" />))
}
function weightedColumns(weights: number[]): TableColumn<Row>[] {
  return weights.map((width, index) => ({ key: index === 0 ? 'identity' : `field${index}`, title: index === weights.length - 1 ? '操作' : `字段${index}`, width }))
}
function table() { return host.querySelector('table')! }
function colWidths() { return Array.from(host.querySelectorAll('col'), col => col.style.width) }

test.each([8, 10, 15])('%i 列等权列表给操作保留 128px，其余列随权重扩展，窄屏滚动容器仍在表格内部', count => {
  render(weightedColumns(Array(count).fill(1)))
  expect(table().style.width).toBe('100%')
  expect(table().style.minWidth).toBe(`${128 * count}px`)
  const widths = colWidths().map(Number.parseFloat)
  expect(widths.reduce((sum, value) => sum + value, 0)).toBeCloseTo(100)
  expect(widths.every(value => value === 100 / count)).toBe(true)
  expect(host.querySelector('[data-table-scroll]')?.classList.contains('overflow-x-auto')).toBe(true)
  expect(host.textContent).toContain('GL76c9c150P0完整商品身份')
  // 操作与普通列共用同一表面，不再固定右侧或单独加深分隔线。
  const bodyCells = host.querySelectorAll('tbody td')
  const headerCells = host.querySelectorAll('thead th')
  expect(bodyCells[bodyCells.length - 1].className).toBe(bodyCells[0].className)
  expect(headerCells[headerCells.length - 1].className).toBe(headerCells[0].className)
  expect(localStorage.getItem(storageKey)).toBeNull()
})

test('销售历史比例权重合计 104，按有效比例归一后 7 权重经办人仍有 96px，保留所有列的比例', () => {
  const weights = [14, 14, 8, 10, 15, 8, 8, 7, 10, 10]
  render(weightedColumns(weights))
  expect(table().style.minWidth).toBe('1427px')
  const widths = colWidths().map(Number.parseFloat)
  expect(widths.reduce((sum, value) => sum + value, 0)).toBeCloseTo(100)
  weights.forEach((weight, index) => expect(widths[index]).toBeCloseTo(weight / 104 * 100))
  expect(Number.parseFloat(table().style.minWidth) * widths[7] / 100).toBeGreaterThanOrEqual(96)
  expect(Number.parseFloat(table().style.minWidth) * widths[9] / 100).toBeGreaterThanOrEqual(128)
})

test('销售列表按当前十列像素参考值归一，显式下限与操作列宽度均保留', () => {
  const columns = [
    { key: 'orderNo', title: '销售单号', width: 160, minWidth: 152 },
    { key: 'customerName', title: '客户', width: 124, minWidth: 112 },
    { key: 'status', title: '状态', width: 104, minWidth: 104 },
    { key: 'totalAmount', title: '折后金额', width: 108, minWidth: 108 },
    { key: 'receivableStatus', title: '回款状态', width: 100, minWidth: 100 },
    { key: 'warehouseName', title: '仓库', width: 112, minWidth: 112 },
    { key: 'operatorName', title: '经办人', width: 90, minWidth: 90 },
    { key: 'createdAt', title: '创建时间', width: 150, minWidth: 150 },
    { key: 'remark', title: '备注', width: 92, minWidth: 80 },
    { key: 'id', title: '操作', width: 144, minWidth: 144 },
  ]
  render(columns)
  const min = Number.parseFloat(table().style.minWidth)
  expect(min).toBe(1184)
  const widths = colWidths().map(Number.parseFloat)
  columns.forEach((column, index) => expect(min * widths[index] / 100).toBeCloseTo(column.width))
  expect(localStorage.getItem(storageKey)).toBeNull()
})

test.each([
  ['采购计划', [220, 102, 100, 100, 100, 100, 150, 90]],
  ['退款', [170, 150, 120, 120, 90, 160, 100]],
  ['客户', [120, 180, 100, 130, 160, 150, 110, 110, 96, 120]],
] as const)('%s的操作列保留默认 128px 下限，指定 minWidth 时可覆盖', (_, widths) => {
  const columns = weightedColumns([...widths])
  const actionWidth = () => Number.parseFloat(table().style.minWidth) * Number.parseFloat(colWidths().at(-1)!) / 100
  render(columns)
  expect(actionWidth()).toBeCloseTo(128)
  const minWidth = widths.at(-1)!
  render(columns.map(col => col.title === '操作' ? { ...col, minWidth } : col))
  expect(actionWidth()).toBeCloseTo(minWidth)
  expect(localStorage.getItem(storageKey)).toBeNull()
})

test('选择列固定 56px，业务列仅分配余下宽度，不把选择列挤入归一权重', () => {
  render(weightedColumns([25, 35, 40]), true)
  expect(table().style.minWidth).toBe('440px')
  expect(colWidths()).toEqual(['56px', '25%', '35%', '40%'])
})

test.each([
  [{ key: 'identity', title: '商品身份', width: 7 }, 96],
  [{ key: 'id', title: '操作', width: 7 }, 128],
] as const)('单列 %j 分配完整业务宽度，不被原始权重放大', (column, minimum) => {
  render([column])
  expect(table().style.minWidth).toBe(`${minimum}px`)
  expect(colWidths()).toEqual(['100%'])
})

test.each([false, true])('无业务列时不产生 NaN/Infinity；选择列启用=%s', selectable => {
  render([], selectable)
  expect(Number.parseFloat(table().style.minWidth)).toBe(selectable ? 56 : 0)
  expect(colWidths()).toEqual(selectable ? ['56px'] : [])
})

test('旧百分比记忆决定有效权重与下限，不被当前默认值或归一结果改写', () => {
  const saved = JSON.stringify({ order: ['identity', 'field1', 'field2'], widths: { identity: 25, field1: 35, field2: 40 } })
  localStorage.setItem(storageKey, saved)
  render(weightedColumns([1, 1, 1]))
  expect(colWidths()).toEqual(['25%', '35%', '40%'])
  expect(table().style.minWidth).toBe('384px')
  expect(localStorage.getItem(storageKey)).toBe(saved)
})

test('已经保存的像素列宽 80/90/128 不受比例表默认下限影响，选择列和存储保持原值', () => {
  const saved = JSON.stringify({ order: ['identity', 'field1', 'field2'], widths: { identity: 80, field1: 90, field2: 128 }, widthUnit: 'px' })
  localStorage.setItem(storageKey, saved)
  render(weightedColumns([25, 35, 40]), true)
  expect(colWidths()).toEqual(['56px', '80px', '90px', '128px'])
  expect(table().style.width).toBe('354px')
  expect(table().style.minWidth).toBe('100%')
  expect(localStorage.getItem(storageKey)).toBe(saved)
})

test('列可覆盖比例模式的像素下限，而不把该下限写成用户列宽', () => {
  const columns = weightedColumns([20, 80])
  columns[0].minWidth = 144
  render(columns)
  expect(table().style.minWidth).toBe('720px')
  expect(colWidths()).toEqual(['20%', '80%'])
  expect(localStorage.getItem(storageKey)).toBeNull()
})

test('比例模式拖动取消恢复可读下限，提交后以测量像素保存且不改其他列', () => {
  render(weightedColumns([25, 35, 40]), true)
  let frame: FrameRequestCallback | undefined
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => { frame = callback; return 1 })
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})
  const measured = [56, 100, 140, 160]
  host.querySelectorAll('col').forEach((col, index) => vi.spyOn(col, 'getBoundingClientRect').mockReturnValue({ width: measured[index] } as DOMRect))
  const handle = host.querySelector('[aria-label="调整字段0列宽"]')!
  act(() => handle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 300, button: 0 })))
  act(() => window.dispatchEvent(new MouseEvent('mousemove', { clientX: 280 })))
  expect(frame).toBeDefined()
  act(() => frame!(0))
  expect(table().style.minWidth).toBe('100%')
  expect(colWidths()).toEqual(['56px', '80px', '140px', '160px'])
  act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })))
  expect(table().style.minWidth).toBe('440px')
  expect(colWidths()).toEqual(['56px', '25%', '35%', '40%'])
  expect(localStorage.getItem(storageKey)).toBeNull()
  act(() => handle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 300, button: 0 })))
  act(() => window.dispatchEvent(new MouseEvent('mouseup', { clientX: 280 })))
  expect(colWidths()).toEqual(['56px', '80px', '140px', '160px'])
  expect(table().style.minWidth).toBe('100%')
  expect(JSON.parse(localStorage.getItem(storageKey)!)).toEqual({ order: ['identity', 'field1', 'field2'], widths: { identity: 80, field1: 140, field2: 160 }, widthUnit: 'px' })
})

test('供应商未配宽度的邮箱不会放大整表，操作列仍清晰', () => {
  const cols = weightedColumns([260,100,130,0,110,80,140])
  delete cols[3].width
  render(cols)
  const min = Number.parseFloat(table().style.minWidth)
  expect(min).toBeLessThanOrEqual(1100)
  const px = colWidths().map(w => min * parseFloat(w) / 100)
  expect(px[3]).toBeGreaterThanOrEqual(96)
  expect(px[6]).toBeGreaterThanOrEqual(128)
  expect(min).toBe(980)
  expect(px[3]).toBeCloseTo(160)
})

test('发票表混合未指定列宽和窄选择列时满足下限，无额外的整表膨胀', () => {
  const cols = weightedColumns([44,170,0,150,110,118,110,110,96,160,140])
  cols[0].minWidth = 52
  delete cols[2].width
  cols[2].minWidth = 140
  render(cols)
  const min = Number.parseFloat(table().style.minWidth)
  expect(min).toBeLessThan(1600)
  expect(min * parseFloat(colWidths()[2]) / 100).toBeGreaterThanOrEqual(139.99)
  expect(min * parseFloat(colWidths()[0]) / 100).toBeLessThan(65)
  expect(min * parseFloat(colWidths()[0]) / 100).toBeCloseTo(52)
})

test('旧百分比记忆遇到新增像素列，仍按原有比例计算，不改存储', () => {
  const saved = JSON.stringify({ widths: { identity: 25, field1: 35, field2: 40 }, widthUnit: 'percent' })
  localStorage.setItem(storageKey, saved)
  render(weightedColumns([160, 180, 200, 160]))
  const widths = colWidths().map(Number.parseFloat)
  expect(widths[0] / widths[1]).toBeCloseTo(25 / 35)
  expect(widths[3]).toBeCloseTo(25)
  expect(Number.parseFloat(table().style.minWidth)).toBeLessThan(520)
  expect(localStorage.getItem(storageKey)).toEqual(saved)
})

test('像素列宽与未声明宽度列混用时按像素尺度补齐缺省列，不再把整表撑到数千像素', () => {
  // 复现供应商管理表：6 列像素宽 + 1 列未声明宽度的邮箱列
  const columns: TableColumn<Row>[] = [
    { key: 'identity', title: '供应商 / 编码', width: 260 },
    { key: 'contact', title: '联系人', width: 100 },
    { key: 'phone', title: '电话', width: 130 },
    { key: 'email', title: '邮箱' },
    { key: 'settlement', title: '结算方式', width: 110 },
    { key: 'isActive', title: '状态', width: 80 },
    { key: 'actions', title: '操作', width: 140 },
  ]
  render(columns)
  expect(Number.parseFloat(table().style.minWidth)).toBeLessThanOrEqual(1100)
  const widths = colWidths().map(Number.parseFloat)
  expect(widths.reduce((sum, value) => sum + value, 0)).toBeCloseTo(100)
  // 未声明宽度的邮箱列与同表的像素参考值一起参与归一。
  expect(widths[3]).toBeGreaterThan(15)
  expect(widths[0]).toBeLessThan(30)
})

test('像素尺度表含 44px 勾选列与仅设 minWidth 的自适应列时，总表宽与各列之和相称', () => {
  // 旧版发票表只声明了 44px 自定义勾选列，客户列只给出 140px 下限。
  const columns: TableColumn<Row>[] = [
    { key: 'select', title: '', width: 44 },
    { key: 'identity', title: '销售单号', width: 170 },
    { key: 'partyName', title: '客户', minWidth: 140 },
    { key: 'accountNames', title: '收款开票账户', width: 150 },
    { key: 'orderTotal', title: '订单总额', width: 110 },
    { key: 'designatedPaid', title: '指定户已收', width: 118 },
    { key: 'invoicedAmount', title: '已开票', width: 110 },
    { key: 'remainingAmount', title: '待开票', width: 110 },
    { key: 'invoiceStatus', title: '状态', width: 96 },
    { key: 'invoiceNos', title: '发票号码', width: 160 },
    { key: 'actions', title: '操作', width: 140 },
  ]
  render(columns)
  expect(table().style.minWidth).toBe('1368px')
  const widths = colWidths().map(Number.parseFloat)
  expect(widths.reduce((sum, value) => sum + value, 0)).toBeCloseTo(100)
  expect(widths[0]).toBeCloseTo(44 / 1368 * 100, 1)
  expect(widths[2]).toBeCloseTo(160 / 1368 * 100, 1)
})

test('比例权重表出现未声明 width 的列时沿用显式列平均权重，不被误按像素尺度放大', () => {
  const columns: TableColumn<Row>[] = [
    { key: 'identity', title: '编码', width: 25 },
    { key: 'field1', title: '名称', width: 35 },
    { key: 'field2', title: '备注' },
  ]
  render(columns)
  const widths = colWidths().map(Number.parseFloat)
  expect(widths.reduce((sum, value) => sum + value, 0)).toBeCloseTo(100)
  expect(widths[0]).toBeCloseTo(25 / 90 * 100, 1)
  expect(widths[1]).toBeCloseTo(35 / 90 * 100, 1)
  expect(widths[2]).toBeCloseTo(30 / 90 * 100, 1)
})

test.each([52, 97.5])('实测宽度 %spx 的列原地松手，不因手动下限或取整覆盖旧比例', measured => {
  const saved = JSON.stringify({ widths: { identity: 13, field1: 87 }, widthUnit: 'percent' })
  localStorage.setItem(storageKey, saved)
  const cols = weightedColumns([52, 160])
  cols[0].minWidth = 52
  render(cols)
  host.querySelectorAll('col').forEach((col, index) => {
    const width = index === 0 ? measured : measured * 87 / 13
    vi.spyOn(col, 'getBoundingClientRect').mockReturnValue({ width } as DOMRect)
  })
  const handle = host.querySelector('[aria-label="调整字段0列宽"]')!
  act(() => handle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 300, button: 0 })))
  act(() => window.dispatchEvent(new MouseEvent('mouseup', { clientX: 300 })))
  expect(colWidths()).toEqual(['13%', '87%'])
  expect(localStorage.getItem(storageKey)).toBe(saved)
})

function renderNarrowColumn(measured = 62) {
  // 成套配件的单位列没有单独设置 minWidth，最小表宽下实际为 62px。
  render(weightedColumns([62, 138]))
  expect(table().style.minWidth).toBe('200px')
  expect(colWidths()).toEqual(['31%', '69%'])
  host.querySelectorAll('col').forEach((col, i) => {
    const width = i === 0 ? measured : measured * 69 / 31
    vi.spyOn(col, 'getBoundingClientRect').mockReturnValue({ width } as DOMRect)
  })
  return host.querySelector('[aria-label="调整字段0列宽"]')!
}

test.each([
  [299, 299, 62, 138],
  [328, 300, 90, 110],
  [328, 299, 90, 110],
])('62px 列从 300 拖到 %i、在 %i 松手，左拖不放大，右拖同步调窄邻列，拖回不保存', (moveX, endX, previewWidth, nextPreviewWidth) => {
  const handle = renderNarrowColumn()
  let frame: FrameRequestCallback | undefined
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => { frame = callback; return 1 })
  act(() => handle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 300 })))
  act(() => window.dispatchEvent(new MouseEvent('mousemove', { clientX: moveX })))
  act(() => frame!(0))
  expect.soft(colWidths()).toEqual([`${previewWidth}px`, `${nextPreviewWidth}px`])
  act(() => window.dispatchEvent(new MouseEvent('mouseup', { clientX: endX })))
  expect(localStorage.getItem(storageKey)).toBeNull()
  expect(colWidths()).toEqual(['31%', '69%'])
  expect(table().style.minWidth).toBe('200px')
})

test.each([62, 80])('%ipx 列按左方向键不放大、不写入像素记忆', measured => {
  const handle = renderNarrowColumn(measured)
  act(() => handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })))
  expect(localStorage.getItem(storageKey)).toBeNull()
  expect(colWidths()).toEqual(['31%', '69%'])
})

test.each(['鼠标', '方向键'])('62px 列用%s向右微调仍遵守 80px 手动下限，并同步调窄右侧邻列', input => {
  const handle = renderNarrowColumn()
  if (input === '鼠标') {
    act(() => handle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 300 })))
    act(() => window.dispatchEvent(new MouseEvent('mouseup', { clientX: 301 })))
  } else {
    act(() => handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })))
  }
  expect(colWidths()).toEqual(['80px', '120px'])
  expect(JSON.parse(localStorage.getItem(storageKey)!)).toEqual({
    order: ['identity', 'field1'], widths: { identity: 80, field1: 120 }, widthUnit: 'px',
  })
})

test.each([[56, 96], ['44px', '48px']])('窄像素列 %s 和 %s 也可与未声明宽度的列混用', (first, second) => {
  render([
    { key: 'identity', title: '编号', width: first },
    { key: 'field1', title: '单位', width: second },
    { key: 'field2', title: '备注' },
  ])
  const expected = [Number.parseFloat(String(first)), Number.parseFloat(String(second)), 160]
  const min = Number.parseFloat(table().style.minWidth)
  expect(min).toBe(expected.reduce((sum, w) => sum + w, 0))
  colWidths().forEach((w, i) => expect(min * Number.parseFloat(w) / 100).toBeCloseTo(expected[i]))
})

test.each([[80, 24], ['80%', '40%']])('比例 %s 和 %s 合计超过 100 时缺省列仍取平均权重', (first, second) => {
  render([
    { key: 'identity', title: '名称', width: first },
    { key: 'field1', title: '单位', width: second },
    { key: 'field2', title: '备注' },
  ])
  const widths = colWidths().map(Number.parseFloat)
  expect(widths[2]).toBeCloseTo(100 / 3)
  expect(widths[0] / widths[1]).toBeCloseTo(Number.parseFloat(String(first)) / Number.parseFloat(String(second)))
})
