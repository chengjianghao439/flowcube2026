// @vitest-environment jsdom
// Real report page/query dialog, selectors, QueryClient, client and KeepAlive.
// Strict synthetic GET fixtures; business writes and unlisted reads are rejected.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import Page from './replenishment'
import apiClient, { setApiClientBaseURL } from '@/api/client'
import { KeepAliveOutlet } from '@/components/layout/KeepAliveOutlet'
import { getWorkspaceListPath } from '@/lib/workspaceListNavigation'
import { disposeWorkspaceHistoryGuard } from '@/router/workspaceHistoryGuard'
import { HOME_TAB, useWorkspaceStore } from '@/store/workspaceStore'

vi.mock('@/hooks/usePermission', () => ({ usePermission: () => ({ can: () => true }) }))
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() } }))
vi.mock('@/components/finder', () => ({
  ProductFinder: ({ open, onConfirm, onClose }: { open: boolean; onConfirm: (r: { id: number; code: string; name: string }) => void; onClose: () => void }) =>
    open ? <div data-product-finder><button type="button" onClick={() => { onConfirm({ id: 42, code: 'P-SYN42', name: '合成选中商品' }); onClose() }}>确认选中合成商品</button></div> : null,
  CategoryFinder: ({ open, onConfirm, onClose }: { open: boolean; onConfirm: (c: { id: number; name: string }) => void; onClose: () => void }) =>
    open ? <div data-category-finder><button type="button" onClick={() => { onConfirm({ id: 5, name: '合成分类B' }); onClose() }}>确认选中合成分类</button></div> : null,
}))
vi.mock('@/router/routeRegistry', async original => ({
  ...await original<typeof import('@/router/routeRegistry')>(),
  resolveRouteComponent: (path: string) => path === '/procurement' ? Page : () => <p>合成旁页</p>,
}))
const listPath = '/procurement', listKey = 'replenishment', apiPath = '/api/inventory/replenishment'
const baseQueryParams = { mode: 'unified', page: '1', pageSize: '200' }
const applied = { product: '选择商品', warehouse: '全部仓库', category: '选择分类' }
const draft = { product: '合成选中商品 (P-SYN42)', warehouse: '合成仓B', category: '合成分类B' }
const warehouses = [{ id: 8, name: '合成仓A' }, { id: 9, name: '合成仓B' }]
const categories = [{ id: 5, name: '合成分类B', status: 1, children: [] }]
let host: HTMLDivElement, root: Root, query: QueryClient
let respondList: (url: URL) => Response | Promise<Response>
const requests: URL[] = [], unexpected: string[] = []
const oldAdapter = apiClient.defaults.adapter, oldEnv = apiClient.defaults.env
const transport = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
  const method = (typeof input === 'object' && 'method' in input ? input.method : init?.method) || 'GET'
  if (url.origin !== 'http://query-draft-06.fixture.invalid' || method !== 'GET' || ![apiPath, '/api/warehouses/active', '/api/categories/tree'].includes(url.pathname)) {
    unexpected.push(`${method} ${url.origin}${url.pathname}`); return response({ success: false, message: '禁止未声明请求' }, 403)
  }
  requests.push(url)
  if (url.pathname === apiPath) return respondList(url)
  if (url.pathname === '/api/warehouses/active') return response({ success: true, data: warehouses })
  return response({ success: true, data: categories })
})
function response(body: unknown, status = 200) { return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }) }
function row(revision = 1) { return { id: 'SYN'+revision, productId: 42, productCode: `R-SYN${revision}`, productName: `合成报表商品${revision}`, unit: '个', warehouseId: 9, warehouseName: '合成仓B', supplierId: null, onHand: 0, reserved: 0, available: 0, inTransit: 0, safetyStock: 6, reorderPoint: 1, targetStock: 6, suggestQty: 1, adu: 2.5, leadTimeDays: 4, suggestReorderPoint: 10, netRequirement: 1, confirmedDemand: 1, provisionalCoverage: 0, transferCandidates: [] } }
function listResponse(revision = 0) {
  const list = revision ? [row(revision)] : []
  return response({ success: true, data: { list, pagination: { page: 1, pageSize: 200, total: list.length } } })
}
function failure() { return response({ success: false, code: 'SYNTHETIC_READ_FAILURE', message: '合成查询失败' }, 503) }
function Harness({ revision }: { revision: number }) {
  const location = useLocation(), navigate = useNavigate()
  return <><output data-location>{location.pathname}{location.search}</output><output data-revision>{revision}</output>
    <button onClick={() => navigate('/warehouses')}>切到旁页</button><button onClick={() => navigate(getWorkspaceListPath(listPath))}>返回原列表</button><KeepAliveOutlet /></>
}
async function draw(revision = 0) { await act(async () => root.render(<QueryClientProvider client={query}><MemoryRouter initialEntries={[listPath]}><Harness revision={revision} /></MemoryRouter></QueryClientProvider>)) }
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!
function button(label: string, scope: ParentNode = host) {
  const found = [...scope.querySelectorAll<HTMLButtonElement>('button')].find(node => node.textContent?.trim() === label)
  expect(found, `缺少按钮 ${label}`).toBeTruthy(); return found!
}
async function click(label: string, scope: ParentNode = host) { await act(async () => button(label, scope).click()) }
const productTrigger = () => [...dialog().querySelectorAll('label')].find(node => node.firstElementChild?.textContent === '商品')!.querySelector<HTMLButtonElement>('button.fc-picker-trigger')!
function selected(label: string) { return [...dialog().querySelectorAll('label')].find(node => node.firstElementChild?.textContent === label)!.querySelector<HTMLButtonElement>('[role="combobox"]')! }
const categoryTrigger = () => [...dialog().querySelectorAll('label')].find(node => node.firstElementChild?.textContent === '分类（可选）')!.querySelector<HTMLButtonElement>('button.fc-picker-trigger')!
function fields() { return { product: productTrigger().textContent?.trim(), warehouse: selected('仓库').textContent, category: categoryTrigger().textContent?.trim() } }
async function pickProduct() {
  await act(async () => productTrigger().click())
  await click('确认选中合成商品', document.body)
}
async function selectCategory() {
  await act(async () => categoryTrigger().click())
  await click('确认选中合成分类', document.body)
}
async function settleDisclosure() { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) }) }
async function select(label: string, optionLabel: string) {
  await act(async () => selected(label).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(node => node.textContent === optionLabel)
  expect(option, `缺少选项 ${optionLabel}`).toBeTruthy(); await act(async () => option!.click()); await settleDisclosure()
}
async function edit() { await pickProduct(); await select('仓库', draft.warehouse); await selectCategory() }
async function wait(assertion: () => void) { await vi.waitFor(async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)) }); assertion() }) }
const listRequests = () => requests.filter(url => url.pathname === apiPath)
const path = () => host.querySelector('[data-location]')!.textContent!
const cache = () => query.getQueryCache().find({ queryKey: [listKey], exact: false })
async function ready() { await draw(); await wait(() => expect(cache()?.state.status).toBe('success')) }
async function openQuery() { await click('查询'); await wait(() => expect(fields()).toEqual(applied)) }
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); localStorage.clear(); requests.length = 0; unexpected.length = 0; transport.mockClear()
  useWorkspaceStore.setState({ tabs: [HOME_TAB], activeKey: HOME_TAB.key })
  setApiClientBaseURL('http://query-draft-06.fixture.invalid/api'); apiClient.defaults.adapter = 'fetch'; apiClient.defaults.env = { ...oldEnv, fetch: transport }
  vi.stubGlobal('fetch', transport); vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} }); Element.prototype.scrollIntoView = vi.fn()
  respondList = () => listResponse(); host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  query = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 60000, staleTime: Infinity }, mutations: { retry: false } } })
})
afterEach(async () => {
  await act(async () => root.unmount()); host.remove(); query.clear(); disposeWorkspaceHistoryGuard()
  apiClient.defaults.adapter = oldAdapter; apiClient.defaults.env = oldEnv; setApiClientBaseURL('/api')
  useWorkspaceStore.setState({ tabs: [HOME_TAB], activeKey: HOME_TAB.key }); vi.restoreAllMocks(); vi.unstubAllGlobals(); expect(unexpected).toEqual([])
})
test.each([200, 503])('REPLENISHMENT-Q01 首次读取以 %i 完成保留尚未应用草稿', async status => {
  let release!: (value: Response) => void; respondList = () => new Promise(resolve => { release = resolve })
  await draw(); await wait(() => expect(release).toBeTypeOf('function')); await openQuery(); await edit()
  const trigger = productTrigger(); await act(async () => trigger.focus()); expect(fields()).toEqual(draft)
  await act(async () => release(status === 200 ? listResponse() : failure()))
  await wait(() => expect(cache()?.state.status).toBe(status === 200 ? 'success' : 'error'))
  expect(fields()).toEqual(draft); expect(document.activeElement).toBe(trigger); expect(listRequests()).toHaveLength(1)
})
test('REPLENISHMENT-Q02 后台数据变化失败恢复不覆盖草稿或应用新筛选', async () => {
  await ready(); await openQuery(); await edit(); const trigger = productTrigger(); await act(async () => trigger.focus()); let revision = 0
  for (const status of [200, 503, 200]) {
    respondList = () => status === 200 ? listResponse(++revision) : failure()
    await act(async () => { await query.invalidateQueries({ queryKey: [listKey] }) })
    await wait(() => expect(cache()?.state.status).toBe(status === 200 ? 'success' : 'error'))
    expect(fields()).toEqual(draft); expect(document.activeElement).toBe(trigger)
    expect(Object.fromEntries(listRequests().at(-1)!.searchParams)).toEqual(baseQueryParams)
  }
})
test('REPLENISHMENT-Q03 父页重渲染保留未应用字段与焦点', async () => {
  await ready(); await openQuery(); await edit(); const before = listRequests().length; const trigger = productTrigger(); await act(async () => trigger.focus())
  await draw(1); expect(fields()).toEqual(draft); expect(document.activeElement).toBe(trigger); expect(listRequests()).toHaveLength(before)
})
test('REPLENISHMENT-Q04 真实工作区隐藏再恢复保留草稿与当前页面', async () => {
  await ready(); await openQuery(); await edit(); const original = path(), before = listRequests().length
  await click('切到旁页'); await wait(() => expect(document.querySelector('[role="dialog"]')).toBeNull())
  await click('返回原列表'); await wait(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull())
  expect(fields()).toEqual(draft); expect(path()).toBe(original); expect(listRequests()).toHaveLength(before)
})
test('REPLENISHMENT-Q05 取消重开载入已应用条件，reset仅改草稿并保持原默认', async () => {
  await ready(); await openQuery(); await edit(); const before = listRequests().length
  await click('取消', dialog()); await openQuery(); expect(fields()).toEqual(applied)
  await click('重置', dialog()); expect(fields()).toEqual(applied); expect(listRequests()).toHaveLength(before)
  await click('查询', dialog()); await act(async () => { await query.invalidateQueries({ queryKey: [listKey] }) })
  expect(Object.fromEntries(listRequests().at(-1)!.searchParams)).toEqual(baseQueryParams)
})
test('REPLENISHMENT-Q06 应用筛选、返回、重开和清空保留原本地查询合同', async () => {
  await ready(); await openQuery(); await edit(); await click('查询', dialog())
  await wait(() => expect(listRequests().at(-1)?.searchParams.get('productId')).toBe('42'))
  expect(Object.fromEntries(listRequests().at(-1)!.searchParams)).toEqual({ ...baseQueryParams, productId: '42', warehouseId: '9', categoryId: '5' })
  const original = path(), before = listRequests().length
  await click('切到旁页'); await click('返回原列表'); expect(path()).toBe(original); expect(listRequests()).toHaveLength(before)
  await click('查询'); await wait(() => expect(fields()).toEqual(draft)); await click('取消', dialog()); await click('清空')
  await act(async () => { await query.invalidateQueries({ queryKey: [listKey] }) })
  expect(Object.fromEntries(listRequests().at(-1)!.searchParams)).toEqual(baseQueryParams)
  await openQuery(); expect(fields()).toEqual(applied)
})
test('REPLENISHMENT-Q07 只读详情弹窗关闭后已应用筛选保留，无写请求', async () => {
  respondList = () => listResponse(1); await ready(); await openQuery(); await edit(); await click('查询', dialog())
  await wait(() => expect(listRequests().at(-1)?.searchParams.get('productId')).toBe('42'))
  const before = listRequests().length; await click('详情'); expect(dialog().textContent).toContain('合成报表商品1')
  const policy = dialog().querySelector('[aria-label="补货点参考"]')
  expect(policy?.textContent).toContain('安全库存6 个')
  expect(policy?.textContent).toContain('日均销量2.5 个')
  expect(policy?.textContent).toContain('采购提前期4 天')
  await click('关闭', dialog()); expect(listRequests()).toHaveLength(before); await click('查询'); await wait(() => expect(fields()).toEqual(draft))
})
test('REPLENISHMENT-Q08 展示他仓现货与他仓够调，全选自动跳过够调项但允许手动勾选', async () => {
  respondList = () => response({
    success: true,
    data: {
      list: [
        {
          ...row(1),
          id: '11-1',
          productId: 11,
          productCode: 'P-NEED',
          productName: '真缺货商品',
          warehouseId: 1,
          warehouseName: '仓库A',
          supplierId: 1,
          supplierName: '合成供应商',
          available: 1,
          onHand: 1,
          confirmedDemand: 10,
          grossDemand: 10,
          netRequirement: 9,
          suggestQty: 9,
          otherWarehouseAvailable: 3,
          otherWarehouseStock: [{ warehouseId: 2, warehouseName: '仓库B', available: 3, onHand: 3 }],
          coveredByOtherWarehouses: false,
        },
        {
          ...row(2),
          id: '10-1',
          productId: 10,
          productCode: 'P-CLEAR',
          productName: '售完即止商品',
          warehouseId: 1,
          warehouseName: '仓库A',
          supplierId: 1,
          supplierName: '合成供应商',
          available: 1,
          onHand: 1,
          confirmedDemand: 10,
          grossDemand: 10,
          netRequirement: 9,
          suggestQty: 9,
          otherWarehouseAvailable: 9,
          otherWarehouseStock: [
            { warehouseId: 3, warehouseName: '仓库C', available: 7, onHand: 7 },
            { warehouseId: 2, warehouseName: '仓库B', available: 2, onHand: 2 },
          ],
          coveredByOtherWarehouses: true,
        },
      ],
      pagination: { page: 1, pageSize: 200, total: 2 },
    },
  })
  await ready()
  expect(host.textContent).toContain('他仓 9')
  expect(host.textContent).toContain('他仓 3')
  expect(host.textContent).toContain('他仓够调')

  // 点击「全选」仅选中真缺货商品，跳过他仓够调项
  await click('全选')
  const needBox = host.querySelector<HTMLInputElement>('input[aria-label="选择 真缺货商品"]')!
  const clearBox = host.querySelector<HTMLInputElement>('input[aria-label="选择 售完即止商品"]')!
  expect(needBox.checked).toBe(true)
  expect(clearBox.checked).toBe(false)

  // 仍允许人工手动勾选他仓够调项
  await act(async () => clearBox.click())
  expect(clearBox.checked).toBe(true)

  // 打开详情可看到各他仓可用明细
  const detailBtns = [...host.querySelectorAll<HTMLButtonElement>('button')].filter(b => b.textContent?.trim() === '详情')
  await act(async () => detailBtns[1].click())
  expect(dialog().textContent).toContain('他仓可用现货')
  expect(dialog().textContent).toContain('仓库C：可用 7 个')
  expect(dialog().textContent).toContain('仓库B：可用 2 个')
  expect(dialog().textContent).toContain('全仓可用 10 个')
  await click('关闭', dialog())
})
