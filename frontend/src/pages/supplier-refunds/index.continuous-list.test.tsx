// @vitest-environment jsdom
// Actual page, API, query cache, collector, virtual table, focus and detail dialogs.
// Only synthetic GET responses and deterministic DOM geometry; no business writes.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import Page from './index'
import api, { getApiClientBaseURL, setApiClientBaseURL } from '@/api/client'
import { useAuthStore } from '@/store/authStore'
import { useCompanyStore } from '@/store/companyStore'
import { HOME_TAB, useWorkspaceStore } from '@/store/workspaceStore'
import { TabPathContext } from '@/components/layout/TabPathContext'
import KeepAliveSection from '@/components/shared/KeepAliveSection'

vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), warning: vi.fn(), success: vi.fn() } }))
const spec = { path: '/supplier-refunds', api: '/api/supplier-refunds', key: 'supplier-refunds', code: 'SRF-SYN-', title: '供应商退款', backfill: false }
let host: HTMLDivElement, root: Root, cache: QueryClient
let total = 1, failedPage = 0, driftPage = 0
let mixedStagePage = 0
let detailFailure = 0
let pendingDetail: Promise<Response> | null = null
let pendingSecond: Promise<Response> | null = null, pendingFirst: Promise<Response> | null = null
const requestSignals: (AbortSignal | undefined)[] = []
const requests: { url: URL; company: string | null; auth: string | null }[] = [], unexpected: string[] = []
const oldAdapter = api.defaults.adapter, oldEnv = api.defaults.env, oldBase = getApiClientBaseURL()
const oldScrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
const oldScrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo')
function row(id: number) { return { id, refund_no: `SRF-SYN-${id}`, purchase_return_id: 11, purchase_order_id: 10, payment_record_id: 31, supplier_id: 4, supplier_name: '合成供应商', warehouse_id: 8, warehouse_name: '合成仓库', purchase_return_no: 'PR-SYN', purchase_order_no: 'PO-SYN', income_account_id: 42, amount: '100.0000', refund_date: '2026-09-30', status: 2, created_by: 9, source_fingerprint: 'synthetic-original-source', fund_transaction_id: null, voucher_id: null, voucher_generate_error: null, allocations: [{ entry_id: 21, receipt_id: null, amount: '100.0000', budget_state: 'confirmed' }] } }
function response(data: unknown, status = 200) {
  return new Response(JSON.stringify(status === 200 ? { success: true, data } : { success: false, code: 'SYNTHETIC_LIST_READ_FAILURE', message: '合成连续读取失败' }), { status, headers: { 'Content-Type': 'application/json' } })
}
const transport = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
  const method = (typeof input === 'object' && 'method' in input ? input.method : init?.method) || 'GET'
  if (method !== 'GET') { unexpected.push(`${method} ${url.pathname}`); throw Error('分页回归禁止业务写入') }
  if (url.pathname === spec.api) {
    const headers = typeof input === 'object' && 'headers' in input ? input.headers : new Headers(init?.headers)
    requests.push({ url, company: headers.get('X-Company-Id'), auth: headers.get('Authorization') })
    requestSignals.push(typeof input === 'object' && 'signal' in input ? input.signal : init?.signal ?? undefined)
    const rawPage = url.searchParams.get('page') ?? '1', rawSize = url.searchParams.get('pageSize') ?? '20'
    // Match actual service: backfills clamps to 200; supplier refunds validates and rejects >200.
    const page = spec.backfill ? Math.max(Number(rawPage) || 1, 1) : Number(rawPage)
    const pageSize = spec.backfill ? Math.min(Math.max(Number(rawSize) || 20, 1), 200) : Number(rawSize)
    if (!spec.backfill && (!/^[1-9]\d*$/.test(rawPage) || !/^[1-9]\d*$/.test(rawSize) || !Number.isSafeInteger(page) || !Number.isSafeInteger(pageSize) || pageSize > 200 || !Number.isSafeInteger((page - 1) * pageSize))) return response(null, 400)
    if (page === 1 && pendingFirst) return pendingFirst
    if (page === failedPage) return response(null, 503)
    if (page === 2 && pendingSecond) return pendingSecond
    const from = (page - 1) * pageSize
    // 合成首 5000 单均待收，其后均已收。只有显式全范围筛选才走带阶段的请求。
    const stage = url.searchParams.get('status')
    if (stage) {
      const matches = stage === '3' ? Math.max(0, total - 5000) : stage === '2' ? Math.min(5000, total) : 0
      const first = stage === '3' ? 5001 : 1
      const list = Array.from({ length: Math.max(0, Math.min(pageSize, matches - from)) }, (_, i) => ({
        ...row(first + from + i), status: page === mixedStagePage && i === 0 ? 2 : Number(stage),
      }))
      return response({ list, page, pageSize, total: matches })
    }
    const list = Array.from({ length: Math.max(0, Math.min(pageSize, total - from)) }, (_, i) => row(from + i + 1))
    const count = page === driftPage ? total + 1 : total
    return response(spec.backfill
      ? { list, pagination: { page, pageSize, total: count }, summary: { total: count, pending: 0, pendingExecution: 0, voucherPending: 0 } }
      : { list, page, pageSize, total: count })
  }
  if (url.pathname === '/api/finance/accounts/active') return response([{ id: 42, name: '合成原收入账户' }])
  if (url.pathname === '/api/warehouses/active') return response([{ id: 8, name: '合成仓库' }])
  const detail = new RegExp(`^${spec.api}/([1-9][0-9]*)$`).exec(url.pathname)
  if (detail) {
    if (pendingDetail) return pendingDetail
    const id = Number(detail[1])
    return detailFailure ? response(null, detailFailure) : response({ ...row(id), status: id > 5000 ? 3 : 2 })
  }
  unexpected.push(`${method} ${url.pathname}`)
  throw Error(`分页回归禁止未声明端点：${url.pathname}`)
})
const query = () => cache.getQueryCache().findAll({ queryKey: [spec.key], type: 'active' }).find(q => !q.queryKey.includes('detail'))!
const data = () => query().state.data as { list: { id: number }[]; pagination?: { total: number }; total?: number; truncated?: boolean } | undefined
const flush = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) }) }
async function wait(check: () => void) {
  for (let attempt = 0; attempt < 100; attempt++) {
    await flush()
    try { check(); return } catch (error) { if (attempt === 99) throw error }
  }
}
const button = (text: string, scope: ParentNode = host) => [...scope.querySelectorAll<HTMLButtonElement>('button')].find(node => node.textContent?.trim() === text)
async function click(text: string, scope: ParentNode = host) {
  const node = button(text, scope); expect(node, text).toBeTruthy()
  await act(async () => node!.click()); await flush()
}
async function draw(active = true, path = spec.path) {
  await act(async () => root.render(<QueryClientProvider client={cache}><MemoryRouter initialEntries={[path]}>
    <TabPathContext.Provider value={path}><KeepAliveSection active={active}><div data-workspace-scroll><Page /></div></KeepAliveSection></TabPathContext.Provider>
  </MemoryRouter></QueryClientProvider>)); await flush()
}
async function loaded() { await wait(() => expect(query()?.state.status).toBe('success')) }
const code = (id: number) => `${spec.code}${id}`
const actualRows = () => host.querySelectorAll('tbody tr:not([aria-hidden])')
function findRow(id: number) { return [...actualRows()].find(node => node.textContent?.includes(code(id)))! }
function detailTrigger(id: number) { return button(spec.backfill ? '详情' : code(id), findRow(id))! }
async function chooseBizType(label: string) {
  const trigger = host.querySelectorAll<HTMLElement>('[role="combobox"]')[1]
  await act(async () => trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
  await flush()
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(node => node.textContent === label)!
  expect(option).toBeTruthy()
  await act(async () => option.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
  await flush()
}

beforeEach(() => {
  mixedStagePage = detailFailure = 0
  pendingDetail = null
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  localStorage.clear(); total = 1; failedPage = 0; driftPage = 0; pendingSecond = null; pendingFirst = null; requestSignals.length = 0; requests.length = 0; unexpected.length = 0
  setApiClientBaseURL('http://finance-pages.test/api'); useCompanyStore.setState({ companyId: 1 })
  useAuthStore.getState().login('paging-fixture', null, { id: 10, username: 'fixture', realName: '合成人员', roleId: 2, roleName: 'fixture', permissions: ['finance.period.backfill.approve', 'supplier.refund.view', 'supplier.refund.receive', 'purchase.order.view', 'return.order.view', 'payment.view', 'finance.account.view'] })
  useWorkspaceStore.setState({ tabs: [HOME_TAB, { key: spec.path, path: spec.path, title: spec.title, closable: true }], activeKey: spec.path })
  api.defaults.adapter = 'fetch'; api.defaults.env = { ...oldEnv, fetch: transport }
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, writable: true, value: vi.fn() })
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, writable: true, value: vi.fn() })
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) { return this.matches('[data-workspace-scroll]') ? 480 : this.tagName === 'TR' ? 48 : 0 })
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(800)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const scroll = this.closest<HTMLElement>('[data-workspace-scroll]'), height = this.matches('[data-workspace-scroll]') ? 480 : this.tagName === 'TR' ? 48 : 0
    const top = this === scroll ? 0 : -(scroll?.scrollTop || 0)
    return { height, width: 800, top, left: 0, bottom: top + height, right: 800, x: 0, y: top, toJSON() {} }
  })
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  cache = new QueryClient({ defaultOptions: { queries: { retry: false } } })
})
afterEach(async () => {
  await act(async () => root.unmount()); cache.clear(); host.remove()
  api.defaults.adapter = oldAdapter; api.defaults.env = oldEnv; setApiClientBaseURL(oldBase)
  useAuthStore.setState({ user: null, token: null }); useWorkspaceStore.setState({ tabs: [HOME_TAB], activeKey: HOME_TAB.key }); localStorage.clear()
  if (oldScrollIntoView) Object.defineProperty(Element.prototype, 'scrollIntoView', oldScrollIntoView); else Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  if (oldScrollTo) Object.defineProperty(HTMLElement.prototype, 'scrollTo', oldScrollTo); else Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo')
  vi.restoreAllMocks(); vi.unstubAllGlobals()
  expect(unexpected).toEqual([])
})

test('201条通过真实API自动200批取齐，不提供可见分页，末批身份/账套保持', async () => {
  total = 201; await draw(); await loaded()
  expect(data()?.list).toHaveLength(201)
  expect(requests.map(r => [Number(r.url.searchParams.get('page')), Number(r.url.searchParams.get('pageSize'))])).toEqual([[1, 200], [2, 200]])
  expect(button('上一页')).toBeUndefined(); expect(button('下一页')).toBeUndefined()
  expect(host.textContent).not.toMatch(/第\s*\d+\s*\/\s*\d+\s*页/)
  expect(requests.every(r => r.auth === 'Bearer paging-fixture')).toBe(true)
  if (spec.backfill) expect(requests.every(r => r.company === '1')).toBe(true)
})

test.each([5000, 5001])('%i匹配最多读取5000，真实collector标记与页面数量一致', async count => {
  total = count; await draw(); await loaded()
  expect(data()?.list).toHaveLength(5000)
  expect(requests).toHaveLength(25)
  expect(requests.every(r => Number(r.url.searchParams.get('pageSize')) === 200)).toBe(true)
  expect(data()?.truncated).toBe(count === 5001)
  const text = host.textContent!.replace(/[,\s]/g, '')
  if (count === 5001) {
    expect(text).toContain('已加载5000'); expect(text).toContain('共5001'); expect(text).toContain('状态筛选仅覆盖已加载记录')
    await click('已收退款')
    expect(host.textContent).toContain('已加载记录中有 0 单符合所选状态')
    expect(host.textContent).not.toContain('共 0 单')
  } else {
    expect(text).toContain('共5000')
    await click('已收退款')
    expect(host.textContent).toContain('共 0 单')
  }
  expect(requests).toHaveLength(25)
})

async function chooseBeyondLimit(tail: number) {
  total = 5000 + tail
  await draw(); await loaded()
  expect(button('按所选阶段重新查询')).toBeUndefined()
  await click('已收退款')
  expect(requests).toHaveLength(25)
  expect(requests.every(r => !r.url.searchParams.has('status'))).toBe(true)
  expect(host.textContent).toContain('已加载记录中有 0 单符合所选状态')
  expect(button('按所选阶段重新查询')).toBeTruthy()
}

test('RF 阶段查询找回第 5001 单，换阶段重查，清空后恢复本地快速筛选', async () => {
  await chooseBeyondLimit(1)
  expect(host.textContent).toContain('所有可查看的退款单')
  await click('按所选阶段重新查询'); await loaded()
  expect(requests).toHaveLength(26)
  expect(requests.at(-1)!.url.searchParams.get('status')).toBe('3')
  expect(data()?.list.map(r => r.id)).toEqual([5001])
  expect(host.textContent).toContain(code(5001))
  expect(host.textContent).toContain('共 1 单')
  await click('草稿'); await loaded()
  expect(requests.at(-1)!.url.searchParams.get('status')).toBe('1')
  expect(host.textContent).toContain('共 0 单')
  expect(host.textContent).not.toContain(code(5001))
  await click('查询')
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
  await click('清空', dialog); await click('查询', dialog); await loaded()
  expect(requests.at(-1)!.url.searchParams.has('status')).toBe(false)
  const count = requests.length
  await click('已收退款')
  expect(requests).toHaveLength(count)
  expect(button('按所选阶段重新查询')).toBeTruthy()
})

test('RF 阶段查询仍限制 5000 单，每批带原阶段，能返回已加载范围', async () => {
  await chooseBeyondLimit(5001)
  await click('按所选阶段重新查询'); await loaded()
  expect(requests).toHaveLength(50)
  expect(requests.slice(25).every((r, i) => r.url.searchParams.get('status') === '3'
    && Number(r.url.searchParams.get('page')) === i + 1 && r.url.searchParams.get('pageSize') === '200')).toBe(true)
  expect(data()?.list).toHaveLength(5000)
  expect(data()?.truncated).toBe(true)
  const text = host.textContent!.replace(/[,\s]/g, '')
  expect(text).toContain('已加载5000')
  expect(text).toContain('共5001')
  expect(text).not.toContain('状态筛选仅覆盖已加载记录')
  await click('返回快速筛选'); await loaded()
  expect(requests.at(-1)!.url.searchParams.has('status')).toBe(false)
  expect(host.textContent).toContain('已加载记录中有 0 单符合所选状态')
})

test.each(['旧服务忽略阶段', '首批少一行', '首批页码错误'])('RF 阶段查询%s不得给出无匹配或完整结论', async kind => {
  await chooseBeyondLimit(201)
  const ignored = kind === '旧服务忽略阶段'
  pendingFirst = Promise.resolve(response({
    list: Array.from({ length: kind === '首批少一行' ? 199 : 200 }, (_, i) => ({
      ...row((ignored ? 1 : 5001) + i), status: ignored ? 2 : 3,
    })),
    page: kind === '首批页码错误' ? 2 : 1, pageSize: 200, total: ignored ? total : 201,
  }))
  await click('按所选阶段重新查询')
  await wait(() => expect(query()?.state.status).toBe('error'))
  expect(requests).toHaveLength(26)
  expect(data()).toBeUndefined()
  expect(actualRows()).toHaveLength(0)
  expect(host.textContent).toContain(ignored ? '退款单与所选阶段不符' : '退款单分页信息不一致')
  expect(host.textContent).not.toContain('共 0 单')
  expect(host.textContent).not.toContain('当前条件下没有供应商退款单')
  pendingFirst = null
  await click('返回快速筛选'); await loaded()
  expect(host.textContent).toContain('已加载记录中有 0 单符合所选状态')
})

test.each(['旧服务混入其他阶段', '第二批失败'])('RF 阶段查询%s拒绝残缺结果，按原阶段从首批重试', async kind => {
  await chooseBeyondLimit(201)
  if (kind === '第二批失败') failedPage = 2
  else mixedStagePage = 2
  await click('按所选阶段重新查询')
  await wait(() => expect(query()?.state.status).toBe('error'))
  expect(data()).toBeUndefined()
  expect(actualRows()).toHaveLength(0)
  expect(host.textContent).not.toContain('共 201 单')
  expect(host.textContent).not.toContain('共 0 单')
  if (mixedStagePage) expect(host.textContent).toContain('退款单与所选阶段不符')
  mixedStagePage = failedPage = 0
  await click('重试'); await loaded()
  expect(requests.slice(25).map(r => [r.url.searchParams.get('status'), r.url.searchParams.get('page')]))
    .toEqual([['3', '1'], ['3', '2'], ['3', '1'], ['3', '2']])
  expect(data()?.list).toHaveLength(201)
})

test.each(['切阶段', '隐藏', '撤权'])('RF 阶段查询续批时%s，迟到回包不得覆盖新范围或继续翻页', async mode => {
  await chooseBeyondLimit(401)
  let release!: (value: Response) => void
  pendingSecond = new Promise(resolve => { release = resolve })
  await click('按所选阶段重新查询')
  await wait(() => expect(requests).toHaveLength(27))
  const signal = requestSignals.at(-1)
  if (mode === '隐藏') await draw(false)
  else if (mode === '撤权') await act(async () => useAuthStore.getState().updateUser({ permissions: ['supplier.refund.view'] }))
  else { await click('草稿'); await loaded() }
  await act(async () => release(response({
    list: Array.from({ length: 200 }, (_, i) => ({ ...row(5201 + i), status: 3 })), page: 2, pageSize: 200, total: 401,
  })))
  await flush()
  expect(signal?.aborted).toBe(true)
  expect(requests.filter(r => r.url.searchParams.get('status') === '3')).toHaveLength(2)
  expect(host.textContent).not.toContain(spec.code)
  expect(host.querySelectorAll('tbody tr td:not([colspan])')).toHaveLength(0)
  pendingSecond = null
  if (mode === '隐藏') {
    expect(host.textContent).not.toContain('当前条件下没有供应商退款单')
    await draw(); await loaded()
    expect(requests.slice(27).map(r => r.url.searchParams.get('page'))).toEqual(['1', '2', '3'])
    expect(data()?.list).toHaveLength(401)
  } else if (mode === '撤权') {
    expect(host.textContent).toContain('完整原单查看权限')
    expect(host.textContent).not.toContain('当前条件下没有供应商退款单')
    expect(button('按所选阶段重新查询')).toBeUndefined()
    expect(button('返回快速筛选')).toBeUndefined()
  } else {
    expect(requests.at(-1)!.url.searchParams.get('status')).toBe('1')
    expect(host.textContent).toContain('共 0 单')
  }
})

const refundDialog = () => document.querySelector<HTMLElement>('[role="dialog"]')
const receiptNote = () => document.querySelector<HTMLInputElement>('[aria-label="登记实际已收到说明"]')

async function startReceiptNote(path = spec.path) {
  await draw(true, path); await loaded()
  if (path === spec.path) await click(code(1))
  await wait(() => expect(button('登记实际已收到', refundDialog()!)).toBeTruthy())
  await click('登记实际已收到', refundDialog()!)
  const note = receiptNote()!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(note, '原收款说明')
    note.dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(note.value).toBe('原收款说明')
  expect(button('确认实际已收到', refundDialog()!)?.disabled).toBe(false)
}

test.each(['supplier.refund.view', 'purchase.order.view', 'return.order.view', 'payment.view'])('RF 详情第 5001 单撤回 %s 后不再展示，恢复授权不复用旧会话详情', async permission => {
  await chooseBeyondLimit(1)
  await click('按所选阶段重新查询'); await loaded(); await click(code(5001))
  await wait(() => expect(refundDialog()?.textContent).toContain(code(5001)))
  expect(button('登记实际已收到', refundDialog()!)).toBeUndefined()
  const { permissions = [] } = useAuthStore.getState().user!
  await act(async () => useAuthStore.getState().updateUser({ permissions: permissions.filter(p => p !== permission) }))
  await flush()
  expect(host.textContent).toContain('完整原单查看权限')
  expect(refundDialog()).toBeNull()
  expect(document.body.textContent).not.toContain('合成供应商')
  await act(async () => useAuthStore.getState().updateUser({ permissions }))
  await flush()
  expect(document.body.textContent).not.toContain(code(5001))
  expect(refundDialog()).toBeNull()
  expect(requests.slice(26).every(r => !r.url.searchParams.has('status'))).toBe(true)
})

test.each(['切账号', '切服务器', '同人重新登录'])('RF 详情待收草稿%s后不允许原窗口续办，切回也不展示旧明细', async mode => {
  await startReceiptNote()
  const previous = useAuthStore.getState().user!
  const original = getApiClientBaseURL()
  const change = async (back: boolean) => act(async () => {
    if (mode === '切账号') useAuthStore.getState().login('paging-fixture', null, back ? previous : { ...previous, id: 12 })
    else if (mode === '同人重新登录') {
      if (back) useAuthStore.getState().login('paging-fixture', null, previous)
      else useAuthStore.getState().logout()
    } else setApiClientBaseURL(back ? original : 'http://second-fixture.test/api')
  })
  for (const back of [false, true]) {
    await change(back); await flush()
    expect(refundDialog()).toBeNull()
    expect(receiptNote()).toBeNull()
    expect(requests.every(r => r.url.hostname === 'finance-pages.test')).toBe(true)
    if (!back || mode !== '切服务器') {
      expect(document.body.textContent).not.toContain(code(1))
      expect(requests).toHaveLength(1)
    }
  }
})

test('RF 详情仅撤回收款权限，原单可重新查阅，不再允许续办', async () => {
  await startReceiptNote()
  const { permissions = [] } = useAuthStore.getState().user!
  await act(async () => useAuthStore.getState().updateUser({ permissions: permissions.filter(p => p !== 'supplier.refund.receive') }))
  await loaded()
  if (!refundDialog()) await click(code(1))
  await wait(() => expect(refundDialog()?.textContent).toContain('合成供应商'))
  expect(requests).toHaveLength(2)
  expect(receiptNote()).toBeNull()
  expect(button('登记实际已收到', refundDialog()!)).toBeUndefined()
  expect(button('确认实际已收到', refundDialog()!)).toBeUndefined()
})

test('RF 详情关闭后切到另一张待收单，不带入原单收款说明', async () => {
  total = 2
  await startReceiptNote()
  await click('关闭', refundDialog()!)
  await click(code(2))
  await wait(() => expect(refundDialog()?.textContent).toContain(code(2)))
  await click('登记实际已收到', refundDialog()!)
  expect(receiptNote()?.value).toBe('')
})

test.each(['仅名称变化', '原仓变化', '原始凭据变化', '已登记'])('RF 详情同一编号重读%s后，仅同一待收来源沿用说明', async change => {
  await startReceiptNote()
  await draw(false)
  const next = { ...row(1), supplier_name: '合成新名称' }
  if (change === '原仓变化') next.warehouse_id = 9
  if (change === '原始凭据变化') next.source_fingerprint = 'synthetic-replacement'
  if (change === '已登记') next.status = 3
  pendingDetail = Promise.resolve(response(next))
  await draw()
  await wait(() => expect(refundDialog()?.textContent).toContain('合成新名称'))
  if (change === '仅名称变化') {
    expect(receiptNote()?.value).toBe('原收款说明')
  } else {
    expect(receiptNote()).toBeNull()
    expect(button('确认实际已收到', refundDialog()!)).toBeUndefined()
    if (change === '已登记') expect(button('登记实际已收到', refundDialog()!)).toBeUndefined()
    else {
      await click('登记实际已收到', refundDialog()!)
      expect(receiptNote()?.value).toBe('')
    }
  }
})

test('RF 详情关闭在途第一单后打开第二单，第一单迟到不关闭或覆盖新窗口', async () => {
  let release!: (response: Response) => void
  pendingDetail = new Promise(resolve => { release = resolve })
  total = 2
  await draw(); await loaded(); await click(code(1))
  await click('返回列表', refundDialog()!)
  pendingDetail = null
  await click(code(2))
  await wait(() => expect(refundDialog()?.textContent).toContain(code(2)))
  await act(async () => release(response(row(1))))
  await flush()
  expect(refundDialog()?.textContent).toContain(code(2))
  expect(refundDialog()?.textContent).not.toContain(code(1))
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1)
})

test('RF 详情同一会话临时隐藏再恢复，核对成功后保留原收款说明', async () => {
  await startReceiptNote()
  await draw(false)
  expect(refundDialog()).toBeNull()
  await draw(); await loaded()
  await wait(() => expect(button('确认实际已收到', refundDialog()!)?.disabled).toBe(false))
  expect(receiptNote()?.value).toBe('原收款说明')
})

test.each(['列表手动', '审批直达'])('RF 详情%s同人切回，等待核对和临时错误期间不显示旧资料，重试仍保留原说明', async source => {
  const path = source === '列表手动' ? spec.path : spec.path + '?detailId=1'
  await startReceiptNote(path)
  await draw(false, path)
  let release!: (response: Response) => void
  pendingDetail = new Promise(resolve => { release = resolve })
  await draw(true, path); await loaded()
  expect(refundDialog()?.textContent ?? '').not.toContain('合成供应商')
  expect(receiptNote()).toBeNull()
  await act(async () => release(response(null, 503)))
  await wait(() => expect(document.body.textContent).toContain(source === '列表手动' ? '原退款详情' : '原单读取失败'))
  expect(refundDialog()?.textContent ?? '').not.toContain(code(1))
  pendingDetail = null
  if (source === '列表手动') await click('重试', refundDialog()!)
  else await click('重读原单')
  await wait(() => expect(receiptNote()?.value).toBe('原收款说明'))
})

test('RF 详情换仓后原单不在可读范围，空列表和迟到拒绝都不呈现原金额及收款输入', async () => {
  await startReceiptNote()
  await draw(false)
  let release!: (response: Response) => void
  total = 0
  pendingDetail = new Promise(resolve => { release = resolve })
  await draw(); await loaded()
  expect(document.body.textContent).not.toContain('合成供应商')
  expect(document.body.textContent).not.toContain(code(1))
  await act(async () => release(response(null, 403)))
  await wait(() => expect(document.body.textContent).toContain('原退款详情'))
  expect(document.body.textContent).not.toContain('¥100.00')
  expect(receiptNote()).toBeNull()
  pendingDetail = null
  await click('重试', refundDialog()!)
  await wait(() => expect(button('登记实际已收到', refundDialog()!)).toBeTruthy())
  await click('登记实际已收到', refundDialog()!)
  expect(receiptNote()?.value).toBe('')
})

test('RF 详情审批直达切回时已改为另一张单，可以关闭旧目标，原输入不跟随', async () => {
  total = 2
  await startReceiptNote(spec.path + '?detailId=1')
  await draw(false, spec.path + '?detailId=1')
  await draw(true, spec.path + '?detailId=2')
  expect(refundDialog()).toBeNull()
  expect(host.textContent).toContain('先关闭当前原单')
  await click('关闭原单')
  await wait(() => expect(refundDialog()?.textContent).toContain(code(2)))
  await click('登记实际已收到', refundDialog()!)
  expect(receiptNote()?.value).toBe('')
})

test.each([
  ['列表手动', 403], ['审批直达', 403], ['列表手动', 404], ['列表手动', 409], ['列表手动', 200],
] as const)('RF 详情%s再读取时服务端拒绝查看或空结果（%i），不保留旧详情', async (source, failure) => {
  const path = source === '列表手动' ? spec.path : spec.path + '?detailId=1'
  await draw(true, path); await loaded()
  if (source === '列表手动') await click(code(1))
  await wait(() => expect(refundDialog()?.textContent).toContain('合成供应商'))
  await draw(false, path)
  detailFailure = failure
  await draw(true, path)
  await wait(() => expect(document.body.textContent).toContain(source === '列表手动' ? '原退款详情' : '原单读取失败'))
  expect(refundDialog()?.textContent ?? '').not.toContain('合成供应商')
  expect(refundDialog()?.textContent ?? '').not.toContain(code(1))
  detailFailure = 0
  if (source === '列表手动') await click('重试', refundDialog()!)
  else await click('重读原单')
  await wait(() => expect(refundDialog()?.textContent).toContain('合成供应商'))
})

test.each(['failure', 'drift'])('第二批%s拒绝残缺成功、旧计数与行入口，重试从原首批开始', async kind => {
  total = 201; if (kind === 'failure') failedPage = 2; else driftPage = 2
  await draw(); await wait(() => expect(query()?.state.status).toBe('error'))
  expect(data()).toBeUndefined(); expect(actualRows()).toHaveLength(0)
  expect(host.textContent).not.toContain('共 201'); expect(button('重试')).toBeTruthy()
  failedPage = 0; driftPage = 0; const before = requests.length
  await click('重试'); await loaded()
  expect(requests.slice(before).map(r => Number(r.url.searchParams.get('page')))).toEqual([1, 2])
  expect(data()?.list).toHaveLength(201)
})

test('缓存后读取失败隐藏旧表和成功数量，原条件恢复完整结果', async () => {
  await draw(); await loaded(); expect(host.textContent).toContain(code(1))
  failedPage = 1
  await act(async () => { await cache.refetchQueries({ queryKey: [spec.key] }) }); await flush()
  expect(query().state.status).toBe('error')
  expect(host.textContent).not.toContain(code(1)); expect(button('重试')).toBeTruthy()
  expect(host.querySelector('[role="status"]')).toBeNull()
  failedPage = 0; await click('重试'); await loaded(); expect(host.textContent).toContain(code(1))
})

test('虚拟表有界挂载，末行详情准确且关闭回焦原行，列表仍保完整数据', async () => {
  total = 5000; await draw(); await loaded()
  expect(host.querySelector('[data-virtual-body]')).toBeTruthy()
  expect(actualRows().length).toBeLessThan(50)
  const first = detailTrigger(1), scroll = host.querySelector<HTMLElement>('[data-workspace-scroll]')!
  await act(async () => first.focus())
  await act(async () => { scroll.scrollTop = 5000 * 48 - 480; scroll.dispatchEvent(new Event('scroll')) })
  await wait(() => expect(findRow(5000)).toBeTruthy())
  expect(first.isConnected).toBe(true); expect(document.activeElement).toBe(first)
  const last = detailTrigger(5000)
  await act(async () => { last.focus(); last.click() }); await flush()
  await wait(() => expect(document.querySelector('[role="dialog"]')?.textContent).toContain(code(5000)))
  const modal = document.querySelector<HTMLElement>('[role="dialog"]')!
  expect(modal.textContent).toContain('2026-09-30')
  expect(modal.textContent).toContain(spec.backfill ? '合成原收入账户' : '原账户 #42')
  if (!spec.backfill) expect(modal.textContent).toContain('登记实际已收到')
  await act(async () => { scroll.scrollTop = 0; scroll.dispatchEvent(new Event('scroll')) }); await flush()
  expect(last.isConnected).toBe(true)
  await click('关闭', modal)
  expect(document.activeElement).toBe(last); expect(last.isConnected).toBe(true)
  expect(data()?.list).toHaveLength(5000); expect(requests).toHaveLength(25)
  expect(actualRows().length).toBeLessThan(50)
}, 15000)

if (spec.backfill) test('业务筛选沿原值传每批，详情关闭与刷新不清筛选', async () => {
  total = 201; await draw(); await loaded(); requests.length = 0
  await chooseBizType('供应商退款'); await loaded()
  expect(requests.map(r => r.url.searchParams.get('bizType'))).toEqual(['supplier_refund', 'supplier_refund'])
  const trigger = detailTrigger(1); await act(async () => { trigger.focus(); trigger.click() }); await flush()
  const modal = document.querySelector<HTMLElement>('[role="dialog"]')!; await click('关闭', modal)
  expect(host.querySelectorAll('[role="combobox"]')[1].textContent).toContain('供应商退款')
  await click('刷新'); await loaded()
  expect(requests.every(r => r.url.searchParams.get('bizType') === 'supplier_refund')).toBe(true)
})

test('读取续批前活动上下文改变不继续发送旧范围后续批，不接受残缺结果', async () => {
  let release!: (value: Response) => void
  total = 401; pendingSecond = new Promise(resolve => { release = resolve })
  await draw(); await wait(() => expect(requests.some(r => r.url.searchParams.get('page') === '2')).toBe(true))
  await draw(false)
  await act(async () => release(response(spec.backfill
    ? { list: Array.from({ length: 200 }, (_, i) => row(201 + i)), pagination: { page: 2, pageSize: 200, total }, summary: { total, pending: 0, pendingExecution: 0, voucherPending: 0 } }
    : { list: Array.from({ length: 200 }, (_, i) => row(201 + i)), page: 2, pageSize: 200, total })))
  await flush(); await flush()
  expect(requests.some(r => r.url.searchParams.get('page') === '3')).toBe(false)
  expect(host.textContent).not.toContain(code(201))
})


test.each(['隐藏', '卸载'])('首批在途%s会取消订阅与信号，迟到完成不续批，恢复从首批重读', async mode => {
  let release!: (value: Response) => void
  total = 201; pendingFirst = new Promise(resolve => { release = resolve })
  await draw(); await wait(() => expect(requests).toHaveLength(1))
  const firstSignal = requestSignals[0]
  if (mode === '隐藏') await draw(false)
  else await act(async () => root.render(null))
  const list = Array.from({ length: 200 }, (_, i) => row(i + 1))
  // The synthetic transport deliberately resolves late even when its signal is aborted.
  await act(async () => release(response(spec.backfill
    ? { list, pagination: { page: 1, pageSize: 200, total }, summary: { total, pending: 0, pendingExecution: 0, voucherPending: 0 } }
    : { list, page: 1, pageSize: 200, total })))
  await flush(); await flush()
  expect(requests.map(r => Number(r.url.searchParams.get('page')))).toEqual([1])
  expect(firstSignal?.aborted).toBe(true)
  expect(cache.getQueryCache().findAll({ queryKey: [spec.key] }).every(q => q.state.data === undefined)).toBe(true)
  pendingFirst = null; await draw(); await loaded()
  expect(requests.map(r => Number(r.url.searchParams.get('page')))).toEqual([1, 1, 2])
  expect(data()?.list).toHaveLength(201)
})
