// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, expect, test, vi } from 'vitest'
import { TabPathContext } from '@/components/layout/TabPathContext'
import BarcodePrintQueryPage from './index'
import { BARCODE_PRINT_STATUS_OPTIONS } from './constants'

const rows = vi.hoisted(() => [
  { recordId: 1, category: 'inbound', inboundTaskId: 1, bizNo: 'IT-1', latestJob: { statusKey: 'failed' } },
  { recordId: 2, category: 'inbound', inboundTaskId: 2, bizNo: 'IT-2', latestJob: { statusKey: 'failed' } },
  { recordId: 3, category: 'inbound', inboundTaskId: 2, bizNo: 'IT-2', latestJob: { statusKey: 'timeout' } },
  { recordId: 4, category: 'inbound', inboundTaskId: 1, bizNo: 'IT-1', latestJob: { statusKey: 'queued' } },
  { recordId: 5, category: 'inbound', inboundTaskId: 1, bizNo: 'IT-1', latestJob: { statusKey: 'unassigned' } },
  // 作废容器：行级业务状态 voided，但最近任务结果仍是「已打印」——两者必须同一条里都看得到
  { recordId: 6, category: 'inbound', inboundTaskId: 9, bizNo: 'IT-9', barcodeStatusKey: 'voided', voidReason: '入库撤回', latestJob: { statusKey: 'success', printStateLabel: '已打印' } },
  // 因作废被撤回终结的任务：结果要说「未出纸」，不能说成「打印失败」
  { recordId: 7, category: 'inbound', inboundTaskId: 9, bizNo: 'IT-9', barcodeStatusKey: 'voided', latestJob: { statusKey: 'voided_job', printStateLabel: '未出纸（库存条码已作废）' } },
  { recordId: 8, category: 'outbound', packageStatus: 1, canReprint: false, barcodeStatusKey: 'voided', barcodeStatusLabel: '箱贴已失效', voidReason: '请重新封箱', latestJob: { statusKey: 'success' } },
  { recordId: 9, category: 'outbound', packageStatus: 2, canReprint: true, barcodeStatusKey: 'sealed', barcodeStatusLabel: '已封箱', latestJob: { statusKey: 'success' } },
  { recordId: 10, category: 'outbound', canReprint: true, latestJob: { statusKey: 'success' } },
  { recordId: 11, category: 'outbound', packageStatus: 3, canReprint: false, barcodeStatusKey: 'voided', barcodeStatusLabel: '箱子已作废', latestJob: { statusKey: 'cancelled' } },
].map(row => ({ ...row, waveId: 11, waveNo: 'WAVE-11' })))
vi.mock('@tanstack/react-query', async importOriginal => ({
  ...await importOriginal<typeof import('@tanstack/react-query')>(),
  useQuery: () => ({ data: { list: rows, pagination: { total: rows.length } }, isLoading: false }),
  useMutation: () => ({ mutate: vi.fn(), isPending: false }),
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}))
vi.mock('@/api/print-jobs', () => ({ getBarcodePrintRecordsApi: vi.fn(), reprintBarcodeRecordApi: vi.fn() }))
vi.mock('@/store/workspaceStore', () => ({ useWorkspaceStore: () => vi.fn() }))
vi.mock('@/hooks/useActiveWorkspaceTab', () => ({ useActiveWorkspaceTab: () => true }))
vi.mock('@/hooks/usePermission', () => ({ usePermission: () => ({ can: () => true }) }))
vi.mock('@/components/shared/TableActionsMenu', () => ({
  default: ({ primaryDisabled }: { primaryDisabled: boolean }) => <button disabled={primaryDisabled}>补打</button>,
}))
vi.mock('@/components/shared/DataTable', () => ({
  default: ({ columns, data }: {
    columns: Array<{ key: string; render?: (value: unknown, row: unknown) => React.ReactNode }>
    data: unknown[]
  }) => <div>{data.map((row, index) => (
    <div key={index} data-row-index={index}>{columns.filter(column => ['barcodeStatusKey', 'latestJob', 'printer', 'action'].includes(column.key)).map(column => (
      <div key={column.key} data-column-key={column.key}>{column.render?.(undefined, row)}</div>
    ))}</div>
  ))}</div>,
}))
vi.mock('./BarcodePrintQueryDialog', () => ({ default: () => null }))
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const host = document.createElement('div')
let root: ReturnType<typeof createRoot>
function render(query = '') {
  root = createRoot(host)
  act(() => root.render(<MemoryRouter initialEntries={[`/settings/barcode-print-query${query}`]}><BarcodePrintQueryPage /></MemoryRouter>))
}
afterEach(() => act(() => root.unmount()))

test('普通全量列表不把首条记录的收货单当成当前链路', () => {
  render()
  expect(host.textContent).not.toContain('当前正在处理收货打印任务')
  expect(host.textContent).not.toContain('返回收货详情')
})

test.each(['-1', '1.5', 'abc', '0'])('非法收货单参数 %s 不生成当前链路', id => {
  render(`?inboundTaskId=${id}`)
  expect(host.textContent).not.toContain('当前正在处理收货打印任务')
})

test('显式收货单上下文只统计该单，不能混入其他单失败和超时', () => {
  render('?inboundTaskId=1')
  expect(host.textContent).toContain('当前正在处理收货打印任务')
  expect(host.textContent).toContain('IT-1')
  const count = (label: string) => Array.from(host.querySelectorAll('p')).find(p => p.textContent === label)?.nextElementSibling?.textContent
  expect(count('打印失败')).toBe('1')
  expect(count('超时待确认')).toBe('0')
  expect(count('仍在排队 / 打印中')).toBe('1')
  expect(count('未配置打印机')).toBe('1')
})

test('未配置打印机有独立筛选和任务状态标签', () => {
  render('?inboundTaskId=1')
  expect(BARCODE_PRINT_STATUS_OPTIONS).toContainEqual({ value: 'unassigned', label: '未配置打印机' })
  expect(host.querySelector('[data-row-index="4"] [data-column-key="latestJob"]')?.textContent).toBe('未配置打印机')
})

test.each(['outbound', 'logistics'])('%s 的未配置计数不混入真正超时和普通失败', category => {
  render(`?category=${category}`)
  const count = (label: string) => Array.from(host.querySelectorAll('p')).find(p => p.textContent === label)?.nextElementSibling?.textContent
  expect(count('未配置打印机')).toBe('1')
  expect(count('超时待确认')).toBe('1')
  expect(count('打印失败')).toBe('2')
  expect(count('仍在排队 / 打印中')).toBe('1')
})

// 2026-09-27 GUI 验收：作废把「最近任务结果」整个覆盖掉，同一行只剩「条码已作废」。
test('作废行同时显示业务状态与最近打印任务状态', () => {
  render()
  const row = host.querySelector('[data-row-index="5"]')
  const business = row?.querySelector('[data-column-key="barcodeStatusKey"]')?.textContent
  expect(business).toContain('条码已作废')
  expect(business).toContain('原因：入库撤回')
  expect(row?.querySelector('[data-column-key="latestJob"]')?.textContent).toBe('已打印')
  expect(host.querySelector('[data-row-index="3"] [data-column-key="barcodeStatusKey"]')?.textContent).toBe('—')
})

test('因作废被撤回终结的任务显示「未出纸」，不复用「打印失败」文案', () => {
  render()
  expect(host.textContent).toContain('未出纸')
})

test('两个打印查询缓存标签各自保留原收货上下文，不能读取全局另一单参数', () => {
  root = createRoot(host)
  const renderTabs = (globalId: number) => act(() => root.render(<MemoryRouter initialEntries={[`/settings/barcode-print-query?category=inbound&inboundTaskId=${globalId}`]}><div data-tab="A"><TabPathContext.Provider value="/settings/barcode-print-query?category=inbound&inboundTaskId=1"><BarcodePrintQueryPage /></TabPathContext.Provider></div><div data-tab="B"><TabPathContext.Provider value="/settings/barcode-print-query?category=inbound&inboundTaskId=2"><BarcodePrintQueryPage /></TabPathContext.Provider></div></MemoryRouter>))
  renderTabs(2)
  expect(host.querySelector('[data-tab="A"]')!.textContent).toContain('IT-1')
  const count = (selector: string, label: string) => [...host.querySelector(selector)!.querySelectorAll('p')].find(p => p.textContent === label)?.nextElementSibling?.textContent
  expect(count('[data-tab="A"]', '打印失败')).toBe('1')
  expect(count('[data-tab="B"]', '打印失败')).toBe('1')
  expect(count('[data-tab="A"]', '超时待确认')).toBe('0')
  expect(count('[data-tab="B"]', '超时待确认')).toBe('1')
})

test('出库箱贴分列显示有效性与打印结果，旧服务缺箱状态不能发起补打', () => {
  render('?category=outbound')
  const cell = (index: number, key: string) =>
    host.querySelector(`[data-row-index="${index}"] [data-column-key="${key}"]`)
  const disabled = (index: number) => cell(index, 'action')?.querySelector('button')?.disabled
  expect(cell(7, 'barcodeStatusKey')?.textContent).toContain('箱贴已失效')
  expect(cell(7, 'barcodeStatusKey')?.textContent).toContain('请重新封箱')
  expect(cell(7, 'latestJob')?.textContent).toBe('已打印')
  expect(disabled(7)).toBe(true)
  expect(cell(8, 'barcodeStatusKey')?.textContent).toContain('已封箱')
  expect(disabled(8)).toBe(false)
  expect(cell(9, 'barcodeStatusKey')?.textContent).toContain('箱状态待核实')
  expect(disabled(9)).toBe(true)
  expect(cell(10, 'barcodeStatusKey')?.textContent).toContain('箱子已作废')
  expect(cell(10, 'latestJob')?.textContent).toBe('已取消')
  expect(disabled(10)).toBe(true)
})
