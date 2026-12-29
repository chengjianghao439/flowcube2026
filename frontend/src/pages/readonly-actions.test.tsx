// @vitest-environment jsdom
import { act, createRef, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { fireEvent, findByRole, getByRole, queryByRole } from '@testing-library/dom'
import userEvent from '@testing-library/user-event'
import apiClient from '@/api/client'
import { AxiosError } from 'axios'
import * as apiConfig from '@/config/api'
import { useAuthStore } from '@/store/authStore'
import { PERMISSIONS as P } from '@/lib/permission-codes'
import type { User } from '@/types'
import ReturnsPage from './returns'
import FreightReconciliationPage from './logistics/freight-reconciliation'
import LogisticsPage from './logistics'
import InventoryPage from './inventory'
import ProductsPage from './products'
import ProductFormPage from './products/form'
import { TabPathContext } from '@/components/layout/TabPathContext'
import CategoriesPage from './categories'
import PriceChangePage from './price-change'
import ExpensesPage from './finance/expenses'
import PaymentsView from './payments/PaymentsView'
import PrintTemplatesPage from './settings/print-templates'
import PrintersPage from './settings/printers'
import CarriersPage from './carriers'
import { ReceiptPanel, type ReceiptPanelHandle } from '@/components/shared/ReceiptPanel'
import { StatementPanel, type StatementPanelHandle } from '@/components/shared/StatementPanel'

// Exercise real pages, menus, permissions, stores, hooks, and dialogs. Only the
// transport is synthetic, so no local database or external write is involved.
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() } }))

const product = { id: 3, code: 'SYN-P3', name: '合成商品', unit: '件', isActive: true, units: [], categoryId: 4, categoryName: '合成分类', supplierId: 5, supplierName: '合成供应商', spec: '合成型号', color: '黑', costPrice: 1, revision: 1 }
const category = { id: 4, name: '合成分类', level: 1, status: 1, sortOrder: 0, parentId: null, children: [] }
const payment = { id: 6, type: 2, orderNo: 'SYN-SO6', partyName: '合成客户', totalAmount: 10, paidAmount: 0, balance: 10, status: 1, statusName: '未收', confirmStatus: 1 }
const receipt = { id: 7, type: 2, receiptNo: 'SYN-R7', partyName: '合成客户', amount: 10, settledAmount: 0, balance: 10, status: 1, statusName: '待核销' }
const statement = { id: 8, type: 2, statementNo: 'SYN-ST8', partyName: '合成客户', totalAmount: 10, settledAmount: 0, balance: 10, status: 1, statusName: '草稿' }
const printer = { id: 9, warehouseId: 31, code: 'SYN-PR9', name: '合成打印机', type: 1, status: 1, clientId: 'synthetic-client', clientAliasName: '合成设备' }
const carrier = { id: 10, code: 'SYN-CA10', name: '合成承运商', type: 'express', platformCode: 'sf', isActive: true }
const template = { id: 11, name: '合成打印模板', type: 1, isDefault: true, revision: 'v1' }
const expense = { id: 12, claimNo: 'SYN-E12', title: '合成报销', totalAmount: 10, status: 1, statusName: '草稿', applicantName: '合成人员', items: [] }
const returnOrder = { id: 15, returnNo: 'SYN-RT15', status: 1, statusName: '草稿', totalAmount: 10, supplierName: '合成供应商', customerName: '合成客户', warehouseName: '合成仓库', createdAt: '2026-10-21 10:00:00' }
const list = (rows: unknown[] = []) => ({ list: rows, pagination: { page: 1, pageSize: 200, total: rows.length } })
let host: HTMLDivElement, root: Root, query: QueryClient
const originalAdapter = apiClient.defaults.adapter
const writes: string[] = []
const reads: string[] = []
const deniedReads = new Set<string>()
const readPermissions = [P.RETURN_ORDER_VIEW, P.INVENTORY_VIEW, P.PRODUCT_VIEW, P.CATEGORY_VIEW, P.FINANCE_EXPENSE_VIEW, P.PAYMENT_VIEW, P.PRINT_TEMPLATE_VIEW, P.PRINT_PRINTER_VIEW, P.CARRIER_VIEW]

function authorize(extra: string[] = []) {
  useAuthStore.getState().login('synthetic-only', null, { id: 999, roleId: 5, permissions: [...readPermissions, ...extra] } as User)
}
function dataFor(path: string) {
  if (path === '/system/client-capabilities') return { schemaVersion: 1, printerAreas: true }
  if (path === '/categories/tree') return [category]
  if (path === '/products') return list([product])
  if (path === '/kits') return list()
  if (path === '/products/3') return product
  if (path === '/carriers') return list([carrier])
  if (path === '/carriers/active') return [carrier]
  if (path === '/logistics/freight/bills') return list([{ id: 3, carrierId: 11, carrierName: '合成承运商', trackingNo: 'SYN-11', billPeriod: '202611', actualFreight: 10, freightType: 1 }])
  if (path === '/logistics/freight/settlements') return list()
  if (path === '/logistics') return list()
  if (path === '/print-templates') return [template]
  if (path === '/printers') return [{ ...printer, online: false, warehouseName: '合成仓库' }]
  if (path === '/printers/registration-warehouses') return [{ id: 31, name: '合成仓库' }]
  if (path === '/racks/areas') return [{ id: 2, warehouseId: 31, status: 1, name: '东区' }]
  if (path === '/printer-bindings') return { routes: [] }
  if (path === '/payments') return { ...list([payment]), summary: { totalAmount: 10, paidAmount: 0, balance: 10 } }
  if (path === '/payments/receipts') return list([receipt])
  if (path === '/payments/statements') return list([statement])
  if (path === '/payments/statements/candidates') return [{ ...payment, id: 6 }]
  if (path === '/finance/expense-claims') return list([expense])
  if (path === '/finance/expense-claims/12') return expense
  if (path === '/finance/expense-categories') return [{ id: 20, name: '合成类别', isActive: true }]
  if (path === '/inventory/overview') return list()
  if (path === '/returns/purchase' || path === '/returns/sale') return list([returnOrder])
  if (path === '/inventory/logs' || path === '/price-change') return list()
  if (path === '/finance/accounts/active') return [{ id: 21, name: '合成账户', balance: 100 }]
  return []
}
async function draw(node: ReactNode, path = '/') {
  await act(async () => root.render(<QueryClientProvider client={query}><MemoryRouter initialEntries={[path]}>{node}</MemoryRouter></QueryClientProvider>))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
}
async function click(name: string, scope: HTMLElement = document.body) {
  await act(async () => { await userEvent.click(getByRole(scope, 'button', { name })) })
}
async function menu(identity: string) {
  await act(async () => { await userEvent.click(getByRole(host, 'button', { name: `更多操作 ${identity}` })) })
}
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  localStorage.clear(); writes.length = 0; reads.length = 0; deniedReads.clear(); authorize()
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  Element.prototype.scrollIntoView = vi.fn()
  apiClient.defaults.adapter = async config => {
    const path = new URL(config.url!, 'http://synthetic.invalid').pathname.replace(/^\/api/, '')
    if (config.method !== 'get') writes.push(`${config.method} ${path}`)
    else reads.push(path)
    if (deniedReads.has(path)) throw new AxiosError('无操作权限', AxiosError.ERR_BAD_REQUEST, config, undefined, {
      data: { success: false, message: '无操作权限', code: 'PERMISSION_DENIED' }, status: 403, statusText: 'Forbidden', headers: {}, config,
    })
    return { data: { success: true, data: dataFor(path) }, status: 200, statusText: 'OK', headers: {}, config }
  }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  query = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } } })
})
afterEach(async () => {
  await act(async () => root.unmount()); host.remove(); query.clear()
  apiClient.defaults.adapter = originalAdapter; useAuthStore.getState().logout(); vi.unstubAllGlobals(); vi.restoreAllMocks()
})

test.each(['purchase', 'sale'])('只读 %s 退货保留查询并隐藏新建', async type => {
  await draw(<ReturnsPage />, `/returns/${type}`)
  expect(queryByRole(host, 'button', { name: /新建.*退货单/ })).toBeNull()
  expect(getByRole(host, 'button', { name: '查询' })).toBeTruthy()
  await act(async () => authorize([P.RETURN_ORDER_CREATE]))
  expect(getByRole(host, 'button', { name: /新建.*退货单/ })).toBeTruthy()
})

test.each(['/returns/purchase', '/returns/sale', '/logistics'])('%s 被服务端拒绝时呈现受限状态，不显示空表、计数或操作', async path => {
  deniedReads.add(path)
  authorize([P.LOGISTICS_VIEW, P.RETURN_ORDER_CREATE])
  await draw(path === '/logistics' ? <LogisticsPage /> : <ReturnsPage />, path)
  expect(host.textContent).toMatch(/无权查看(退货单|物流运单)/)
  expect(host.textContent).not.toMatch(/暂无数据|暂无运单|张运单/)
  expect(queryByRole(host, 'button', { name: /新建|导出|查询/ })).toBeNull()
})

test.each(['/returns/purchase', '/returns/sale', '/logistics'])('%s 缺少查看权限时不请求列表，单独的写权限不提供列表入口', async path => {
  useAuthStore.getState().login('synthetic-only', null, {
    id: 999, roleId: 5, permissions: [P.RETURN_ORDER_CREATE, P.LOGISTICS_MANAGE],
  } as User)
  await draw(path === '/logistics' ? <LogisticsPage /> : <ReturnsPage />, path)
  expect(host.textContent).toMatch(/无权查看(退货单|物流运单)/)
  expect(reads).not.toContain(path)
  expect(queryByRole(host, 'button', { name: /新建|导出|查询/ })).toBeNull()
})

test('只有物流查看权限可用基础查询，承运商选项不会发起无权读取', async () => {
  useAuthStore.getState().login('synthetic-only', null, { id: 999, roleId: 5, permissions: [P.LOGISTICS_VIEW] } as User)
  await draw(<LogisticsPage />, '/logistics')
  expect(reads).toContain('/logistics')
  expect(host.textContent).toContain('没有符合条件的运单')
  await click('查询', host)
  expect(document.body.textContent).toContain('查询物流运单')
  expect(reads).not.toContain('/carriers/active')
})

test.each(['purchase', 'sale'])('%s 退货行确认和取消分别授权', async type => {
  await draw(<ReturnsPage />, `/returns/${type}`)
  await menu(returnOrder.returnNo)
  expect(queryByRole(document.body, 'menuitem', { name: '确认' })).toBeNull()
  expect(queryByRole(document.body, 'menuitem', { name: '取消退货单' })).toBeNull()
  expect(getByRole(document.body, 'menuitem', { name: '打印' })).toBeTruthy()
  await act(async () => { await userEvent.keyboard('{Escape}'); authorize([P.RETURN_ORDER_CONFIRM]) })
  await menu(returnOrder.returnNo)
  expect(getByRole(document.body, 'menuitem', { name: '确认' })).toBeTruthy()
  expect(queryByRole(document.body, 'menuitem', { name: '取消退货单' })).toBeNull()
  await act(async () => { await userEvent.keyboard('{Escape}'); authorize([P.RETURN_ORDER_CANCEL]) })
  await menu(returnOrder.returnNo)
  expect(queryByRole(document.body, 'menuitem', { name: '确认' })).toBeNull()
  expect(getByRole(document.body, 'menuitem', { name: '取消退货单' })).toBeTruthy()
})

test.each(['purchase', 'sale'])('%s 退货取消弹窗打开后撤权不能写入', async type => {
  authorize([P.RETURN_ORDER_CANCEL])
  await draw(<ReturnsPage />, `/returns/${type}`)
  await menu(returnOrder.returnNo)
  await act(async () => { await userEvent.click(getByRole(document.body, 'menuitem', { name: '取消退货单' })) })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  await act(async () => authorize())
  await click('确认取消', getByRole(document.body, 'dialog', { name: '取消退货单' }))
  expect(writes).toEqual([])
})

test('只读库存隐藏导入和出库；盘点导航独立要求查看权限', async () => {
  await draw(<InventoryPage />, '/inventory')
  expect(queryByRole(host, 'button', { name: '导入库存' })).toBeNull()
  expect(queryByRole(host, 'button', { name: '其他出库申请' })).toBeNull()
  expect(queryByRole(host, 'link', { name: /盘点/ })).toBeNull()
  await act(async () => authorize([P.INVENTORY_ADJUST, P.STOCKCHECK_VIEW]))
  expect(queryByRole(host, 'button', { name: '导入库存' })).toBeNull()
  expect(getByRole(host, 'button', { name: '其他出库申请' })).toBeTruthy()
  expect(getByRole(host, 'link', { name: '查看盘点' })).toBeTruthy()
  await act(async () => authorize([P.IMPORT_STOCK_EXECUTE]))
  expect(getByRole(host, 'button', { name: '导入库存' })).toBeTruthy()
  expect(queryByRole(host, 'button', { name: '其他出库申请' })).toBeNull()
})

test('商品编辑与申请改价只由商品更新权限授予', async () => {
  await draw(<ProductsPage />, '/products')
  expect(queryByRole(host, 'button', { name: `编辑 ${product.code}` })).toBeNull()
  expect(queryByRole(host, 'button', { name: `更多操作 ${product.code}` })).toBeNull()
  await act(async () => authorize([P.PRODUCT_UPDATE]))
  expect(getByRole(host, 'button', { name: `编辑 ${product.code}` })).toBeTruthy()
  await act(async () => { await userEvent.click(getByRole(host, 'button', { name: `更多操作 ${product.code}` })) })
  expect(getByRole(document.body, 'menuitem', { name: `申请改价 ${product.code}` })).toBeTruthy()
  expect(queryByRole(document.body, 'menuitem', { name: `删除 ${product.code}` })).toBeNull()
  expect(queryByRole(document.body, 'menuitem', { name: `打印标签 ${product.code}` })).toBeNull()
})

test('商品详情只有查看权限时隐藏保存，撤权后保留资料查看', async () => {
  await draw(<TabPathContext.Provider value="/products/3"><ProductFormPage /></TabPathContext.Provider>, '/products/3')
  expect(getByRole(host, 'heading', { name: '查看商品' })).toBeTruthy()
  const name = host.querySelector<HTMLInputElement>('input[value="合成商品"]')!
  expect(name.disabled || name.readOnly || name.matches(':disabled')).toBe(true)
  expect(queryByRole(host, 'button', { name: /合成分类|合成供应商|增加辅助单位/ })).toBeNull()
  await act(async () => { await userEvent.type(name, '临时改名') })
  expect(name.value).toBe('合成商品')
  expect(host.textContent).not.toContain('未保存')
  expect(reads).not.toContain('/settings')
  expect(queryByRole(host, 'button', { name: /保存/ })).toBeNull()
  await act(async () => authorize([P.PRODUCT_UPDATE]))
  expect(getByRole(host, 'heading', { name: '编辑商品' })).toBeTruthy()
  expect(host.querySelector<HTMLInputElement>('input[value="合成商品"]')?.matches(':disabled')).toBe(false)
  expect(getByRole(host, 'button', { name: /保存/ })).toBeTruthy()
  await act(async () => authorize())
  expect(queryByRole(host, 'button', { name: /保存/ })).toBeNull()
  expect(writes).toEqual([])
})

test('分类创建、更新、删除分别授权，查看仍显示树', async () => {
  await draw(<CategoriesPage />, '/categories')
  expect(host.textContent).toContain(category.name)
  for (const name of ['新增一级分类', '新增子分类', '编辑', '停用', '删除']) expect(queryByRole(host, 'button', { name })).toBeNull()
  expect(queryByRole(host, 'button', { name: /^更多操作/ })).toBeNull()
  await act(async () => authorize([P.CATEGORY_CREATE]))
  expect(getByRole(host, 'button', { name: '新增一级分类' })).toBeTruthy()
  expect(getByRole(host, 'button', { name: '新增子分类' })).toBeTruthy()
  expect(queryByRole(host, 'button', { name: '编辑' })).toBeNull()
  await act(async () => authorize([P.CATEGORY_UPDATE, P.CATEGORY_DELETE]))
  expect(getByRole(host, 'button', { name: '编辑' })).toBeTruthy()
  expect(queryByRole(host, 'button', { name: '新增一级分类' })).toBeNull()
  await menu(category.name)
  expect(getByRole(document.body, 'menuitem', { name: '停用' })).toBeTruthy()
  expect(getByRole(document.body, 'menuitem', { name: '删除' })).toBeTruthy()
})

test('分类表单已打开后撤权，原生提交不能发送写请求', async () => {
  authorize([P.CATEGORY_UPDATE]); await draw(<CategoriesPage />, '/categories'); await click('编辑')
  const form = document.querySelector('form')!
  await act(async () => authorize())
  await act(async () => fireEvent.submit(form))
  expect(writes).toEqual([])
})

test('只读改价页不能申请，商品更新权可申请', async () => {
  await draw(<PriceChangePage />, '/price-change?productId=3')
  expect(queryByRole(host, 'button', { name: /申请改价/ })).toBeNull()
  expect(queryByRole(document.body, 'dialog', { name: '申请改价' })).toBeNull()
  await act(async () => authorize([P.PRODUCT_UPDATE]))
  expect(getByRole(document.body, 'dialog', { name: '申请改价' })).toBeTruthy()
})

test('报销新建和草稿编辑分别要求创建与更新权限', async () => {
  await draw(<ExpensesPage />, '/finance/expenses')
  expect(queryByRole(host, 'button', { name: '新建报销单' })).toBeNull()
  expect(queryByRole(host, 'button', { name: /^更多操作/ })).toBeNull()
  expect(getByRole(host, 'button', { name: '明细' })).toBeTruthy()
  await act(async () => authorize([P.FINANCE_EXPENSE_UPDATE]))
  await findByRole(host, 'button', { name: `更多操作 ${expense.claimNo}` })
  await menu(expense.claimNo)
  expect(getByRole(document.body, 'menuitem', { name: '编辑' })).toBeTruthy()
  expect(queryByRole(document.body, 'menuitem', { name: '提交审批' })).toBeNull()
  await act(async () => { await userEvent.keyboard('{Escape}') })
  await act(async () => authorize([P.FINANCE_EXPENSE_CREATE]))
  expect(getByRole(host, 'button', { name: '新建报销单' })).toBeTruthy()
})

test.each([1, 2] as const)('只读往来 type=%s 保留流水和核销列表，隐藏登记', async type => {
  await draw(<PaymentsView type={type} />, '/payments')
  expect(queryByRole(host, 'button', { name: /^登记[收付]款$/ })).toBeNull()
  expect(getByRole(host, 'button', { name: '流水' })).toBeTruthy()
  expect(queryByRole(host, 'tab', { name: type === 1 ? '付款核销' : '收款核销' })).toBeNull()
  expect(getByRole(host, 'tab', { name: '账款明细', selected: true })).toBeTruthy()
  await act(async () => userEvent.click(getByRole(host, 'tab', { name: type === 1 ? '付款流水' : '收款流水' })))
  expect(queryByRole(host, 'button', { name: /^登记[收付]款$/ })).toBeNull()
  expect(queryByRole(host, 'button', { name: '继续核销' })).toBeNull()
  await vi.waitFor(async () => {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)) })
    expect(getByRole(host, 'button', { name: '明细' })).toBeTruthy()
  })
  await act(async () => authorize([P.PAYMENT_EXECUTE]))
  expect(getByRole(host, 'tab', { name: type === 1 ? '付款核销' : '收款核销' })).toBeTruthy()
  expect(getByRole(host, 'button', { name: /^登记[收付]款$/ })).toBeTruthy()
})

test('核销共享面板的 imperative 登记遵守当前权限，撤权不能重开', async () => {
  const ref = createRef<ReceiptPanelHandle>()
  await draw(<ReceiptPanel ref={ref} type={2} settlementTypes="1" />)
  await act(async () => ref.current!.openRegister())
  expect(queryByRole(document.body, 'dialog')).toBeNull()
  await act(async () => authorize([P.PAYMENT_EXECUTE]))
  await act(async () => ref.current!.openRegister())
  expect(queryByRole(document.body, 'dialog')).toBeTruthy()
  await click('取消')
  expect(queryByRole(document.body, 'dialog')).toBeNull()
  await act(async () => ref.current!.openRegister())
  expect(getByRole(document.body, 'dialog')).toBeTruthy()
  const staleOpen = ref.current!.openRegister
  await act(async () => authorize())
  expect(queryByRole(document.body, 'button', { name: /确认登记/ })).toBeNull()
  expect(queryByRole(document.body, 'dialog')).toBeNull()
  await act(async () => staleOpen())
  expect(queryByRole(document.body, 'dialog')).toBeNull()
  expect(writes).toEqual([])
})

test('对账共享面板只读可查看，创建和确认使用独立权限且句柄不能绕过', async () => {
  const ref = createRef<StatementPanelHandle>()
  await draw(<StatementPanel ref={ref} type={2} />)
  expect(queryByRole(host, 'button', { name: '新建对账单' })).toBeNull()
  expect(queryByRole(host, 'button', { name: '确认' })).toBeNull()
  await act(async () => ref.current!.openCreate())
  expect(queryByRole(document.body, 'dialog')).toBeNull()
  await act(async () => authorize([P.PAYMENT_CONFIRM]))
  expect(getByRole(host, 'button', { name: '确认' })).toBeTruthy()
  expect(queryByRole(host, 'button', { name: '新建对账单' })).toBeNull()
  await act(async () => authorize([P.PAYMENT_EXECUTE]))
  const staleOpen = ref.current!.openCreate
  await act(async () => authorize())
  await act(async () => staleOpen())
  expect(queryByRole(document.body, 'dialog')).toBeNull()
})

test('打印模板只读隐藏新建编辑删除，管理权限可编辑', async () => {
  await draw(<PrintTemplatesPage />, '/settings/print-templates')
  expect(host.textContent).toContain(template.name)
  expect(queryByRole(host, 'button', { name: /新建模板/ })).toBeNull()
  expect(queryByRole(host, 'button', { name: /^(编辑|修复|删除)/ })).toBeNull()
  expect(queryByRole(host, 'button', { name: /^更多操作/ })).toBeNull()
  expect(getByRole(host, 'button', { name: '查看' })).toBeTruthy()
  await act(async () => authorize([P.PRINT_TEMPLATE_MANAGE]))
  expect(getByRole(host, 'button', { name: /新建模板/ })).toBeTruthy()
  expect(getByRole(host, 'button', { name: `编辑 ${template.name}` })).toBeTruthy()
  await click(`更多操作 ${template.name}`, host)
  const blocked = getByRole(document.body, 'menuitem', { name: `删除（需保留可用模板） ${template.name}` })
  expect(blocked.getAttribute('aria-disabled')).toBe('true')
  expect(queryByRole(document.body, 'menuitem', { name: /^设为默认/ })).toBeNull()
  expect(writes).toEqual([])
})

test('承运商只读查看账号链接明确标成查看', async () => {
  await draw(<CarriersPage />, '/carriers')
  expect(queryByRole(host, 'button', { name: /绑定快递账号|管理月结账号/ })).toBeNull()
  expect(getByRole(host, 'button', { name: '查看月结账号' })).toBeTruthy()
  await act(async () => authorize([P.CARRIER_UPDATE]))
  expect(getByRole(host, 'button', { name: '管理月结账号' })).toBeTruthy()
})

test.each(['legacy', 'missing-routes', 'missing-areas'])('旧服务器或不完整的用途数据不可覆盖区域 (%s)', async mode => {
  authorize([P.PRINT_PRINTER_MANAGE])
  apiClient.defaults.adapter = async config => {
    const path = config.url!
    if (config.method !== 'get') writes.push(path)
    else reads.push(path)
    if (path === '/system/client-capabilities' && mode === 'legacy') {
      throw new AxiosError('old', 'ERR_BAD_REQUEST', config, undefined, {
        data: {}, status: 404, statusText: 'Not found', headers: {}, config,
      })
    }
    const data = path === '/printers' && mode === 'legacy' ? [printer] : path === '/printer-bindings'
      ? mode === 'missing-routes' ? {} : { routes: [{ printer_id: printer.id, warehouse_id: 31, print_type: 'rack_label' }] }
      : dataFor(path)
    return { data: { success: true, data }, status: 200, statusText: 'OK', headers: {}, config }
  }
  await draw(<PrintersPage />, '/settings/printers')
  expect(host.textContent).toContain(printer.name)
  expect(reads).toContain('/system/client-capabilities')
  if (mode === 'legacy') {
    expect(reads).not.toContain('/racks/areas')
    expect(host.textContent).toContain('状态未知')
    expect(host.textContent).toContain('仓库 #31')
  }
  expect(host.textContent).not.toContain('全部区域')
  const button = queryByRole(host, 'button', { name: `绑定用途 ${printer.name}` }) as HTMLButtonElement | null
  expect(!button || button.disabled).toBe(true)
  expect(writes).toEqual([])
})

test('用途编辑打开时重读新绑定，未修改不提交，保存时携带打开时的原值', async () => {
  authorize([P.PRINT_PRINTER_MANAGE])
  let snapshot: unknown = { routes: [] }, sent: unknown
  const original = apiClient.defaults.adapter
  apiClient.defaults.adapter = async config => {
    if (config.url === '/printers/9/uses') sent = JSON.parse(config.data)
    else if (config.url !== '/printer-bindings' && typeof original === 'function') return original(config)
    return { config, status: 200, statusText: 'OK', headers: {}, data: { success: true, data: snapshot } }
  }
  await draw(<PrintersPage />, '/settings/printers')
  const label = `绑定用途 ${printer.name}`
  await vi.waitFor(() => expect((getByRole(host, 'button', { name: label }) as HTMLButtonElement).disabled).toBe(false))
  snapshot = { routes: [{ printer_id: 9, warehouse_id: 31, print_type: 'rack_label', area_ids: [2] }] }
  await click(label, host)
  const dialog = await findByRole(document.body, 'dialog', { name: '绑定业务用途' })
  const save = getByRole(dialog, 'button', { name: '保存用途' }) as HTMLButtonElement
  expect(save.disabled).toBe(true)
  expect(getByRole(dialog, 'button', { name: '货架条码' }).getAttribute('aria-pressed')).toBe('true')
  await click('货架条码', dialog)
  expect(save.disabled).toBe(false)
  await click('保存用途', dialog)
  expect(sent).toEqual({ uses: [], expectedBinding: {
    clientId: printer.clientId, warehouseId: 31, name: printer.name, type: printer.type, uses: [{ type: 'rack_label', areaIds: [2] }],
  } })
})

test('保存前能力重查暂时不可用，保留用途与选区，恢复后再允许写入', async () => {
  authorize([P.PRINT_PRINTER_MANAGE])
  await draw(<PrintersPage />, '/settings/printers')
  const label = `绑定用途 ${printer.name}`
  await vi.waitFor(() => expect((getByRole(host, 'button', { name: label }) as HTMLButtonElement).disabled).toBe(false))
  await click(label, host)
  const dialog = await findByRole(document.body, 'dialog', { name: '绑定业务用途' })
  await click('库存条码', dialog)
  await click('东区', dialog)
  const [cached] = query.getQueryCache().findAll({ queryKey: ['client-capabilities'] })
  query.setQueryData(cached.queryKey, cached.state.data, { updatedAt: Date.now() - 31_000 })
  const original = apiClient.defaults.adapter
  apiClient.defaults.adapter = async config => {
    if (config.url !== '/system/client-capabilities' && typeof original === 'function') return original(config)
    throw new AxiosError('暂时不可用', 'ERR_BAD_RESPONSE', config, undefined, {
      data: {}, status: 503, statusText: 'Unavailable', headers: {}, config,
    })
  }
  await click('保存用途', dialog)
  await act(async () => { await vi.waitFor(() => expect(cached.state.status).toBe('error')) })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 15)) })
  expect(writes).toEqual([])
  expect(dialog.isConnected).toBe(true)
  expect((getByRole(dialog, 'button', { name: '保存用途' }) as HTMLButtonElement).disabled).toBe(true)
  apiClient.defaults.adapter = original
  await act(async () => { await query.refetchQueries({ queryKey: ['client-capabilities'] }) })
  await vi.waitFor(() => expect((getByRole(dialog, 'button', { name: '保存用途' }) as HTMLButtonElement).disabled).toBe(false))
  expect(getByRole(dialog, 'button', { name: '东区' }).getAttribute('aria-pressed')).toBe('true')
  expect(writes).toEqual([])
})

test('打印机查看不授予别名保存、状态切换或用途绑定', async () => {
  await draw(<PrintersPage />, '/settings/printers')
  expect(host.textContent).toContain(printer.name)
  expect(queryByRole(host, 'button', { name: '保存' })).toBeNull()
  expect(queryByRole(host, 'button', { name: '在线' })).toBeNull()
  expect(queryByRole(host, 'button', { name: `绑定用途 ${printer.name}` })).toBeNull()
  await act(async () => authorize([P.PRINT_PRINTER_MANAGE]))
  expect(queryByRole(host, 'button', { name: '保存' })).toBeNull()
  await vi.waitFor(() => expect(host.textContent).toContain('电脑离线'))
  await click(`更多操作 ${printer.name}`, host)
  await act(async () => { await userEvent.click(getByRole(document.body, 'menuitem', { name: `修改电脑名称 ${printer.name}` })) })
  const rename = await vi.waitFor(() => getByRole(document.body, 'dialog', { name: '修改电脑名称' }))
  const alias = getByRole(rename, 'textbox', { name: '电脑名称' }) as HTMLInputElement
  expect(alias.value).toBe(printer.clientAliasName)
  await act(async () => { await userEvent.type(alias, '一') })
  await act(async () => {
    query.setQueriesData({ queryKey: ['printers'] }, [{ ...printer, online: true }])
    await new Promise(resolve => setTimeout(resolve, 10))
  })
  expect(host.textContent).toContain('电脑在线')
  expect(alias.value).toBe('合成设备一')
  const canUnload = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
  expect(canUnload()).toBe(false)
  await click('取消', rename)
  expect(canUnload()).toBe(true)
  await click(`绑定用途 ${printer.name}`, host)
  const binding = await findByRole(document.body, 'dialog', { name: '绑定业务用途' })
  expect(binding.querySelector(':scope > .fc-form-dialog-body [aria-pressed]')).toBeTruthy()
  await act(async () => { await userEvent.click(binding.querySelector<HTMLElement>('[aria-pressed]')!) })
  expect(canUnload()).toBe(false)
  const footer = binding.querySelector<HTMLElement>(':scope > .fc-dialog-footer')!
  expect(getByRole(footer, 'button', { name: '关闭' }).classList.contains('fc-button')).toBe(true)
  await click('关闭', footer)
  expect(canUnload()).toBe(true)
  expect(queryByRole(document.body, 'dialog', { name: '绑定业务用途' })).toBeNull()
  await act(async () => authorize())
  expect(queryByRole(host, 'button', { name: '保存' })).toBeNull()
  expect(writes).toEqual([])
})

test.each([true, false])('绑定打印机时自动处理本机信息，已有绑定 %s', async existing => {
  const origin = 'https://synthetic.invalid'
  vi.spyOn(apiConfig, 'getEffectiveApiOrigin').mockReturnValue(origin)
  const credential = 'a'.repeat(64)
  const store = vi.fn().mockResolvedValue({ persisted: true })
  const reset = vi.fn()
  const bindingEvent = vi.fn()
  window.addEventListener('flowcube:print-client-registered', bindingEvent, { once: true })
  vi.stubGlobal('flowcubeDesktop', {
    isDesktop: true,
    getPrintClientCredential: async () => existing ? credential : null,
    setPrintClientCredential: store, resetPrintClientIdentity: reset,
    getClientInfo: async () => ({ clientId: 'second-desktop', hostname: '另一台电脑' }),
    getSystemPrinters: async () => [{ name: printer.name }],
  })
  const read = apiClient.defaults.adapter
  const calls: string[] = []
  apiClient.defaults.adapter = async config => {
    if (config.method === 'get' && typeof read === 'function') return read(config)
    calls.push(config.url!)
    expect(config.baseURL).toBe(origin + '/api')
    expect(config._erpApiFallbackTried).toBe(true)
    if (config.url === '/printers/bind-local') {
      expect(config.headers.get('X-Client-Id')).toBe('second-desktop')
      expect(config.headers.get('X-Print-Client-Credential')).toBe(credential)
      expect(JSON.parse(config.data)).toEqual({ name: printer.name, type: 1, printMode: 'driver', warehouseId: 31,
        uses: [{ type: 'container_label', areaIds: [2] }, { type: 'rack_label', areaIds: null }] })
    }
    return { data: { success: true, data: { credential } }, status: 200, statusText: 'OK', headers: {}, config }
  }
  authorize([P.PRINT_PRINTER_MANAGE])
  await draw(<PrintersPage />, '/settings/printers')
  expect(host.textContent).not.toContain('注册')
  await vi.waitFor(() => expect((getByRole(host, 'button', { name: '绑定打印机' }) as HTMLButtonElement).disabled).toBe(false))
  await click('绑定打印机', host)
  await click('库存条码', document.body)
  await click('东区', document.body)
  await click('货架条码', document.body)
  await click('确认绑定', document.body)
  await vi.waitFor(() => expect(queryByRole(document.body, 'dialog', { name: '绑定打印机' })).toBeNull())
  expect(calls).toEqual(existing ? ['/printers/bind-local'] : ['/printers/clients/register', '/printers/bind-local'])
  expect(reset).not.toHaveBeenCalled()
  expect(bindingEvent.mock.calls[0][0].detail).toEqual({ reusedClientId: existing ? 'second-desktop' : undefined })
  if (existing) expect(store).not.toHaveBeenCalled()
  else expect(store).toHaveBeenCalledWith(origin, credential)
})

test('打印机重新绑定到本机等待设备读取期间撤权，不发送更新请求', async () => {
  let release!: (value: string) => void
  vi.spyOn(apiConfig, 'getEffectiveApiOrigin').mockReturnValue('https://synthetic.invalid')
  vi.stubGlobal('flowcubeDesktop', {
    isDesktop: true,
    getPrintClientCredential: () => new Promise<string>(resolve => { release = resolve }),
    getClientInfo: async () => ({ clientId: 'synthetic-client', hostname: '合成设备' }),
    getSystemPrinters: async () => [{ name: printer.name }],
  })
  authorize([P.PRINT_PRINTER_MANAGE]); await draw(<PrintersPage />, '/settings/printers')
  await click(`更多操作 ${printer.name}`, host)
  await vi.waitFor(async () => {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)) })
    expect(getByRole(document.body, 'menuitem', { name: `重新绑定到本机 ${printer.name}` }).getAttribute('aria-disabled')).not.toBe('true')
  })
  await act(async () => { await userEvent.click(getByRole(document.body, 'menuitem', { name: `重新绑定到本机 ${printer.name}` })) })
  await vi.waitFor(() => expect(getByRole(document.body, 'button', { name: '库存条码' })).toBeTruthy())
  await click('库存条码', document.body)
  await click('东区', document.body)
  await click('确认绑定', document.body)
  expect(release).toBeTypeOf('function')
  await act(async () => authorize())
  await act(async () => { release('synthetic-only'); await new Promise(resolve => setTimeout(resolve, 5)) })
  expect(writes).toEqual([])
})

test('打印用途读取失败时，列表仍可查看且绑定入口关闭', async () => {
  deniedReads.add('/printer-bindings')
  authorize([P.PRINT_PRINTER_MANAGE])
  await draw(<PrintersPage />, '/settings/printers')
  expect(host.textContent).toContain(printer.name)
  expect(host.textContent).toContain('打印用途绑定加载失败')
  const actualBinding = queryByRole(host, 'button', { name: `绑定用途 ${printer.name}` }) as HTMLButtonElement | null
  expect(!actualBinding || actualBinding.disabled).toBe(true)
  const more = getByRole(host, 'button', { name: `更多操作 ${printer.name}` }) as HTMLButtonElement
  expect(more.disabled, '用途读取失败不应阻止独立删除动作').toBe(false)
  await click(`更多操作 ${printer.name}`, host)
  expect(getByRole(document.body, 'menuitem', { name: `删除 ${printer.name}` })).toBeTruthy()
  expect(writes).toEqual([])
})


test('独立运费对账权限只读取账单和汇总，撤权后隐藏录单入口', async () => {
  useAuthStore.getState().updateUser({ roleId: 5, permissions: [P.LOGISTICS_FREIGHT_RECONCILE] })
  await draw(<FreightReconciliationPage />, '/logistics/freight-reconciliation')
  expect(reads).toContain('/logistics/freight/bills')
  expect(reads).toContain('/logistics/freight/settlements')
  expect(reads).not.toContain('/carriers/active')
  expect(host.textContent).toContain('合成承运商')
  expect((getByRole(host, 'button', { name: '录入账单' }) as HTMLButtonElement).disabled).toBe(false)
  await act(async () => authorize())
  expect(queryByRole(host, 'button', { name: '录入账单' })).toBeNull()
  expect(writes).toEqual([])
})
