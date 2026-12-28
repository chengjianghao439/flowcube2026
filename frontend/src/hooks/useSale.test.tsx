// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClientProvider } from '@tanstack/react-query'
import { expect, test, vi } from 'vitest'
import { queryClient } from '@/lib/queryClient'
import { useCompanyStore } from '@/store/companyStore'
import { useAuthStore } from '@/store/authStore'
import { PERMISSIONS } from '@/lib/permission-codes'
import { getSaleDetailApi } from '@/api/sale'
import { ApiClientError } from '@/api/client'
import { apiClient } from '@/api/clientBase'
import { useSaleDetail } from './useSale'
import type { SaleOrder } from '@/types/sale'

vi.mock('@/api/sale', async original => ({ ...await original<object>(), getSaleDetailApi: vi.fn() }))

function Detail({ active }: { active: boolean }) {
  const q = useSaleDetail(501, active)
  return <span>{q.data?.invoices?.[0]?.invoiceNo ?? '无发票'} / {q.data?.orderNo}</span>
}

test('同一销售单切换账套，刷新失败也不沿用旧票；撤回查看权后保留销售详情', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const previous = useAuthStore.getState().user
  const originalId = useCompanyStore.getState().companyId
  const user = { id: 55, username: 'fixture', realName: '合成', roleId: 9, roleName: '销售', permissions: [PERMISSIONS.SALE_ORDER_VIEW, PERMISSIONS.INVOICE_VIEW] }
  useAuthStore.setState({ user })
  const api = vi.mocked(getSaleDetailApi)
  const order = { id: 501, orderNo: 'SYN-501', invoices: [{ invoiceNo: 'SYN-INV-1' }] } as SaleOrder
  api.mockResolvedValue(order)
  const host = document.createElement('div')
  const root = createRoot(host)
  const render = async (active: boolean) => {
    await act(async () => root.render(<QueryClientProvider client={queryClient}><Detail active={active} /></QueryClientProvider>))
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
  }
  try {
    await render(true)
    expect(host.textContent).toContain('SYN-INV-1')
    await render(false)
    api.mockRejectedValue(new Error('模拟离线'))
    await act(async () => useCompanyStore.getState().setCompany(originalId + 1))
    await render(true)
    expect(host.textContent).not.toContain('SYN-INV-1')
    expect(api.mock.calls.at(-1)?.[1]).toMatchObject({ _companyScopeId: originalId + 1 })
    api.mockResolvedValue({ ...order, invoices: [{ ...order.invoices![0], invoiceNo: 'SYN-INV-2' }] })
    await act(async () => useAuthStore.setState({ user: { ...user, permissions: [PERMISSIONS.SALE_ORDER_VIEW] } }))
    await render(true)
    expect(host.textContent).toContain('SYN-501')
    expect(host.textContent).toContain('无发票')
    const denied = new ApiClientError({ status: 403, message: '仓库范围已收窄' })
    api.mockRejectedValue(denied)
    await act(async () => { await queryClient.refetchQueries({ queryKey: ['sale', 501] }) })
    await render(true)
    expect(host.textContent).not.toContain('SYN-501')
  } finally {
    await act(async () => root.unmount())
    queryClient.clear()
    useCompanyStore.getState().setCompany(originalId)
    useAuthStore.setState({ user: previous })
  }
})

test('真实销售详情和打印共用的接口附请求时账套，切换后丢弃迟到响应', async () => {
  const { getSaleDetailApi: detail } = await vi.importActual<typeof import('@/api/sale')>('@/api/sale')
  const id = useCompanyStore.getState().companyId
  const original = apiClient.defaults.adapter
  const calls: unknown[] = []
  try {
    apiClient.defaults.adapter = async config => {
      calls.push([config.url, config.headers.get('X-Company-Id'), config._companyScopeId])
      if (calls.length === 1) useCompanyStore.getState().setCompany(id + 1)
      return { config, status: 200, statusText: 'OK', headers: {}, data: { id: 501 } }
    }
    await expect(detail(501)).rejects.toThrow('账套已切换')
    await expect(detail(501, { _companyScopeId: id + 1 })).resolves.toEqual({ id: 501 })
    expect(calls).toEqual([['/sale/501', String(id), id], ['/sale/501', String(id + 1), id + 1]])
  } finally {
    apiClient.defaults.adapter = original
    useCompanyStore.getState().setCompany(id)
  }
})

test('普通销售主键换账套、换账号或重新获得发票权后，离线不能回显旧范围的记录', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const auth = useAuthStore.getState()
  const original = useCompanyStore.getState().companyId
  const user = { id: 71, username: 'fixture', realName: '合成', roleId: 9, roleName: '销售', permissions: [PERMISSIONS.SALE_ORDER_VIEW] }
  const both = { ...user, permissions: [...user.permissions, PERMISSIONS.INVOICE_VIEW] }
  const host = document.createElement('div')
  const root = createRoot(host)
  const render = async (active = true) => {
    await act(async () => root.render(<QueryClientProvider client={queryClient}><Detail active={active} /></QueryClientProvider>))
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
  }
  const api = vi.mocked(getSaleDetailApi)
  const order = { id: 501, orderNo: 'SYN-A', invoices: [{ invoiceNo: 'SYN-INV-A' }] } as SaleOrder
  try {
    useAuthStore.getState().login('', null, user)
    api.mockResolvedValue(order)
    await render()
    expect(host.textContent).toContain('SYN-A')
    expect(host.textContent).not.toContain('SYN-INV-A')
    await render(false)
    api.mockRejectedValue(new Error('模拟离线'))
    await act(async () => useCompanyStore.getState().setCompany(2))
    await render()
    expect(host.textContent).not.toContain('SYN-A')

    api.mockResolvedValue(order)
    await act(async () => useCompanyStore.getState().setCompany(1))
    await render()
    expect(host.textContent).toContain('SYN-A')
    await render(false)
    api.mockRejectedValue(new Error('模拟离线'))
    await act(async () => useAuthStore.getState().login('', null, { ...user, id: 72 }))
    await render()
    expect(host.textContent).not.toContain('SYN-A')

    api.mockResolvedValue(order)
    await act(async () => useAuthStore.getState().login('', null, both))
    await render()
    expect(host.textContent).toContain('SYN-INV-A')
    await act(async () => useAuthStore.getState().updateUser({ permissions: user.permissions }))
    await render()
    expect(host.textContent).not.toContain('SYN-INV-A')
    api.mockRejectedValue(new Error('模拟离线'))
    await act(async () => useAuthStore.getState().updateUser({ permissions: both.permissions }))
    await render()
    expect(host.textContent).not.toContain('SYN-INV-A')
  } finally {
    await act(async () => root.unmount())
    queryClient.clear()
    useAuthStore.setState(auth)
    useCompanyStore.getState().setCompany(original)
  }
})
