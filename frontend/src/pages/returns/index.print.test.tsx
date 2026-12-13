// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { expect, test, vi } from 'vitest'
import ReturnsPage from './index'

const api = vi.hoisted(() => ({ list: vi.fn(), purchase: vi.fn(), sale: vi.fn(), error: vi.fn() }))
vi.mock('@/hooks/usePermission', () => ({ usePermission: () => ({ can: (p: string) => ['return.order.view', 'print.template.view'].includes(p) }) }))
vi.mock('@/api/returns', () => ({
  getPurchaseReturnsApi: api.list, getSaleReturnsApi: api.list,
  getPurchaseReturnDetailApi: api.purchase, getSaleReturnDetailApi: api.sale,
  confirmSaleReturnApi: vi.fn(), cancelSaleReturnApi: vi.fn(), confirmPurchaseReturnApi: vi.fn(), cancelPurchaseReturnApi: vi.fn(),
}))
vi.mock('@/lib/toast', () => ({ toast: { error: api.error } }))
vi.mock('@/hooks/useKits', () => ({ captureKitReadOwner: () => ({ userId: 4, sessionGeneration: 3, baseURL: '/api' }), assertKitReadOwner: () => {} }))
vi.mock('./ReturnQueryDialog', () => ({ default: () => null }))
vi.mock('@/components/shared/TableActionsMenu', () => ({
  default: ({ items }: { items: { label: string; onClick: () => void }[] }) => (
    <button data-action-print onClick={items.find(i => i.label === '打印')?.onClick}>打印</button>
  ),
}))
vi.mock('@/components/print/OrderPrintOverlay', () => ({ OrderPrintOverlay: (props: object) => <output>{JSON.stringify(props)}</output> }))

async function print(type: 'purchase' | 'sale', detail: object | Error) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.clearAllMocks()
  api.list.mockResolvedValue({ list: [{ id: 41, returnNo: 'RT-41', status: 1 }], pagination: { total: 1 } })
  if (detail instanceof Error) api[type].mockRejectedValue(detail)
  else api[type].mockResolvedValue(detail)
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  try {
    await act(async () => root.render(<QueryClientProvider client={cache}><MemoryRouter initialEntries={[`/returns/${type}`]}><ReturnsPage /></MemoryRouter></QueryClientProvider>))
    await act(async () => { await new Promise(r => setTimeout(r, 25)) })
    await act(async () => host.querySelector<HTMLButtonElement>('[data-action-print]')!.click())
    await act(async () => { await new Promise(r => setTimeout(r, 25)) })
    return host.querySelector('output')?.textContent
  } finally {
    act(() => root.unmount())
    host.remove()
    cache.clear()
  }
}

const row = { id: 41, returnNo: 'RT-41', items: [{ productName: '阻尼器', quantity: 7, unitPrice: 3, amount: 21 }], supplierName: '甲供应商', customerName: '乙客户', totalAmount: 21 }

test.each(['purchase', 'sale'] as const)('%s 退货列表只提供摘要，打印时读取相应详情', async type => {
  const rendered = JSON.parse((await print(type, row))!)
  expect(api[type]).toHaveBeenCalledTimes(1)
  expect(api[type === 'sale' ? 'purchase' : 'sale']).not.toHaveBeenCalled()
  expect(rendered).toMatchObject({ templateType: 3, data: { orderNo: 'RT-41', returnParty: type === 'sale' ? '乙客户' : '甲供应商' }, items: [{ productName: '阻尼器', quantity: 7 }] })
})
test.each([new Error('网络不可用'), { ...row, items: [] }, { ...row, id: 42 }, { ...row, returnNo: 'RT-42' }])('退货明细读取失败、空单或串单时不打开打印', async detail => {
  expect(await print('sale', detail)).toBeUndefined()
  expect(api.error).toHaveBeenCalledOnce()
})
