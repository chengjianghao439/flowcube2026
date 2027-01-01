import { saleEditorTestPreview } from '../commercial/saleEditorTestFixture'
// @vitest-environment jsdom

import { act } from 'react'
import { webcrypto } from 'node:crypto'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { TabPathContext } from '@/components/layout/TabPathContext'
import { useDirtyGuardStore } from '@/store/dirtyGuardStore'
import { useAuthStore } from '@/store/authStore'
import { PERMISSIONS } from '@/lib/permission-codes'
import type { SaleOrder } from '@/types/sale'
import SaleFormPage from './index'

const mocks = vi.hoisted(() => ({
  adjustSaleApi: vi.fn(),
  updateSaleApi: vi.fn(),
  getCustomerPriceApi: vi.fn(),
  getCustomersApi: vi.fn(),
  getProductApi: vi.fn(),
  getSaleDetailApi: vi.fn(), getSaleReservePreviewApi: vi.fn(), reserveSaleApi: vi.fn(),
}))

vi.mock('@/api/sale', () => ({
  getSaleListApi: vi.fn(), getSaleDetailApi: mocks.getSaleDetailApi, getSaleReservePreviewApi: mocks.getSaleReservePreviewApi,
  createSaleApi: vi.fn(), updateSaleApi: mocks.updateSaleApi, adjustSaleApi: mocks.adjustSaleApi,
  reserveSaleApi: mocks.reserveSaleApi, releaseSaleApi: vi.fn(), shipSaleApi: vi.fn(), cancelSaleApi: vi.fn(), deleteSaleApi: vi.fn(),
}))
vi.mock('@/api/fulfillment', () => ({
  getFulfillment: async () => ({
    type: 'sale', id: 12, canManage: false, owners: [], detectedCount: 0, expectedDate: null, commitments: [], impacts: [], issues: [],
    delivery: {
      shipDate: null, commitments: [], firstDate: null, allDate: null,
      items: [{ id: 9, productId: 9, productCode: 'P-9', productName: '示例商品', unit: '个', warehouseId: 1, warehouseName: '示例仓库', orderedQty: 10, shippedQty: 4, reservedQty: 4, unreservedQty: 6, stockQty: 6, availableQty: 6, remaining: 6, physical: 6, boundQty: 0, shortage: 0, unknownQuantity: 0, promisedDate: null, processingDays: 1, firstDate: null, allDate: null, delayed: false, state: '现货可安排', sources: [] }],
    },
  }),
  runFulfillmentCommand: vi.fn(),
}))
vi.mock('@/api/sale-commercial', async importOriginal => {
  const actual = await importOriginal<typeof import('@/api/sale-commercial')>()
  return { ...actual, getCommercialSaleApi: async () => client.getQueryData(['sale',12]),
    previewCommercialSaleApi: async (body: Parameters<typeof saleEditorTestPreview>[0]) => saleEditorTestPreview(body),
    executeCommercialSaleApi: async (plan: Parameters<typeof actual.executeCommercialSaleApi>[0]) => {
      if (plan.operation.action === 'adjust') return mocks.adjustSaleApi({ ...plan.operation.body, id: plan.operation.id })
      return mocks.updateSaleApi({ ...plan.operation.body, id: plan.operation.id })
    }
  }
})
vi.mock('@/api/price-lists', () => ({ getCustomerPriceApi: mocks.getCustomerPriceApi, bindCustomerApi: vi.fn() }))
vi.mock('@/api/customers', () => ({
  getCustomersApi: mocks.getCustomersApi, createCustomerApi: vi.fn(), updateCustomerApi: vi.fn(), deleteCustomerApi: vi.fn(),
}))
vi.mock('@/api/products', () => ({
  getProductApi: mocks.getProductApi, getProductsForFinderApi: vi.fn(), getProductsApi: vi.fn(),
  getProductQtyPoliciesApi: vi.fn().mockResolvedValue([]), createProductApi: vi.fn(), updateProductApi: vi.fn(),
  deleteProductApi: vi.fn(), printProductLabelApi: vi.fn(),
}))
vi.mock('@/api/carriers', () => ({
  getCarriersActiveApi: vi.fn().mockResolvedValue([]), getCarriersApi: vi.fn(), createCarrierApi: vi.fn(),
  updateCarrierApi: vi.fn(), deleteCarrierApi: vi.fn(), getCarrierAccountBindingApi: vi.fn(),
  saveCarrierAccountBindingApi: vi.fn(), createCarrierAccountApi: vi.fn(),
}))
vi.mock('@/api/warehouses', () => ({
  getWarehousesActiveApi: vi.fn().mockResolvedValue([{ id: 1, name: '示例仓库' }]),
  getWarehousesApi: vi.fn(), createWarehouseApi: vi.fn(), updateWarehouseApi: vi.fn(), deleteWarehouseApi: vi.fn(),
}))
// 不 mock「发货安排」等未访问 tab 的组件：默认 detailTab='info'，KeepAliveSection 未访问不挂载，
// 保持真实渲染面；只 mock 会发网络请求的 api 层。


let host: HTMLDivElement, root: Root, client: QueryClient
let previousAuth: ReturnType<typeof useAuthStore.getState>

function makeOrder(status: number): SaleOrder {
  return {
    id: 12, orderNo: 'XS-12', customerId: 1, customerName: '示例客户',
    warehouseId: 1, warehouseName: '示例仓库', status, statusName: status === 2 ? '已占库' : '草稿',
    totalAmount: 500, operatorId: 1, operatorName: '经办人', createdAt: '2026-09-28',
    isMultiWarehouse: false, shippedTotalQty: 0, remark: '原备注',
    items: [{
      id: 9, productId: 9, productCode: 'P-9', productName: '示例商品',
      unit: '个', entryUnit: '个', entryQty: 5, quantity: 5, unitPrice: 100, amount: 500,
      reservedQty: 5, dispatchedQty: 0, shippedQty: 0, warehouseId: 1, warehouseName: '示例仓库', remark: '',
    }],
  } as unknown as SaleOrder
}

beforeEach(() => {
  Object.defineProperty(globalThis,'crypto',{configurable:true,value:webcrypto})
  Object.defineProperty(navigator,'locks',{configurable:true,value:{request:async(_name:string,fn:()=>unknown)=>fn()}})
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.clearAllMocks()
  previousAuth = useAuthStore.getState()
  useAuthStore.setState({ token: 'fixture', user: { id: 5, roleId: 5, permissions: [PERMISSIONS.SALE_ORDER_VIEW, PERMISSIONS.SALE_ORDER_RESERVE, PERMISSIONS.SALE_ORDER_SHIP, PERMISSIONS.SALE_ORDER_UPDATE, PERMISSIONS.CUSTOMER_VIEW, PERMISSIONS.PRODUCT_VIEW] } as never })
  mocks.adjustSaleApi.mockResolvedValue({ adjustmentId: null, adjustmentNo: null, pending: false })
  mocks.updateSaleApi.mockResolvedValue(null)
  mocks.getCustomerPriceApi.mockResolvedValue({ salePrice: 10, priceLevel: 'A' })
  mocks.getCustomersApi.mockResolvedValue({ list: [], total: 0, page: 1, pageSize: 500 })
  mocks.getProductApi.mockResolvedValue({ units: [] })
  window.history.replaceState({}, '', '/#/sale/12')
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  client.setQueryData(['sale', 12], continuationOrder())
  mocks.getSaleDetailApi.mockResolvedValue(continuationOrder())
  mocks.getSaleReservePreviewApi.mockResolvedValue(preview)
  mocks.reserveSaleApi.mockResolvedValue(null)
})
afterEach(() => { act(() => root.unmount()); client.clear(); host.remove(); window.history.replaceState({}, '', '/'); useAuthStore.setState(previousAuth) })

function render() {
  act(() => root.render(
    <MemoryRouter initialEntries={["/sale/12"]}><QueryClientProvider client={client}>
      <TabPathContext.Provider value="/sale/12"><SaleFormPage /></TabPathContext.Provider>
    </QueryClientProvider></MemoryRouter>,
  ))
}
async function settleEditor() {
  for (let step=0;step<3;step++) await act(async () => { await new Promise(resolve => setTimeout(resolve,5)) })
}
function buttons() { return [...host.querySelectorAll<HTMLButtonElement>('button')] }
function button(label: string) { return buttons().find(b => b.textContent?.trim() === label)! }


function continuationOrder(patch: Partial<SaleOrder> = {}): SaleOrder {
  const base = makeOrder(3)
  return { ...base, totalAmount: 1000, shippedTotalQty: 4, orderedTotalQty: 10, hasUndispatchedItems: false, hasUnreservedItems: true,
    items: [{ ...base.items![0], quantity: 10, reservedQty: 4, dispatchedQty: 4, shippedQty: 4 }], ...patch }
}
const preview = { orderId: 12, warehouseId: 1, warehouseName: '示例仓库', items: [{ itemId: 9, productId: 9, productName: '示例商品', productCode: 'P-9', unit: '个', allowDecimalQty: false, quantity: 10, reservedQty: 4, remainToReserve: 6, currentWarehouseId: 1, currentWarehouseName: '示例仓库', warehouses: [{ warehouseId: 1, warehouseName: '示例仓库', available: 6, quantity: 6, expected: 0, reserved: 0, pickableQuantity: 6 }] }] }
const reservePanel = () => host.querySelector<HTMLElement>('[data-sale-reserve-panel]')
const panelButton = (label: string) => [...reservePanel()!.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === label)!

test('真实普通详情的部分实发4保留原需求10，补占走供需与交期编辑保存且只提交原单剩余6', async () => {
  render()
  expect(button('补占库存')).toBeUndefined()
  expect(button('继续发货')).toBeUndefined()
  await act(async () => button('供需与交期').click()); await settleEditor()
  expect(button('供需与交期').getAttribute('aria-pressed')).toBe('true')
  expect(document.querySelector('[role="dialog"][data-state="open"]')).toBeNull()
  expect(reservePanel()).not.toBeNull()
  expect(reservePanel()!.querySelector('input[type="number"]')).toBeNull()
  await act(async () => panelButton('编辑占库').click()); await settleEditor()
  const quantity = reservePanel()!.querySelector<HTMLInputElement>('input[aria-label="示例商品占用库存数量"]')!
  expect(quantity.value).toBe('4')
  expect(quantity.step).toBe('1')
  await act(async () => panelButton('一键全占').click()); await settleEditor()
  expect(quantity.value).toBe('10')
  await act(async () => panelButton('保存').click()); await settleEditor()
  expect(mocks.reserveSaleApi).toHaveBeenCalledOnce()
  expect(mocks.reserveSaleApi.mock.calls[0].slice(0, 2)).toEqual([12, [{ id: 9, warehouseId: 1, warehouseName: '示例仓库', qty: 6 }]])
  expect(mocks.reserveSaleApi.mock.calls[0][2]).toMatch(/^sale-reserve-/)
})

test('供需与交期编辑并取消保持未写事实，原需求不被打开或取消改写', async () => {
  render()
  await act(async () => button('供需与交期').click()); await settleEditor()
  for (let i = 0; i < 2; i++) {
    await act(async () => panelButton('编辑占库').click()); await settleEditor()
    expect(reservePanel()!.querySelector<HTMLInputElement>('input[aria-label="示例商品占用库存数量"]')!.value).toBe('4')
    await act(async () => panelButton('取消').click()); await settleEditor()
    expect(reservePanel()!.querySelector('input[type="number"]')).toBeNull()
  }
  expect(mocks.reserveSaleApi).not.toHaveBeenCalled()
  expect((client.getQueryData(['sale', 12]) as SaleOrder).items![0].quantity).toBe(10)
})

function setOrder(next: SaleOrder) {
  client.setQueryData(['sale', 12], next)
  mocks.getSaleDetailApi.mockResolvedValue(next)
}

test.each([4, 5] as const)('终态%s详情在供需与交期中无补占编辑入口，不重开原需求', async status => {
  setOrder(continuationOrder({ status }))
  render()
  await act(async () => button('供需与交期').click()); await settleEditor()
  expect(panelButton('编辑')).toBeUndefined()
  expect(panelButton('编辑占库')).toBeUndefined()
  expect(mocks.reserveSaleApi).not.toHaveBeenCalled()
})

test('全部累计已占时供需页隐藏补占编辑，仍保留已占未派的继续发货按钮', async () => {
  setOrder(continuationOrder({ hasUnreservedItems: false, hasUndispatchedItems: true }))
  render()
  await act(async () => button('供需与交期').click()); await settleEditor()
  expect(panelButton('编辑')).toBeUndefined()
  expect(panelButton('编辑占库')).toBeUndefined()
  expect(panelButton('继续发货')).toBeTruthy()
})

test('其他旧任务待取消/改单确认时隐藏供需补占编辑，正常活动任务恢复可编辑', async () => {
  setOrder(continuationOrder({ tasks: [{ taskId: 99, taskNo: '原任务', status: 2, statusName: '拣货中', warehouseId: 1, warehouseName: '示例仓库', adjustmentRequestedAt: '2026-10-13' }] }))
  render()
  await act(async () => button('供需与交期').click()); await settleEditor()
  expect(panelButton('编辑')).toBeUndefined()
  expect(panelButton('编辑占库')).toBeUndefined()
  await act(async () => { setOrder(continuationOrder({ tasks: [{ taskId: 99, taskNo: '原任务', status: 2, statusName: '拣货中', warehouseId: 1, warehouseName: '示例仓库' }] })); await new Promise(resolve => setTimeout(resolve, 5)) })
  expect(panelButton('编辑占库')).toBeTruthy()
})

test('无占库权限的真实详情在供需与交期中不提供续补编辑入口', async () => {
  useAuthStore.setState({ user: { id: 5, roleId: 5, permissions: [PERMISSIONS.SALE_ORDER_VIEW] } as never })
  render()
  await act(async () => button('供需与交期').click()); await settleEditor()
  expect(panelButton('编辑')).toBeUndefined()
  expect(panelButton('编辑占库')).toBeUndefined()
})

const draftRegistered = () => useDirtyGuardStore.getState().isTabDirty('/sale/12')
const quantityField = () => reservePanel()!.querySelector<HTMLInputElement>('input[type="number"]')!
async function panelClick(action: HTMLButtonElement) {
  expect(action?.disabled).toBe(false)
  await act(async () => action.click())
  await settleEditor()
}
async function fillDraft() {
  render()
  await panelClick(button('供需与交期'))
  await panelClick(panelButton('编辑占库'))
  expect(draftRegistered()).toBe(false)
  await panelClick(panelButton('一键全占'))
  expect(quantityField().value).toBe('10')
}
const dialogAction = (text: string) => [...document.querySelectorAll<HTMLButtonElement>('[role=dialog] button')]
  .find(el => el.textContent?.trim() === text)!

test('切到订单信息再返回保留占库草稿，保存仅提交差量且解除离开保护', async () => {
  await fillDraft()
  await panelClick(button('订单信息'))
  await panelClick(button('供需与交期'))
  expect(quantityField().value).toBe('10')
  expect(draftRegistered()).toBe(true)
  expect(mocks.reserveSaleApi).not.toHaveBeenCalled()
  await panelClick(panelButton('保存'))
  await vi.waitFor(() => expect(draftRegistered()).toBe(false))
  expect(mocks.reserveSaleApi).toHaveBeenCalledOnce()
  expect(mocks.reserveSaleApi.mock.calls[0][1]).toEqual([{ id: 9, warehouseId: 1, warehouseName: '示例仓库', qty: 6 }])
})

test('从其他详情页签可回到未保存的占库并核对同事修改，不能覆盖当前占用', async () => {
  await fillDraft()
  await panelClick(button('订单信息'))
  expect(draftRegistered()).toBe(true)
  const updated = { ...preview, items: [{ ...preview.items[0], reservedQty: 8, remainToReserve: 2 }] }
  mocks.getSaleReservePreviewApi.mockResolvedValue(updated)
  await act(async () => { client.setQueryData(['sale-reserve-preview', 12], updated) })
  await panelClick(button('返回占库'))
  expect(quantityField().value).toBe('10')
  expect(panelButton('保存').disabled).toBe(true)
  await panelClick(panelButton('核对最新占用'))
  expect(quantityField().value).toBe('8')
  expect(draftRegistered()).toBe(false)
  expect(mocks.reserveSaleApi).not.toHaveBeenCalled()
})

test('编辑订单与占库入口明确分开，取消后继续编辑或明确放弃，仅放弃后解除整单编辑锁', async () => {
  const order = continuationOrder({ status: 1, shippedTotalQty: 0 })
  order.items = order.items!.map(item => ({ ...item, dispatchedQty: 0, shippedQty: 0, reservedQty: 0 }))
  setOrder(order)
  mocks.getSaleReservePreviewApi.mockResolvedValue({ ...preview, items: [{ ...preview.items[0], reservedQty: 0, remainToReserve: 10 }] })
  render()
  await panelClick(button('供需与交期'))
  expect(button('编辑订单')?.disabled).toBe(false)
  await panelClick(panelButton('编辑占库'))
  await panelClick(panelButton('一键全占'))
  expect(button('编辑订单').disabled).toBe(true)
  expect(draftRegistered()).toBe(true)
  await panelClick(panelButton('取消'))
  await panelClick(dialogAction('继续编辑'))
  expect(quantityField().value).toBe('6')
  expect(draftRegistered()).toBe(true)
  await panelClick(panelButton('取消'))
  await panelClick(dialogAction('放弃占库修改'))
  expect(quantityField()).toBeNull()
  expect(draftRegistered()).toBe(false)
  expect(button('编辑订单').disabled).toBe(false)
  expect(mocks.reserveSaleApi).not.toHaveBeenCalled()
  expect(mocks.updateSaleApi).not.toHaveBeenCalled()
})
