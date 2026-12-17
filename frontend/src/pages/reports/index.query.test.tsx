// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { fireEvent, getByRole, getByText } from '@testing-library/dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { getPurchaseStatsApi, getSaleStatsApi } from '@/api/reports'
import { useWorkspaceStore } from '@/store/workspaceStore'
import { todayYmd } from '@/lib/dateTime'
import ReportsPage from './index'

vi.mock('@/api/reports', () => ({
  getPurchaseStatsApi: vi.fn(),
  getSaleStatsApi: vi.fn(),
  getInventoryStatsApi: vi.fn(),
  getPurchasePriceTrendApi: vi.fn(),
}))

const can = vi.hoisted(() => vi.fn(() => true))
vi.mock('@/hooks/usePermission', () => ({ usePermission: () => ({ can }) }))

let host: HTMLDivElement, root: Root, client: QueryClient
beforeEach(async () => {
  can.mockReturnValue(true)
  vi.spyOn(useWorkspaceStore.getState(), 'addTab').mockReturnValue(false)
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.mocked(getPurchaseStatsApi).mockReset().mockImplementation(() => new Promise(() => {}))
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await act(async () => root.render(<MemoryRouter initialEntries={['/reports']}><QueryClientProvider client={client}><ReportsPage /></QueryClientProvider></MemoryRouter>))
})
afterEach(() => { act(() => root.unmount()); client.clear(); host.remove(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

const dates = () => [...host.querySelectorAll('input')] as HTMLInputElement[]
const button = (name: string) => getByRole(host, 'button', { name })

test('初次读取的北京时间区间同时显示在起止输入和已应用提示', async () => {
  const day = todayYmd()
  expect(getPurchaseStatsApi).toHaveBeenCalledExactlyOnceWith({ startDate: day, endDate: day })
  expect(dates().map(input => input.value)).toEqual([day, day])
  expect(host.textContent).toContain(`已应用日期：${day} 至 ${day}`)
  expect(getByRole(host, 'textbox', { name: '开始日期' })).toBe(dates()[0])
  expect(getByRole(host, 'textbox', { name: '结束日期' })).toBe(dates()[1])
})

test('保留非法日期供修正，查询只应用合法日期，重置仍明确查询不限日期', async () => {
  const day = todayYmd()
  const start = dates()[0]
  await act(async () => { fireEvent.change(start, { target: { value: '2026-02-31' } }); fireEvent.focusOut(start) })
  expect(start.value).toBe('2026-02-31')
  expect(start.getAttribute('aria-invalid')).toBe('true')
  const invalid = new Event('invalid', { cancelable: true })
  await act(async () => { start.dispatchEvent(invalid) })
  expect(invalid.defaultPrevented).toBe(true)
  expect(getByRole(host, 'alert').textContent).toContain('请输入有效日期')
  await act(async () => { button('查询').click() })
  expect(getPurchaseStatsApi).toHaveBeenCalledExactlyOnceWith({ startDate: day, endDate: day })
  expect(host.textContent).toContain(`已应用日期：${day} 至 ${day}`)

  await act(async () => { fireEvent.change(start, { target: { value: '2025-1-2' } }); fireEvent.focusOut(start) })
  expect(start.value).toBe('2025-01-02')
  expect(getPurchaseStatsApi).toHaveBeenCalledTimes(1)
  await act(async () => { button('查询').click() })
  expect(getPurchaseStatsApi).toHaveBeenLastCalledWith({ startDate: '2025-01-02', endDate: day })
  expect(host.textContent).toContain(`已应用日期：2025-01-02 至 ${day}`)

  await act(async () => { fireEvent.change(start, { target: { value: '2025-02-31' } }); fireEvent.focusOut(start) })
  await act(async () => { button('重置').click() })
  expect(getPurchaseStatsApi).toHaveBeenLastCalledWith({ startDate: '', endDate: '' })
  expect(dates().map(input => input.value)).toEqual(['', ''])
  expect(host.textContent).toContain('已应用日期：不限')
})

test.each([true, false])('销售榜明细保留客户 ID 和已应用日期，历史无 ID 按名称检索，查看权限 %s', async allowed => {
  can.mockReturnValue(allowed)
  const addTab = vi.mocked(useWorkspaceStore.getState().addTab)
  const rows = [
    { customerId: 81, customerName: '合成甲 & A', orderCount: 1, totalAmount: 50 },
    { customerId: 82, customerName: '合成甲 & AB', orderCount: 1, totalAmount: 40 },
    { customerName: '历史乙', orderCount: 1, totalAmount: 10 },
  ]
  const data = { byCustomer: rows, byMonth: [], byProduct: [] }
  vi.mocked(getSaleStatsApi).mockResolvedValue(data)
  client.setQueryData(['report-sale', { startDate: todayYmd(), endDate: todayYmd() }], data)
  await act(async () => button('销售统计').click())
  await act(async () => { fireEvent.doubleClick(getByText(host, rows[0].customerName)) })
  if (!allowed) {
    expect(addTab).not.toHaveBeenCalled()
    return
  }
  expect(addTab).toHaveBeenCalledTimes(1)
  const path = new URL(addTab.mock.calls[0][0].path, 'https://example.invalid')
  expect(path.pathname).toBe('/sale')
  expect(path.searchParams.get('customerId')).toBe('81')
  expect(path.searchParams.get('customerName')).toBe(rows[0].customerName)
  expect(path.searchParams.has('keyword')).toBe(false)
  expect(path.searchParams.get('startDate')).toBe(todayYmd())
  expect(path.searchParams.get('endDate')).toBe(todayYmd())
  expect(host.textContent).toContain('客户销售排名 Top 20')
  await act(async () => { fireEvent.doubleClick(getByText(host, rows[2].customerName)) })
  const legacy = new URL(addTab.mock.calls[1][0].path, 'https://example.invalid')
  expect(legacy.searchParams.has('customerId')).toBe(false)
  expect(legacy.searchParams.get('keyword')).toBe('历史乙')
})
