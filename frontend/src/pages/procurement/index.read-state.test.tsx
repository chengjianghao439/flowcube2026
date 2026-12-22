// @vitest-environment jsdom
// Real unified procurement-replenishment page, query cache and API transport; strict synthetic GET fixtures only.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import Page from './index'
import apiClient, { setApiClientBaseURL } from '@/api/client'
import { KeepAliveOutlet } from '@/components/layout/KeepAliveOutlet'
import { WorkspaceTabs } from '@/components/layout/WorkspaceTabs'
import { disposeWorkspaceHistoryGuard } from '@/router/workspaceHistoryGuard'
import { HOME_TAB, useWorkspaceStore } from '@/store/workspaceStore'

vi.mock('@/hooks/usePermission', () => ({ usePermission: () => ({ can: () => true }) }))
vi.mock('@/hooks/useWarehouses', () => ({ useWarehousesActive: () => ({ data: [{ id: 10, name: '合成仓A' }, { id: 11, name: '合成仓B' }] }) }))
vi.mock('@/hooks/useCategories', () => ({ useCategoryTree: () => ({ data: [] }) }))
vi.mock('@/components/finder', () => ({
  ProductFinder: ({ open, onConfirm, onClose }: { open: boolean; onConfirm: (r: { id: number; code: string; name: string }) => void; onClose: () => void }) =>
    open ? <div>
      <button type="button" onClick={() => { onConfirm({ id: 1, code: 'P-SYN-1', name: '合成商品1' }); onClose() }}>选商品1</button>
      <button type="button" onClick={() => { onConfirm({ id: 2, code: 'P-SYN-2', name: '合成商品2' }); onClose() }}>选商品2</button>
    </div> : null,
  CategoryFinder: () => null,
}))
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() } }))

const LIST_PATH = '/procurement'
const API_PATH = '/api/inventory/replenishment'
const EMPTY_TEXT = '暂无待补货商品'

vi.mock('@/router/routeRegistry', async original => ({
  ...await original<typeof import('@/router/routeRegistry')>(),
  resolveRouteComponent: (path: string) => path === LIST_PATH ? Page : () => <p>合成详情占位</p>,
}))

let host: HTMLDivElement, root: Root, query: QueryClient
let respond: (url: URL) => Response | Promise<Response>
const requests: URL[] = [], unexpected: string[] = []
const oldAdapter = apiClient.defaults.adapter, oldEnv = apiClient.defaults.env
const transport = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
  const method = (typeof input === 'object' && 'method' in input ? input.method : init?.method) || 'GET'
  if (method !== 'GET' || url.pathname !== API_PATH) {
    unexpected.push(`${method} ${url.pathname}`)
    return failure(403)
  }
  requests.push(url)
  return respond(url)
})

function row(id: number) {
  return {
    id: `${id}-10`,
    productId: id,
    productCode: `P-SYN-${id}`,
    productName: `合成商品${id}`,
    unit: '个',
    allowDecimalQty: false,
    articleNumber: null,
    spec: null,
    color: null,
    warehouseId: 10,
    warehouseName: '合成仓',
    supplierId: 9,
    supplierName: '合成供应商',
    onHand: 2,
    reserved: 0,
    available: 2,
    inTransit: 0,
    safetyStock: 10,
    reorderPoint: 15,
    targetStock: 25,
    confirmedDemand: 0,
    provisionalCoverage: 0,
    netRequirement: 30,
    suggestQty: 30,
    adu: 1.5,
    leadTimeDays: 5,
    suggestReorderPoint: 18,
    triggerSource: 'both' as const,
    replenishmentTriggered: true,
    forecastTriggered: true,
    replenishmentNetRequirement: 23,
    replenishmentSuggestQty: 23,
    forecastNetRequirement: 30,
    forecastSuggestQty: 30,
    transferCandidates: [],
  }
}

function batch(total: number) {
  const list = Array.from({ length: total }, (_, index) => row(index + 1))
  return new Response(JSON.stringify({ success: true, data: {
    list,
    pagination: { page: 1, pageSize: 500, total },
  } }), { status: 200, headers: { 'Content-Type': 'application/json' } })
}

function failure(status = 503) {
  return new Response(JSON.stringify({
    success: false,
    code: status === 403 ? 'WAREHOUSE_SCOPE_DENIED' : 'SYNTHETIC_READ_FAILURE',
    message: status === 403 ? '当前列表范围拒绝' : '合成列表读取中断',
  }), { status, headers: { 'Content-Type': 'application/json' } })
}

function Harness() {
  const location = useLocation()
  return <><output data-location>{location.pathname}{location.search}</output><WorkspaceTabs /><KeepAliveOutlet /></>
}

function button(label: string, scope: ParentNode = document.body) {
  return [...scope.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.trim() === label)
}
async function click(label: string, scope: ParentNode = document.body) {
  const target = button(label, scope); expect(!!target, `button ${label}`).toBe(true)
  await act(async () => target!.click())
}
async function change(element: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(element, value)
    element.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const cache = () => query.getQueryCache().find({ queryKey: ['replenishment'], exact: false })
async function wait(assertion: () => void) {
  await vi.waitFor(async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)) }); assertion() })
}
async function mount() {
  await act(async () => root.render(<QueryClientProvider client={query}><MemoryRouter initialEntries={[LIST_PATH]}><Harness /></MemoryRouter></QueryClientProvider>))
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  localStorage.clear(); requests.length = 0; unexpected.length = 0; transport.mockClear()
  useWorkspaceStore.setState({ tabs: [HOME_TAB], activeKey: HOME_TAB.key })
  setApiClientBaseURL('http://plan.fixture.invalid/api')
  apiClient.defaults.adapter = 'fetch'; apiClient.defaults.env = { ...oldEnv, fetch: transport }
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  Element.prototype.scrollIntoView = vi.fn()
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  query = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0, staleTime: Infinity } } })
})

afterEach(async () => {
  await act(async () => root.unmount()); host.remove(); query.clear(); disposeWorkspaceHistoryGuard()
  apiClient.defaults.adapter = oldAdapter; apiClient.defaults.env = oldEnv; setApiClientBaseURL('/api')
  useWorkspaceStore.setState({ tabs: [HOME_TAB], activeKey: HOME_TAB.key }); vi.restoreAllMocks(); vi.unstubAllGlobals()
  expect(unexpected).toEqual([])
})

test('PROC-R01 首次读取失败明确提示并可重试，不误显示空态', async () => {
  respond = () => failure(); await mount(); await wait(() => expect(cache()?.state.status).toBe('error'))
  const text = host.textContent || ''
  expect(!!button('重试')).toBe(true); expect(text.includes(EMPTY_TEXT)).toBe(false)
})

test('PROC-R02 刷新遇到 403 立即隐藏旧数据并显示无权限提示', async () => {
  respond = () => batch(1); await mount(); await wait(() => expect(cache()?.state.status).toBe('success'))
  expect(host.textContent).toContain('合成商品1')
  respond = () => failure(403)
  await act(async () => { await query.invalidateQueries({ queryKey: ['replenishment'] }) })
  await wait(() => expect(cache()?.state.status).toBe('error'))
  expect(host.textContent?.includes('合成商品1')).toBe(false)
  expect(host.querySelector('tbody tr')).toBeNull()
})

test('PROC-R03 正常空结果保留空状态且不显示重试', async () => {
  respond = () => batch(0); await mount(); await wait(() => expect(cache()?.state.status).toBe('success'))
  expect(host.textContent?.includes(EMPTY_TEXT)).toBe(true); expect(!!button('重试')).toBe(false)
})

test('PROC-R04 重试沿用已应用条件，不被弹窗内未应用草稿污染', async () => {
  respond = () => failure(); await mount(); await wait(() => expect(cache()?.state.status).toBe('error'))
  await click('查询')
  const dialog = document.querySelector('[role="dialog"]')!
  await click('选择商品', dialog); await click('选商品1', document.body)
  await click('查询', dialog)
  await wait(() => expect(requests.at(-1)?.searchParams.get('productId')).toBe('1'))
  await click('查询')
  const dialog2 = document.querySelector('[role="dialog"]')!
  await click('合成商品1 (P-SYN-1)', dialog2); await click('选商品2', document.body)
  await act(async () => { await query.invalidateQueries({ queryKey: ['replenishment'] }) })
  expect(requests.at(-1)?.searchParams.get('productId')).toBe('1')
  expect(dialog2.textContent).toContain('合成商品2 (P-SYN-2)')
  await click('取消', dialog2)
  respond = () => batch(1); await click('重试')
  await wait(() => expect(host.textContent).toContain('合成商品1'))
  expect(requests.at(-1)?.searchParams.get('productId')).toBe('1')
})

test('PROC-R05 精简表格展示现货/需求/未到货/补货点/建议补货，支持行内微调采购量自动勾选', async () => {
  respond = () => batch(1); await mount(); await wait(() => expect(cache()?.state.status).toBe('success'))
  const qtyInput = host.querySelector<HTMLInputElement>('input[aria-label="合成商品1 建议补货"]')!
  expect(qtyInput.value).toBe('30')
  await change(qtyInput, '45')
  const checkbox = host.querySelector<HTMLInputElement>('input[aria-label="选择 合成商品1"]')!
  expect(checkbox.checked).toBe(true)
  expect(button('生成采购单草稿（已选 1 项）')).toBeTruthy()
})

test('PROC-R06 无默认供应商跳转商品档案、纯水位需求显示破折号且支持表头排序', async () => {
  respond = () => new Response(JSON.stringify({
    success: true,
    data: {
      list: [
        { ...row(1), supplierId: null, supplierName: null, available: 6, grossDemand: 0, confirmedDemand: 0, triggerSource: 'replenishment', targetStock: 60, suggestQty: 54 },
        { ...row(2), available: 20, grossDemand: 80, suggestQty: 60 },
      ],
      pagination: { page: 1, pageSize: 200, total: 2 },
    },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  await mount()
  await wait(() => expect(cache()?.state.status).toBe('success'))
  // 纯水位需求为 0 显示 — 且带目标库存提示
  const dash = host.querySelector<HTMLElement>('span[title="按目标库存 60 补齐"]')
  expect(dash?.textContent).toBe('—')
  // 点击现货表头排序（首次升序，二次降序）
  const sortAvail = host.querySelector<HTMLButtonElement>('button[aria-label="按现货排序"]')!
  await act(async () => sortAvail.click())
  await act(async () => sortAvail.click())
  const firstRowText = host.querySelector('tbody tr')?.textContent || ''
  expect(firstRowText).toContain('合成商品2')
  // 点击未设默认供应商直达商品档案
  await click('未设默认供应商', host)
  expect(host.querySelector('[data-location]')?.textContent).toBe('/products/1')
})

test('PROC-R07 超过 5000 条取数上限时明确提示截断并建议缩小范围', async () => {
  respond = (url) => {
    const page = Number(url.searchParams.get('page') || 1)
    const pageSize = Number(url.searchParams.get('pageSize') || 200)
    const from = (page - 1) * pageSize
    const count = Math.max(0, Math.min(pageSize, 5001 - from))
    return new Response(JSON.stringify({
      success: true,
      data: {
        list: Array.from({ length: count }, (_, idx) => row(from + idx + 1)),
        pagination: { page, pageSize, total: 5001 },
      },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  await mount()
  await wait(() => expect(cache()?.state.status).toBe('success'))
  expect(requests).toHaveLength(25)
  expect(host.querySelector('[role="status"]')?.textContent).toContain('5,000 / 共 5,001 项')
}, 20000)
