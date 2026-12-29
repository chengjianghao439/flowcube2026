// @vitest-environment jsdom
import { act, createElement } from 'react'
import { webcrypto } from 'node:crypto'
import { stubFinanceStorage } from '@/test/financeStorage'
import { fireEvent } from '@testing-library/dom'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import InvoiceTrackingPage from './InvoiceTrackingPage'
import {
  getOrderInvoiceTrackingApi, setOrderInvoiceExemptApi,
  getInvoicesApi, createInvoiceApi, changeInvoiceStatusApi, deleteInvoiceApi, updateInvoiceApi,
} from '@/api/accounting'
import { PERMISSIONS } from '@/lib/permission-codes'
import { getOperationRequestStatusApi } from '@/api/operation-requests'
import { useAuthStore } from '@/store/authStore'
import { useCompanyStore } from '@/store/companyStore'
import type { Invoice } from '@/types/accounting'

vi.mock('@/api/accounting', () => ({
  getOrderInvoiceTrackingApi: vi.fn(),
  setOrderInvoiceExemptApi: vi.fn(),
  getInvoicesApi: vi.fn(),
  createInvoiceApi: vi.fn(),
  updateInvoiceApi: vi.fn(),
  changeInvoiceStatusApi: vi.fn(),
  deleteInvoiceApi: vi.fn(),
}))
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }))
vi.mock('@/api/operation-requests', () => ({ getOperationRequestStatusApi: vi.fn() }))

let host: HTMLDivElement, root: Root, client: QueryClient
const user = { id: 55, username: 'fixture', realName: '合成', roleId: 9, roleName: '销售', permissions: [PERMISSIONS.INVOICE_MANAGE, PERMISSIONS.INVOICE_VIEW] }

beforeEach(() => {
  localStorage.clear()
  vi.mocked(getOperationRequestStatusApi).mockReset()
  vi.stubGlobal('crypto', webcrypto)
  stubFinanceStorage()
  useAuthStore.setState({ user })
  vi.mocked(updateInvoiceApi).mockReset().mockResolvedValue(undefined)
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  vi.mocked(getOrderInvoiceTrackingApi).mockReset().mockResolvedValue({
    direction: 'sale',
    invoiceAccounts: [{ id: 1, code: 'ACC001', name: '工商银行基本户', type: 1, accountNo: '62220001' }],
    summary: { targetTotal: 600, invoicedTotal: 0, remainingTotal: 600, unbilledCount: 1, partialCount: 0, billedCount: 0, exemptCount: 0, totalCount: 1 },
    list: [{
      orderId: 101, orderNo: 'SO20261206001', direction: 'sale', sourceType: 'sale_order',
      partyId: 11, partyName: '华东贸易有限公司', warehouseId: 1, warehouseName: '主仓',
      orderDate: '2026-12-06', lastPayDate: '2026-12-06',
      orderTotal: 1000, paidTotal: 1000, designatedPaid: 600, accountNames: '工商银行基本户',
      targetAmount: 600, invoicedAmount: 0, remainingAmount: 600,
      invoiceCount: 0, invoiceNos: [], invoiceStatus: 'unbilled', invoiceExempt: false,
      taxIncluded: true, taxRate: 0.13,
    }],
    pagination: { page: 1, pageSize: 50, total: 1 },
  })
  vi.mocked(getInvoicesApi).mockReset().mockResolvedValue({ list: [], pagination: { page: 1, pageSize: 50, total: 0 } })
  vi.mocked(createInvoiceApi).mockReset().mockResolvedValue({ id: 99 })
  vi.mocked(setOrderInvoiceExemptApi).mockReset().mockResolvedValue({ direction: 'sale', orderId: 101, invoiceExempt: true })
  vi.mocked(changeInvoiceStatusApi).mockReset().mockResolvedValue({ status: 2 })
  vi.mocked(deleteInvoiceApi).mockReset().mockResolvedValue(undefined)
})

afterEach(() => {
  act(() => root.unmount())
  localStorage.clear()
  useAuthStore.setState({ user: null })
  vi.unstubAllGlobals()
  client.clear()
  host.remove()
})

it('展示走指定开票账户的订单并支持免填发票号一键轻量登记开票', async () => {
  await act(async () => {
    root.render(createElement(MemoryRouter, null, createElement(QueryClientProvider, { client }, createElement(InvoiceTrackingPage))))
  })
  await vi.waitFor(() => expect(host.textContent).toContain('SO20261206001'))
  expect(host.textContent).toContain('工商银行基本户')
  expect(host.textContent).toContain('600.00')
  expect(host.textContent).not.toContain('认证')

  const regBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === '登记开票')
  expect(regBtn).toBeTruthy()
  await act(async () => regBtn!.click())

  const confirmBtn = await vi.waitFor(() => {
    const btn = [...document.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === '确认登记')
    expect(btn).toBeTruthy()
    return btn!
  })
  await act(async () => confirmBtn.click())

  await vi.waitFor(() => expect(createInvoiceApi).toHaveBeenCalledTimes(1))
  const payload = vi.mocked(createInvoiceApi).mock.calls[0][0]
  expect(payload.invoiceType).toBe(2)
  expect(payload.invoiceNo).toBeNull()
  expect(payload.sourceType).toBe('sale_order')
  expect(payload.sourceId).toBe(101)
  expect(payload.amountWithTax).toBe(600)
  expect(vi.mocked(createInvoiceApi).mock.calls[0][1]).toBeTruthy()
})

const fixture = (taxRate: number, taxAmount: number) => ({
  id: 41, invoiceType: 2, invoiceNo: 'SYN-41', status: 1, revision: 7, partyName: '合成客户',
  amountNoTax: Math.round((113 - taxAmount) * 100) / 100, taxRate, taxAmount, amountWithTax: 113,
  invoiceDate: '2026-01-31T16:00:00.000Z', remark: '', sourceNo: null,
} as Invoice)
async function click(label: string) {
  const button = await vi.waitFor(() => {
    const b = [...document.querySelectorAll<HTMLButtonElement>('button')].find(el => el.textContent?.trim() === label)
    expect(b).toBeTruthy()
    return b!
  })
  await act(async () => button.click())
}
async function editInvoice(taxRate: number, taxAmount: number) {
  const invoice = fixture(taxRate, taxAmount)
  vi.mocked(getInvoicesApi).mockResolvedValue({ list: [invoice], pagination: { total: 1, page: 1, pageSize: 50 } })
  await act(async () => root.render(<MemoryRouter><QueryClientProvider client={client}><InvoiceTrackingPage /></QueryClientProvider></MemoryRouter>))
  await click('发票记录')
  await click('编辑')
  const input = document.querySelector<HTMLInputElement>('input[id$="-remark"]')!
  await act(async () => { fireEvent.change(input, { target: { value: '仅改备注' } }) })
  return invoice
}

it.each([[.13, 12.99], [.10, 10.27], [.015, 1.67]])('仅改备注不重算原税率 %s 和税额 %s', async (rate, tax) => {
  const invoice = await editInvoice(rate, tax)
  await click('保存')
  await vi.waitFor(() => expect(updateInvoiceApi).toHaveBeenCalledOnce())
  const fields = vi.mocked(updateInvoiceApi).mock.calls[0][1]
  expect(fields).toMatchObject({ remark: '仅改备注', revision: 7, invoiceDate: '2026-02-01' })
  expect({ ...invoice, ...fields }).toMatchObject({
    amountNoTax: invoice.amountNoTax, amountWithTax: 113, taxRate: rate, taxAmount: tax,
  })
})

it('明确修改价税合计时使用原有税率重新拆分', async () => {
  await editInvoice(.10, 10.27)
  const input = document.querySelector<HTMLInputElement>('input[id$="-amt"]')!
  await act(async () => { fireEvent.change(input, { target: { value: '220' } }) })
  await click('保存')
  await vi.waitFor(() => expect(updateInvoiceApi).toHaveBeenCalledOnce())
  expect(vi.mocked(updateInvoiceApi).mock.calls[0][1]).toMatchObject({ amountNoTax: 200, taxRate: .1, taxAmount: 20, amountWithTax: 220 })
})

it.each(['撤销管理权', '切换账套'])('%s 后关闭已打开的发票草稿', async reason => {
  const id = useCompanyStore.getState().companyId
  try {
    await editInvoice(.13, 13)
    expect(document.querySelector('input[id$="-remark"]')).not.toBeNull()
    await act(async () => {
      if (reason === '切换账套') useCompanyStore.getState().setCompany(id + 1)
      else useAuthStore.setState({ user: { ...user, permissions: [PERMISSIONS.INVOICE_VIEW] } })
    })
    expect(document.querySelector('input[id$="-remark"]')).toBeNull()
    expect(updateInvoiceApi).not.toHaveBeenCalled()
  } finally {
    await act(async () => useCompanyStore.getState().setCompany(id))
  }
})

async function uncertainRegistration() {
  vi.mocked(createInvoiceApi).mockRejectedValueOnce(new Error('离线'))
  await act(async () => root.render(<MemoryRouter><QueryClientProvider client={client}><InvoiceTrackingPage /></QueryClientProvider></MemoryRouter>))
  await click('登记开票')
  await click('确认登记')
  await vi.waitFor(() => expect(document.body.textContent).toContain('查询上次结果'))
}

it('失联保留原登记内容，关窗后独立核实回执，查询成功不重发', async () => {
  await uncertainRegistration()
  expect(document.querySelector<HTMLInputElement>('input[id$="-amt"]')?.value).toBe('600')
  await click('取消')
  const result = { status: 'success' as const, data: { id: 99 }, message: '', resourceId: 99, resourceType: 'fin_invoice', invoiceRequestVersion: 1 }
  vi.mocked(getOperationRequestStatusApi).mockResolvedValueOnce(result)
  await click('查询上次结果')
  await vi.waitFor(() => expect(document.body.textContent).not.toContain('查询上次结果'))
  expect(getOperationRequestStatusApi).toHaveBeenCalledWith(vi.mocked(createInvoiceApi).mock.calls[0][1], 'invoice.create', expect.objectContaining({ automaticReplay: false }))
  expect(createInvoiceApi).toHaveBeenCalledOnce()
})

it('其他窗口已处理原登记时，本窗口不再提供未刷新草稿的再次提交入口', async () => {
  await uncertainRegistration()
  const key = Object.keys(localStorage).find(k => k.startsWith('flowcube-invoice-v1:'))!
  const oldValue = localStorage.getItem(key)
  await act(async () => {
    localStorage.removeItem(key)
    window.dispatchEvent(new StorageEvent('storage', { key, oldValue, newValue: null }))
  })
  expect(document.body.textContent).not.toContain('确认登记')
  expect(document.querySelector<HTMLInputElement>('input[id$="-amt"]')).toBeNull()
  expect(createInvoiceApi).toHaveBeenCalledOnce()
})

it('撤销查看权限后移除发票查询、原销售订单和弹窗内容', async () => {
  await uncertainRegistration()
  await act(async () => useAuthStore.setState({ user: { ...user, permissions: [PERMISSIONS.INVOICE_MANAGE] } }))
  expect(document.body.textContent).not.toContain('SO20261206001')
  expect(document.body.textContent).not.toContain('查询上次结果')
  expect(document.querySelector<HTMLInputElement>('input[id$="-amt"]')).toBeNull()
  expect(getOperationRequestStatusApi).not.toHaveBeenCalled()
})

it('撤回查看权后重新授权，五分钟缓存期内也要重新读取，加载中不显示旧编号', async () => {
  client.setDefaultOptions({ queries: { retry: false, staleTime: 300000 } })
  await act(async () => root.render(<MemoryRouter><QueryClientProvider client={client}><InvoiceTrackingPage /></QueryClientProvider></MemoryRouter>))
  await vi.waitFor(() => expect(host.textContent).toContain('SO20261206001'))
  await act(async () => useAuthStore.setState({ user: { ...user, permissions: [] } }))
  expect(host.textContent).not.toContain('SO20261206001')
  vi.mocked(getOrderInvoiceTrackingApi).mockRejectedValueOnce(new Error('模拟离线'))
  await act(async () => useAuthStore.setState({ user }))
  await vi.waitFor(() => expect(getOrderInvoiceTrackingApi).toHaveBeenCalledTimes(2))
  expect(host.textContent).not.toContain('SO20261206001')
})

it('明确清空已有备注后不会被旧服务的空值回退恢复，税额和修订号继续沿用', async () => {
  const invoice = { ...fixture(.10, 10.27), remark: '原备注' }
  vi.mocked(getInvoicesApi).mockResolvedValue({ list: [invoice], pagination: { total: 1, page: 1, pageSize: 50 } })
  await act(async () => root.render(<MemoryRouter><QueryClientProvider client={client}><InvoiceTrackingPage /></QueryClientProvider></MemoryRouter>))
  await click('发票记录')
  await click('编辑')
  const input = document.querySelector<HTMLInputElement>('input[id$="-remark"]')!
  await act(async () => { fireEvent.change(input, { target: { value: '' } }) })
  await click('保存')
  await vi.waitFor(() => expect(updateInvoiceApi).toHaveBeenCalledOnce())
  const changes = vi.mocked(updateInvoiceApi).mock.calls[0][1]
  expect(changes.remark ?? invoice.remark).toBe('')
  expect(changes).toMatchObject({ revision: 7, taxRate: .10, taxAmount: 10.27 })
})

it('输入、清空或切换发票视图后，检索框持续关联当前范围和可检索字段', async () => {
  await act(async () => root.render(<MemoryRouter><QueryClientProvider client={client}><InvoiceTrackingPage /></QueryClientProvider></MemoryRouter>))
  for (const [tab, label, field] of [
    ['销售开票', '搜索销售发票', '客户'],
    ['采购收票', '搜索采购发票', '供应商'],
    ['发票记录', '搜索发票记录', '关联单号'],
  ]) {
    await click(tab)
    const input = host.querySelector<HTMLInputElement>('input[type="search"]')!
    for (const value of ['261229', '']) {
      await act(async () => { fireEvent.change(input, { target: { value } }) })
      expect(input.value).toBe(value)
      expect(input.labels?.[0].textContent).toBe(label)
      expect(document.getElementById(input.getAttribute('aria-describedby')!)?.textContent).toContain(field)
    }
  }
})
