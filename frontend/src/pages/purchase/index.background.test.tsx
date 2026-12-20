// @vitest-environment jsdom
// Keep the mounted page, table, routing, visibility and React Query. All rows are synthetic.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation, useNavigate, type NavigateFunction } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import KeepAliveSection from '@/components/shared/KeepAliveSection'
import { TabPathContext } from '@/components/layout/TabPathContext'
import { HOME_TAB, useWorkspaceStore } from '@/store/workspaceStore'
import PurchasePage from './index'

const io = vi.hoisted(() => ({ money: vi.fn(), list: vi.fn() }))
vi.mock('@/api/purchase', async original => ({ ...await original<typeof import('@/api/purchase')>(), getPurchaseListApi: io.list }))
vi.mock('@/lib/format', async original => {
  const fmt = await original<typeof import('@/lib/format')>()
  return { ...fmt, money: (n: number) => { io.money(n); return fmt.money(n) } }
})
vi.mock('@/hooks/usePermission', () => ({ usePermission: () => ({ can: () => true }) }))
vi.mock('@/hooks/useWarehouses', () => ({ useWarehousesActive: () => ({ data: [] }) }))
vi.mock('@/hooks/useUserOptions', () => ({ useUserOptions: () => ({ options: [] }), userOptionLabel: () => '' }))
vi.mock('@/components/finder', () => ({ SupplierFinder: () => null, ProductFinder: () => null }))
vi.mock('@/components/shared/DatePicker', () => ({ DatePicker: () => null }))
vi.mock('@/components/print/OrderPrintOverlay', () => ({ default: () => null }))

const own = '/purchase?range=all&keyword=PO'
let host: HTMLDivElement, root: Root, client: QueryClient, navigate: NavigateFunction
function Shell() {
  const location = useLocation()
  navigate = useNavigate()
  const active = location.pathname === '/purchase'
  return <>
    <output>{location.pathname + location.search}</output>
    <TabPathContext.Provider value={active ? location.pathname + location.search : own}>
      <KeepAliveSection active={active}><PurchasePage /></KeepAliveSection>
    </TabPathContext.Provider>
  </>
}
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
const show = async (url: string) => {
  await act(async () => { navigate(url); useWorkspaceStore.setState({ activeKey: url.split('?')[0] }) })
}
const row = (name: string) => [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === name)
function orders(id: number) {
  const list = Array.from({ length: 10 }, (_, i) => ({ id: id + i, orderNo: 'PO-' + (id + i), status: 1, statusName: '草稿', totalAmount: 10 + i }))
  return { list, pagination: { page: 1, pageSize: 200, total: list.length } }
}
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('离线用例禁止联网'))))
  io.list.mockReset().mockResolvedValue(orders(1))
  io.money.mockClear()
  useWorkspaceStore.setState({ tabs: [HOME_TAB], activeKey: '/purchase' })
  host = document.createElement('div')
  document.body.append(host)
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 300_000 } } })
  root = createRoot(host)
  await act(async () => root.render(<QueryClientProvider client={client}>
    <MemoryRouter initialEntries={[own]}><Shell /></MemoryRouter>
  </QueryClientProvider>))
  await settle()
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  client.clear()
  useWorkspaceStore.setState({ tabs: [HOME_TAB], activeKey: HOME_TAB.key })
  vi.unstubAllGlobals()
})

test('采购单列表后台保留原行，其他页签之间跳转不重复格式化，恢复后详情可用', async () => {
  const first = row('PO-1')
  expect(first).toBeDefined()
  expect(io.money).toHaveBeenCalledWith(10)
  await show('/products'); await settle()
  expect(first?.closest('[hidden]')).toBeTruthy()
  io.money.mockClear()
  for (const url of ['/dashboard', '/products?keyword=other', '/dashboard', '/products']) await show(url)
  await settle()
  expect(row('PO-1')).toBe(first)
  expect(io.money).not.toHaveBeenCalled()
  await show(own); await settle()
  expect(row('PO-1')?.closest('[hidden]')).toBeNull()
  expect(io.list).toHaveBeenCalledTimes(1)
  await act(async () => row('PO-1')!.click())
  expect(host.querySelector('output')?.textContent).toBe('/purchase/1')
})

test('后台失效保留原筛选，回来重读一次，切换自身条件后按新行打开详情', async () => {
  await show('/products?keyword=other'); await settle()
  io.list.mockResolvedValue(orders(21))
  await act(async () => { await client.invalidateQueries({ queryKey: ['purchase'] }) })
  expect(io.list).toHaveBeenCalledTimes(1)
  await show(own); await settle()
  expect(io.list).toHaveBeenCalledTimes(2)
  expect(io.list.mock.calls.at(-1)?.[0]).toMatchObject({ keyword: 'PO' })
  expect(row('PO-21')).toBeDefined()
  io.list.mockResolvedValue(orders(41))
  await show('/purchase?range=all&keyword=NEW'); await settle()
  expect(io.list.mock.calls.at(-1)?.[0]).toMatchObject({ keyword: 'NEW' })
  expect(row('PO-41')).toBeDefined()
  await act(async () => row('PO-41')!.click())
  expect(host.querySelector('output')?.textContent).toBe('/purchase/41')
})
