// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { SectionVisibilityContext } from '@/components/layout/SectionVisibilityContext'
import FinanceDashboardPage from './index'

const api = vi.hoisted(() => ({ overview: vi.fn(), aging: vi.fn(), canRead: true }))
vi.mock('@/api/finance', () => ({ getFinanceDashboardApi: api.overview }))
vi.mock('@/api/payments', () => ({ getAgingApi: api.aging }))
vi.mock('@/hooks/usePermission', () => ({ usePermission: () => ({ can: () => api.canRead }) }))
vi.mock('@/components/shared/ChartContainer', () => ({ ChartContainer: () => <div data-chart /> }))

let host: HTMLDivElement, root: Root, client: QueryClient
const response = {
  range: { startDate: '2025-11-01', endDate: '2026-04-01' },
  summary: { totalBalance: 90, accountCount: 2, inAmount: 0, outAmount: 0, netAmount: 0, expenseTotal: 0 },
  accounts: [{ id: 1, name: '收款账户', balance: 100, share: 1.11 }, { id: 2, name: '待补足账户', balance: -10, share: -0.11 }],
  byBizType: [], monthly: [], expenseByCategory: [], pending: { approveCount: 0, payCount: 0 },
}
const side = { totalCount: 0, total: 0, overdueAmount: 0, overdueCount: 0, buckets: [], topParties: [] }

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  api.canRead = true
  api.overview.mockReset().mockResolvedValue(response)
  api.aging.mockReset().mockResolvedValue({ asOf: '2026-04-01', receivable: side, payable: side })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 300_000 } } })
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  client.clear()
})
async function settle() {
  await act(async () => {
    await vi.waitFor(() => expect(client.isFetching()).toBe(0))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
}
async function render(visible = true) {
  await act(async () => root.render(<QueryClientProvider client={client}><MemoryRouter>
    <SectionVisibilityContext.Provider value={visible}><FinanceDashboardPage /></SectionVisibilityContext.Provider>
  </MemoryRouter></QueryClientProvider>))
  await settle()
  if (visible) expect(host.textContent).toContain('账户余额合计')
}
function button(text: string) {
  const result = [...host.querySelectorAll('button')].find(b => b.textContent === text)
  expect(result, text).toBeDefined()
  return result!
}
async function changeDate(label: string, value: string, enter = false) {
  const input = host.querySelector<HTMLInputElement>('input[aria-label="' + label + '"]')!
  await act(async () => {
    input.focus()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => {
    if (enter) input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    else input.blur()
  })
}

test('Enter 提交新日期，标题显示实际返回区间，刷新沿用已查条件，不清空新草稿', async () => {
  await render()
  await changeDate('开始日期', '', true)
  await settle()
  expect(api.overview).toHaveBeenCalledTimes(2)
  expect(api.overview.mock.lastCall![0].startDate).toBe('')
  expect(host.textContent).toContain('收支区间 2025-11-01 至 2026-04-01')
  expect(host.textContent).not.toContain('不限')
  await changeDate('开始日期', '2024-12-01')
  await act(async () => button('立即刷新').click())
  await settle()
  expect(api.overview).toHaveBeenCalledTimes(3)
  expect(api.overview.mock.lastCall![0].startDate).toBe('')
  expect(host.querySelector<HTMLInputElement>('input[aria-label="开始日期"]')?.value).toBe('2024-12-01')
  expect(api.aging).toHaveBeenCalledTimes(2)
})

test('有负余额时只展示带符号的明细，纯正余额可显示占比，零余额有明确空态', async () => {
  await render()
  expect(host.textContent).toContain('¥-10.00')
  expect(host.querySelector('[data-chart]')).toBeNull()
  expect(host.textContent).toContain('负余额')
  api.overview.mockResolvedValueOnce({ ...response, summary: { ...response.summary, totalBalance: 110 },
    accounts: [response.accounts[0], { ...response.accounts[1], balance: 10 }] })
  await act(async () => button('立即刷新').click())
  await settle()
  await vi.waitFor(() => expect(host.querySelector('[data-chart]')).not.toBeNull())
  api.overview.mockResolvedValueOnce({ ...response, summary: { ...response.summary, totalBalance: 0 },
    accounts: response.accounts.map(a => ({ ...a, balance: 0 })) })
  await act(async () => button('立即刷新').click())
  await settle()
  await vi.waitFor(() => expect(host.textContent).toContain('账户余额均为零'))
  expect(host.querySelector('[data-chart]')).toBeNull()
})

test('无账款权限不拉取账龄或刷新其缓存，重新激活仅刷新可见内容', async () => {
  api.canRead = false
  await render()
  await act(async () => button('立即刷新').click())
  await settle()
  expect(api.overview).toHaveBeenCalledTimes(2)
  await render(false)
  await act(async () => { document.dispatchEvent(new Event('visibilitychange', { bubbles: true })) })
  expect(api.overview).toHaveBeenCalledTimes(2)
  await render()
  expect(api.overview).toHaveBeenCalledTimes(3)
  expect(api.aging).not.toHaveBeenCalled()
  expect(host.textContent).not.toContain('导出账龄')
})
