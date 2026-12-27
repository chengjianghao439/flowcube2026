// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { TabPathContext } from '@/components/layout/TabPathContext'
import type { SaleOrder } from '@/types/sale'
import SaleFormPage from './index'
import { useAuthStore } from '@/store/authStore'
import { PERMISSIONS } from '@/lib/permission-codes'
import { useWorkspaceStore, HOME_TAB, MAX_WORKSPACE_TABS } from '@/store/workspaceStore'
import { buildWorkspaceTabRegistration } from '@/router/workspaceRouteMeta'
import { SectionVisibilityContext } from '@/components/layout/SectionVisibilityContext'
import { useDirtyGuardStore } from '@/store/dirtyGuardStore'
import apiClient from '@/api/client'

const retiredPanel = vi.hoisted(() => vi.fn(() => <div data-testid="arrangements">备货情况</div>))
vi.mock('@/components/shared/OrderFulfillmentPanel', () => ({ OrderFulfillmentPanel: retiredPanel }))

let host: HTMLDivElement, root: Root, client: QueryClient
const order: SaleOrder = { id: 12, orderNo: 'XS-12', customerId: 1, customerName: '示例客户', warehouseId: 1, warehouseName: '示例仓库', status: 1, statusName: '草稿', totalAmount: 0, operatorId: 1, operatorName: '经办人', createdAt: '2026-09-08', items: [] }
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  window.history.replaceState({}, '', '/#/sale/12')
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  client.setQueryData(['sale', 12], order)
})
afterEach(() => { act(() => root.unmount()); client.clear(); host.remove(); window.history.replaceState({}, '', '/') })
function CurrentRoute() { const location = useLocation(); return <output data-route>{location.pathname + location.search}</output> }
function render(path = '/sale/12') {
  act(() => root.render(<MemoryRouter><CurrentRoute /><QueryClientProvider client={client}><TabPathContext.Provider value={path}><SaleFormPage /></TabPathContext.Provider></QueryClientProvider></MemoryRouter>))
}
function tab(label: string) { return [...host.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')].find(button => button.textContent === label)! }
function navigate(id: number) {
  act(() => { window.history.replaceState({}, '', `/#/sale/${id}?focus=fulfillment`); window.dispatchEvent(new HashChangeEvent('hashchange')) })
}

test('普通详情合并商品身份列，保留换算、分仓、已发进度、低价风险及全单金额', () => {
  client.setQueryData(['sale', 12], {
    ...order, status: 3, isMultiWarehouse: true, shippedTotalQty: 6,
    totalAmount: 240, discountAmount: 20,
    items: [{ id: 1, productCode: 'P-LONG', articleNumber: '供应商型号完整值', spec: '长规格完整值',
      productName: '长商品名称完整值', color: '本色', unit: '个', entryUnit: '箱', entryQty: 2,
      quantity: 12, unitPrice: 20, amount: 240, shippedQty: 6, warehouseName: '第二仓', belowCost: true, costPrice: 22, remark: '按箱分装' }],
  })
  render()
  const table = host.querySelector<HTMLTableElement>('table')!
  expect([...table.querySelectorAll('th')].map(th => th.textContent?.replace(/调整.*列宽/g, ''))).toEqual(['商品', '单位', '发货仓库', '数量', '已发/应发', '单价', '金额', '备注'])
  expect(table.textContent).toContain('按箱分装')
  const row = table.querySelector('tbody tr')!
  for (const fact of ['P-LONG', '供应商型号完整值', '长规格完整值', '长商品名称完整值', '本色', '第二仓', '2 箱', '12 个', '6/12 个', '¥120.00/箱', '低于进价 ¥22.00']) expect(row.textContent).toContain(fact)
  expect(table.closest('[data-sale-detail-items]')?.textContent).toContain('订单金额¥220.00')
  expect(host.textContent).not.toContain('订单汇总')
})

test('普通详情移除发货安排入口，作业进度仍可浏览', () => {
  render()
  expect(tab('发货安排')).toBeUndefined()
  act(() => tab('作业进度').click())
  expect(host.textContent).toContain('尚未创建仓库任务')
  expect(retiredPanel).not.toHaveBeenCalled()
})

test('未操作的销售详情隐藏后不登记未保存更改', async () => {
  const { token, user } = useAuthStore.getState()
  useAuthStore.setState({ token: 'fixture', user: { id: 5, roleId: 5, permissions: [PERMISSIONS.SALE_ORDER_VIEW] } as never })
  const adapter = apiClient.defaults.adapter
  const read = vi.fn()
  apiClient.defaults.adapter = async config => {
    read(config.method, config.url)
    return { config, status: 200, statusText: 'OK', headers: {}, data: { success: true, data: order } }
  }
  const draw = (active: boolean) => act(async () => root.render(
    <MemoryRouter initialEntries={['/sale/12']}><QueryClientProvider client={client}>
      <TabPathContext.Provider value="/sale/12"><SectionVisibilityContext.Provider value={active}>
        <SaleFormPage />
      </SectionVisibilityContext.Provider></TabPathContext.Provider>
    </QueryClientProvider></MemoryRouter>,
  ))
  try {
    await draw(true)
    expect(read.mock.calls).toEqual([['get', '/sale/12']])
    expect(useDirtyGuardStore.getState().isTabDirty('/sale/12')).toBe(false)
    await draw(false)
    expect(useDirtyGuardStore.getState().isTabDirty('/sale/12')).toBe(false)
    expect(read).toHaveBeenCalledOnce()
  } finally {
    apiClient.defaults.adapter = adapter
    await act(async () => useAuthStore.setState({ token, user }))
  }
})

test('首次打开供需与交期链接进入供需与交期标签', () => {
  render(buildWorkspaceTabRegistration('/sale/12', '?focus=fulfillment').path)
  expect(tab('供需与交期')?.getAttribute('aria-pressed')).toBe('true')
})

test('已打开订单收到供需与交期链接切换到供需与交期，其他订单的链接不影响本单', () => {
  window.history.replaceState({}, '', '/#/sale/13?focus=fulfillment')
  render()
  act(() => tab('作业进度').click())
  navigate(13)
  expect(tab('作业进度').getAttribute('aria-pressed')).toBe('true')
  render(buildWorkspaceTabRegistration('/sale/12', '?focus=fulfillment').path)
  expect(tab('供需与交期')?.getAttribute('aria-pressed')).toBe('true')
})

test('隐藏另一单的全局hash不改变本标签已经选择的区域', () => {
  render()
  act(() => tab('作业进度').click())
  navigate(12)
  expect(tab('作业进度').getAttribute('aria-pressed')).toBe('true')
  expect(host.querySelector('[data-testid="arrangements"]')).toBeNull()
})
test('已经打开的交接收到重复参数后拒绝任务定位并回本单信息', () => {
  render(buildWorkspaceTabRegistration('/sale/12', '?focus=progress&taskId=91').path)
  expect(tab('作业进度').getAttribute('aria-pressed')).toBe('true')
  render(buildWorkspaceTabRegistration('/sale/12', '?focus=progress&taskId=91&taskId=').path)
  expect(host.textContent).toContain('交接参数无效')
  expect(tab('订单信息').getAttribute('aria-pressed')).toBe('true')
})

test.each([true, false])('已发货普通销售发起退货按共享创建权限导航，未发货草稿不显示：%s', allowed => {
  useAuthStore.setState({ token: 'fixture', user: { id: 5, roleId: 5, permissions: allowed ? [PERMISSIONS.RETURN_ORDER_CREATE] : [] } as never })
  useWorkspaceStore.setState({ tabs: [HOME_TAB], activeKey: HOME_TAB.key })
  // 未发货草稿不展示多余的「发起退货」按钮
  render()
  expect([...host.querySelectorAll('button')].find(b => b.textContent === '发起退货')).toBeUndefined()

  // 已发货订单按创建退货权限展示并导航
  client.setQueryData(['sale', 12], { ...order, status: 4, statusName: '已出库', shippedTotalQty: 2 })
  render()
  const button = [...host.querySelectorAll('button')].find(b => b.textContent === '发起退货')
  if (!allowed) { expect(button).toBeUndefined(); return }
  expect(button).toBeTruthy(); act(() => button!.click())
  expect(useWorkspaceStore.getState().activeKey).toBe('/returns/sale/new?sourceId=12&sourceNo=XS-12')
  expect(host.querySelector('[data-route]')?.textContent).toBe('/returns/sale/new?sourceId=12&sourceNo=XS-12')
})
test('原单退货入口达到标签上限先提示，不驱逐现有草稿', () => {
  client.setQueryData(['sale', 12], { ...order, status: 4, statusName: '已出库', shippedTotalQty: 2 })
  useAuthStore.setState({ token: 'fixture', user: { id: 5, roleId: 5, permissions: [PERMISSIONS.RETURN_ORDER_CREATE] } as never })
  const tabs = [HOME_TAB, ...Array.from({ length: MAX_WORKSPACE_TABS - 1 }, (_, i) => ({ key: `/sale/${i + 1}`, path: `/sale/${i + 1}`, title: '草稿', closable: true }))]
  useWorkspaceStore.setState({ tabs, activeKey: '/sale/12' }); render()
  const button = [...host.querySelectorAll('button')].find(b => b.textContent === '发起退货')!
  expect(button).toBeTruthy(); const before = useWorkspaceStore.getState().tabs; act(() => button.click())
  expect(useWorkspaceStore.getState().tabs).toEqual(before)
  expect(useWorkspaceStore.getState().activeKey).toBe('/sale/12')
})

test.each([false, true])('普通详情顶部按权限精简展示编辑与取消，不再重复堆叠占用库存按钮：%s', allowed => {
  useAuthStore.setState({ token: 'fixture', user: { id: 5, roleId: 5, permissions: allowed ? [PERMISSIONS.SALE_ORDER_VIEW, PERMISSIONS.SALE_ORDER_UPDATE, PERMISSIONS.SALE_ORDER_CANCEL, PERMISSIONS.SALE_ORDER_RESERVE] : [PERMISSIONS.SALE_ORDER_VIEW] } as never })
  render()
  const labels = [...host.querySelectorAll('button')].map(button => button.textContent)
  for (const label of ['编辑', '取消订单']) expect(labels.includes(label)).toBe(allowed)
  expect(labels).not.toContain('占用库存')
  expect(labels).not.toContain('读取最新订单')
  expect(labels).not.toContain('刷新订单')
})
