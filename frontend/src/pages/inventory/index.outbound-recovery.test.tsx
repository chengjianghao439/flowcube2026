// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { beforeEach, afterEach, expect, test, vi } from 'vitest'
import { webcrypto } from 'node:crypto'
import InventoryPage from './index'
import { useAuthStore } from '@/store/authStore'
import { setApiClientBaseURL } from '@/api/client'
import type { User } from '@/types'

const api = vi.hoisted(() => ({ createOrder: vi.fn(), legacyOutbound: vi.fn() }))
vi.mock('@/api/stock-outbound', async original => ({
  ...await original<typeof import('@/api/stock-outbound')>(),
  createStockOutboundOrderApi: api.createOrder,
}))
vi.mock('@/api/inventory', async original => ({
  ...await original<typeof import('@/api/inventory')>(),
  outboundApi: api.legacyOutbound,
}))
vi.mock('@/hooks/useInventory', async original => ({
  ...await original<typeof import('@/hooks/useInventory')>(),
  useInventoryOverview: () => ({ data: { list: [], pagination: { total: 0 } } }),
  useLogs: () => ({ data: { list: [], pagination: { total: 0 } } }),
}))
vi.mock('@/hooks/useWarehouses', () => ({ useWarehousesActive: () => ({ data: [{ id: 7, name: '合成原仓' }] }) }))
vi.mock('@/hooks/useCategories', () => ({ useCategoryTree: () => ({ data: [] }) }))
vi.mock('@/hooks/useActiveWorkspaceTab', () => ({ useActiveWorkspaceTab: () => true }))
vi.mock('@/hooks/useProductQtyPolicies', () => ({ useProductQtyPolicies: () => () => false }))
vi.mock('@/hooks/useInvalidate', () => ({ useInvalidate: () => vi.fn() }))
vi.mock('@/components/finder', () => ({
  ProductFinder: ({ open, onConfirm }: { open: boolean; onConfirm: (p: unknown) => void }) =>
    open ? <button onClick={() => onConfirm({ id: 3, name: '合成原商品' })}>选中合成商品</button> : null,
  CategoryFinder: () => null,
}))
vi.mock('@/components/shared/WarehouseSelect', () => ({
  WarehouseSelect: ({ onChange, disabled }: { onChange: (id: number, name: string) => void; disabled: boolean }) =>
    <button type="button" disabled={disabled} onClick={() => onChange(7, '合成原仓')}>选中合成仓库</button>,
}))
vi.mock('@/components/shared/ContainerDrawer', () => ({ default: () => null }))
vi.mock('./ReservationDetailsDialog', () => ({ default: () => null }))

let root: Root, host: HTMLDivElement, query: QueryClient
const button = (text: string) => [...document.body.querySelectorAll('button')].find(b => b.textContent === text)!

async function mount() {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  query = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  await act(async () => root.render(
    <QueryClientProvider client={query}>
      <MemoryRouter><InventoryPage /></MemoryRouter>
    </QueryClientProvider>,
  ))
}
async function unmount() {
  await act(async () => root.unmount())
  host.remove()
  query.clear()
}

beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: webcrypto })
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: { request: async (_name: string, options: unknown, fn?: (lock: object) => unknown) => (typeof options === 'function' ? options : fn!)({}) },
  })
  localStorage.clear()
  setApiClientBaseURL('/api')
  useAuthStore.getState().login('synthetic', null, { id: 1, roleId: 1, permissions: ['inventory.adjust'] } as User)
  api.createOrder.mockReset()
  api.legacyOutbound.mockReset()
  await mount()
})
afterEach(async () => { await unmount(); vi.restoreAllMocks(); useAuthStore.getState().logout() })

test('整数商品的无效出库数量保留在字段内，且修正前不会提交', async () => {
  await act(async () => button('其他出库申请').click())
  const dialog = document.querySelector('[role="dialog"]')!
  const picker = [...dialog.querySelectorAll('button')].find(b => b.textContent?.includes('点击选择商品'))!
  await act(async () => picker.click())
  await act(async () => button('选中合成商品').click())
  await act(async () => button('选中合成仓库').click())
  const quantity = dialog.querySelector<HTMLInputElement>('input[type="number"]')!
  const submit = dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!
  const setQuantity = (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(quantity, value)
    quantity.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const describedText = () => quantity.getAttribute('aria-describedby')?.split(' ').map(id => document.getElementById(id)?.textContent).join(' ')
  await setQuantity('0.5')
  expect(quantity.value).toBe('0.5')
  expect(quantity.getAttribute('aria-invalid')).toBe('true')
  expect(describedText()).toContain('该商品数量只能是整数')
  expect(submit.disabled).toBe(true)
  await act(async () => dialog.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
  expect(api.createOrder).not.toHaveBeenCalled()
  expect(api.legacyOutbound).not.toHaveBeenCalled()

  await setQuantity('0')
  expect(describedText()).toContain('数量必须大于 0')
  expect(submit.disabled).toBe(true)
  await setQuantity('2')
  expect(quantity.value).toBe('2')
  expect(describedText()).toContain('请输入大于 0 的整数')
  expect(quantity.getAttribute('aria-invalid')).toBe('false')
  expect(submit.disabled).toBe(false)
})

test('库存页仅提交其他出库申请单给 PDA 执行，不再调用废弃的直扣接口', async () => {
  api.createOrder.mockResolvedValue({ id: 91, orderNo: 'SOO20261209001' })
  await act(async () => button('其他出库申请').click())
  const dialog = document.querySelector('[role="dialog"]')!
  const picker = [...dialog.querySelectorAll('button')].find(b => b.textContent?.includes('点击选择商品'))!
  await act(async () => picker.click())
  await act(async () => button('选中合成商品').click())
  await act(async () => button('选中合成仓库').click())
  const quantity = dialog.querySelector<HTMLInputElement>('input[type="number"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(quantity, '3')
    quantity.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => {
    dialog.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await new Promise(r => setTimeout(r, 20))
  })
  expect(api.createOrder).toHaveBeenCalledOnce()
  expect(api.legacyOutbound).not.toHaveBeenCalled()
  expect(document.body.querySelector('[role="dialog"]')).toBeNull()
})
