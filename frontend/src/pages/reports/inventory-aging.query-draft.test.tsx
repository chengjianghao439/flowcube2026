// @vitest-environment jsdom
// Real report page/query dialog, selectors, QueryClient, client and KeepAlive.
// Strict synthetic GET fixtures; business writes and unlisted reads are rejected.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import Page from './inventory-aging'
import apiClient, { setApiClientBaseURL } from '@/api/client'
import { KeepAliveOutlet } from '@/components/layout/KeepAliveOutlet'
import { getWorkspaceListPath } from '@/lib/workspaceListNavigation'
import { disposeWorkspaceHistoryGuard } from '@/router/workspaceHistoryGuard'
import { HOME_TAB, useWorkspaceStore } from '@/store/workspaceStore'

vi.mock('@/hooks/usePermission', () => ({ usePermission: () => ({ can: () => true }) }))
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() } }))
vi.mock('@/router/routeRegistry', async original => ({
  ...await original<typeof import('@/router/routeRegistry')>(),
  resolveRouteComponent: (path: string) => path === '/reports/inventory-aging' ? Page : () => <p>合成旁页</p>,
}))
const listPath = '/reports/inventory-aging', listKey = 'inventory-aging', apiPath = '/api/inventory/aging'
const applied = { keyword: '', warehouse: '全部仓库', staleDays: '90 天' }
const draft = { keyword: '未应用存放查询', warehouse: '合成仓B', staleDays: '120 天' }
const warehouses = [{ id: 8, name: '合成仓A' }, { id: 9, name: '合成仓B' }]
const longWarehouseName = '合成仓库-GL96d92411'

let host: HTMLDivElement, root: Root, query: QueryClient
let respondList: (url: URL) => Response | Promise<Response>
const requests: URL[] = [], unexpected: string[] = []
const oldAdapter = apiClient.defaults.adapter, oldEnv = apiClient.defaults.env
const transport = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
  const method = (typeof input === 'object' && 'method' in input ? input.method : init?.method) || 'GET'
  if (url.origin !== 'http://query-draft-06.fixture.invalid' || method !== 'GET' || ![apiPath, '/api/warehouses/active'].includes(url.pathname)) {
    unexpected.push(`${method} ${url.origin}${url.pathname}`); return response({ success: false, message: '禁止未声明请求' }, 403)
  }
  requests.push(url)
  if (url.pathname === apiPath) return respondList(url)
  return response({ success: true, data: warehouses })
})
function response(body: unknown, status = 200) { return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }) }
function row(revision = 1, warehouseName = '合成仓B') { return { id: 'SYN'+revision, productId: 42, productCode: `R-SYN${revision}`, productName: `合成报表商品${revision}`, unit: '个', warehouseId: 9, warehouseName, qty0_30: 1, qty30_60: 0, qty60_90: 0, qty90p: 0, totalQty: 1, totalValue: 1, avgAgeDays: 10, maxAgeDays: 10, lastOutboundAt: null, daysSinceOutbound: null, isStale: false } }
function listResponse(revision = 0, warehouseName?: string) {
  const list = revision ? [row(revision, warehouseName)] : []
  return response({ success: true, data: { list, pagination: { page: 1, pageSize: 200, total: list.length }, buckets: [], staleDays: 90 } })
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
const keyword = () => dialog().querySelector<HTMLInputElement>('input[placeholder="请输入关键字…"]')!
function selected(label: string) { return [...dialog().querySelectorAll('label')].find(node => node.firstElementChild?.textContent === label)!.querySelector<HTMLButtonElement>('[role="combobox"]')! }
function fields() { return { keyword: keyword().value, warehouse: selected('仓库').textContent, staleDays: selected('滞销阈值').textContent } }
async function type(input: HTMLInputElement, value: string) { await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })) }) }
async function settleDisclosure() { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) }) }
async function select(label: string, optionLabel: string) {
  await act(async () => selected(label).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(node => node.textContent === optionLabel)
  expect(option, `缺少选项 ${optionLabel}`).toBeTruthy(); await act(async () => option!.click()); await settleDisclosure()
}
async function edit() { await type(keyword(), draft.keyword); await select('仓库', draft.warehouse); await select('滞销阈值', draft.staleDays) }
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
test('存放明细保留长仓名原文及足够的默认列宽', async () => {
  respondList = () => listResponse(1, longWarehouseName)
  await ready()
  const table = host.querySelector('table')!
  const cell = table.querySelector<HTMLTableCellElement>('tbody td[data-column-key="warehouseName"]')!
  expect(cell.textContent).toBe(longWarehouseName)
  const column = table.querySelectorAll('col')[cell.cellIndex]
  expect(Number.parseFloat(column.style.width)).toBeGreaterThanOrEqual(132)
})
test.each([200, 503])('AGING-Q01 首次读取以 %i 完成保留尚未应用草稿', async status => {
  let release!: (value: Response) => void; respondList = () => new Promise(resolve => { release = resolve })
  await draw(); await wait(() => expect(release).toBeTypeOf('function')); await openQuery(); await edit()
  const input = keyword(); await act(async () => input.focus()); expect(fields()).toEqual(draft)
  await act(async () => release(status === 200 ? listResponse() : failure()))
  await wait(() => expect(cache()?.state.status).toBe(status === 200 ? 'success' : 'error'))
  expect(fields()).toEqual(draft); expect(document.activeElement).toBe(input); expect(listRequests()).toHaveLength(1)
})
test('AGING-Q02 后台数据变化失败恢复不覆盖草稿或应用新筛选', async () => {
  await ready(); await openQuery(); await edit(); const input = keyword(); await act(async () => input.focus()); let revision = 0
  for (const status of [200, 503, 200]) {
    respondList = () => status === 200 ? listResponse(++revision) : failure()
    await act(async () => { await query.invalidateQueries({ queryKey: [listKey] }) })
    await wait(() => expect(cache()?.state.status).toBe(status === 200 ? 'success' : 'error'))
    expect(fields()).toEqual(draft); expect(document.activeElement).toBe(input)
    expect(Object.fromEntries(listRequests().at(-1)!.searchParams)).toEqual({ staleDays: '90', page: '1', pageSize: '500', readMode: 'snapshot' })
  }
})
test('AGING-Q03 父页重渲染保留未应用字段与焦点', async () => {
  await ready(); await openQuery(); await edit(); const before = listRequests().length; const input = keyword(); await act(async () => input.focus())
  await draw(1); expect(fields()).toEqual(draft); expect(document.activeElement).toBe(input); expect(listRequests()).toHaveLength(before)
})
test('AGING-Q04 真实工作区隐藏再恢复保留草稿与当前页面', async () => {
  await ready(); await openQuery(); await edit(); const original = path(), before = listRequests().length
  await click('切到旁页'); await wait(() => expect(document.querySelector('[role="dialog"]')).toBeNull())
  await click('返回原列表'); await wait(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull())
  expect(fields()).toEqual(draft); expect(path()).toBe(original); expect(listRequests()).toHaveLength(before)
})
test('AGING-Q05 取消重开载入已应用条件，reset仅改草稿并保持原默认', async () => {
  await ready(); await openQuery(); await edit(); const before = listRequests().length
  await click('取消', dialog()); await openQuery(); expect(fields()).toEqual(applied)
  await click('重置', dialog()); expect(fields()).toEqual(applied); expect(listRequests()).toHaveLength(before)
  await click('查询', dialog()); await act(async () => { await query.invalidateQueries({ queryKey: [listKey] }) })
  expect(Object.fromEntries(listRequests().at(-1)!.searchParams)).toEqual({ staleDays: '90', page: '1', pageSize: '500', readMode: 'snapshot' })
})
test('AGING-Q06 应用筛选、返回、重开和清空保留原本地查询合同', async () => {
  await ready(); await openQuery(); await edit(); await click('查询', dialog())
  await wait(() => expect(listRequests().at(-1)?.searchParams.get('keyword')).toBe(draft.keyword))
  expect(Object.fromEntries(listRequests().at(-1)!.searchParams)).toEqual({ keyword: draft.keyword, warehouseId: '9', staleDays: '120', page: '1', pageSize: '500', readMode: 'snapshot' })
  const original = path(), before = listRequests().length
  await click('切到旁页'); await click('返回原列表'); expect(path()).toBe(original); expect(listRequests()).toHaveLength(before)
  await click('查询'); await wait(() => expect(fields()).toEqual(draft)); await click('取消', dialog()); await click('清空')
  await act(async () => { await query.invalidateQueries({ queryKey: [listKey] }) })
  expect(Object.fromEntries(listRequests().at(-1)!.searchParams)).toEqual({ staleDays: '90', page: '1', pageSize: '500', readMode: 'snapshot' })
  await openQuery(); expect(fields()).toEqual(applied)
})
test('AGING-Q07 回车应用当前全部草稿', async () => {
  await ready(); await openQuery(); await edit(); await act(async () => keyword().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
  await wait(() => expect(listRequests().at(-1)?.searchParams.get('keyword')).toBe(draft.keyword))
  expect(document.querySelector('[role="dialog"]')).toBeNull(); expect(Object.fromEntries(listRequests().at(-1)!.searchParams)).toEqual({ keyword: draft.keyword, warehouseId: '9', staleDays: '120', page: '1', pageSize: '500', readMode: 'snapshot' })
})

test('明确从未出库的记录也进入滞销口径，库龄单独从本仓起算', async () => {
  const list = [
    { ...row(1), isStale: true },
    { ...row(2), isStale: true, lastOutboundAt: '2026-08-10T16:00:00.000Z', daysSinceOutbound: 91 },
    { ...row(3), isStale: false, lastOutboundAt: '2026-08-11T16:00:00.000Z', daysSinceOutbound: 90 },
  ]
  respondList = () => response({ success: true, data: {
    list, pagination: { page: 1, pageSize: 200, total: 3 },
    buckets: [{ bucket: '90+', skuCount: 1, totalQty: 1, totalValue: 1 }], staleDays: 90,
  } })
  await ready()
  expect(document.body.textContent).toContain('从未出库的库存纳入滞销')
  expect(document.body.textContent).toContain('自入库本仓起算')
  const outbound = [...host.querySelectorAll('tbody tr')].map(tr => [
    tr.querySelector('td[data-column-key="lastOutboundAt"]')?.textContent,
    tr.querySelector('td[data-column-key="isStale"]')?.textContent,
  ])
  expect(outbound).toEqual([
    ['—', '从未出库'],
    ['2026-08-11 00:00', '91 天未出库'],
    ['2026-08-12 00:00', '正常'],
  ])
  expect(host.textContent).not.toContain('（积压）')
})

test('存放时长各档使用实际单位和不重叠的天数，未计成本带来源说明', async () => {
  const buckets = [
    { bucket: '0-30', skuCount: 3, totalQty: null, totalValue: 84, unitTotals: [
      { skuCount: 1, unit: '米', totalQty: 28.5 },
      { skuCount: 1, unit: '箱', totalQty: 4 },
      { skuCount: 1, unit: '只', totalQty: 120 },
    ] },
    { bucket: '30-60', skuCount: 1, totalQty: 12, totalValue: 0, zeroCostSkuCount: 1, unitTotals: [{ unit: '盒', skuCount: 1, totalQty: 12 }] },
    { bucket: '60-90', skuCount: 1, totalQty: null, totalValue: 0, unitTotals: [{ unit: null, skuCount: 1, totalQty: null }] },
    { bucket: '90+', skuCount: 1, totalQty: 10, totalValue: 10 },
  ]
  const list = [{ ...row(1), totalValue: 0, unitCost: 0, unitCostSource: 'zero_fallback' }, { ...row(2), unit: null }]
  respondList = () => response({ success: true, data: {
    list, pagination: { page: 1, pageSize: 500, total: list.length }, buckets, staleDays: 90, asOfDate: '2026-12-30',
  } })
  await ready()
  const strip = host.querySelector('dl')!
  expect([...strip.querySelectorAll('dt')].map(dt => dt.textContent)).toEqual(['0–29 天', '30–59 天', '60–89 天', '90 天及以上'])
  expect(strip.textContent).not.toContain('件')
  const cells = strip.querySelectorAll('dd')
  for (const value of ['28.5 米', '4 箱', '120 只']) expect(cells[0].textContent).toContain(value)
  expect(cells[1].textContent).toContain('12 盒')
  expect(cells[1].textContent).toContain('1 个按 0 估值')
  expect(cells[2].textContent).toContain('单位待核')
  expect(cells[3].textContent).toContain('单位待核')
  expect(host.querySelector('td[data-column-key="totalQty"]')?.textContent).toContain('1 个')
  expect(host.querySelectorAll('td[data-column-key="totalQty"]')[1]?.textContent).toContain('单位待核')
  expect(host.querySelector('td[data-column-key="qty30_60"]')?.textContent).toBe('—')
  expect(host.textContent).toContain('2026-12-30')
  const trigger = host.querySelector<HTMLButtonElement>('[aria-label="查看合成报表商品1的当前估值来源"]')
  expect(trigger?.textContent).toBe('¥0.00')
  await act(async () => trigger!.click())
  expect(document.body.textContent).toContain('当前按0估值')
  await click('切到旁页')
  expect(document.body.textContent).not.toContain('当前按0估值')
})

test('权限收回时清除原明细，不能继续展示上次读到的库存', async () => {
  respondList = () => listResponse(4)
  await ready()
  expect(host.textContent).toContain('合成报表商品4')
  respondList = () => response({ success: false, message: '仓库范围已变更' }, 403)
  await act(async () => { await query.invalidateQueries({ queryKey: [listKey] }) })
  await wait(() => expect(cache()?.state.status).toBe('error'))
  expect(host.textContent).not.toContain('合成报表商品4')
  expect(host.textContent).toContain('存放明细加载失败')
})

test('跨批超限保留全量估值，明示明细范围，表格避免挂载五千行', async () => {
  respondList = url => {
    const page = Number(url.searchParams.get('page'))
    const list = Array.from({ length: 500 }, (_, i) => row((page - 1) * 500 + i + 1))
    const buckets = [{ bucket: '0-30', skuCount: 5203, totalQty: 5203, totalValue: 5203, unitTotals: [{ unit: '米', skuCount: 5203, totalQty: 5203 }] }]
    return response({ success: true, data: {
      list, pagination: { page, pageSize: 500, total: 5203 }, buckets, staleDays: 90, snapshotId: 'same-set',
    } })
  }
  await ready()
  expect(listRequests()).toHaveLength(10)
  expect(host.textContent?.replaceAll(',', '')).toContain('已加载 5000 / 共 5203')
  expect(host.querySelector('dl')?.textContent?.replaceAll(',', '')).toContain('5203 米')
  expect(host.querySelectorAll('tbody tr').length).toBeLessThan(100)
}, 15000)

test('单位统计缺行时不显示残缺小计，多单位按需展开并能关闭', async () => {
  const unitTotals = ['盒', '包', '米', '筒', '只'].map((unit, i) => ({ unit, skuCount: 1, totalQty: 100 + i }))
  const buckets = [
    { bucket: '0-30', skuCount: 5, totalQty: null, totalValue: 10, unitTotals },
    { bucket: '30-60', skuCount: 6, totalQty: null, totalValue: 20, unitTotals },
  ]
  respondList = () => response({ success: true, data: {
    list: [row(1)], pagination: { page: 1, pageSize: 500, total: 1 }, buckets, staleDays: 90,
  } })
  await ready()
  expect(host.querySelectorAll('dd')[1].textContent).toContain('单位待核')
  expect(host.textContent).not.toContain('104 只')
  await click('分单位查看（5 项）')
  expect(document.body.textContent).toContain('100 盒')
  expect(document.body.textContent).toContain('104 只')
  await click('切到旁页')
  expect(document.body.textContent).not.toContain('104 只')
})
