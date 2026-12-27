// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { webcrypto } from 'node:crypto'
import { TextEncoder } from 'node:util'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { useInboundTaskCreateRecovery } from '@/hooks/useInboundTaskCreateRecovery'
import { useAuthStore } from '@/store/authStore'
import { useCompanyStore } from '@/store/companyStore'
import { HOME_TAB, useWorkspaceStore } from '@/store/workspaceStore'
import { setApiClientBaseURL } from '@/api/client'
import { SectionVisibilityContext } from '@/components/layout/SectionVisibilityContext'
import { TabPathContext } from '@/components/layout/TabPathContext'
import { PERMISSIONS as P } from '@/lib/permission-codes'
import type { TableColumn, User } from '@/types'
import type { PurchaseOrder } from '@/types/purchase'
import List from './index'
import Detail from './form'

const api = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn(), orders: [] as PurchaseOrder[], error: vi.fn(), success: vi.fn() }))
vi.mock('@/hooks/useInvalidate', () => ({ useInvalidate: () => vi.fn() }))
vi.mock('@/api/inbound-tasks', () => ({ createInboundTaskApi: api.post }))
vi.mock('@/api/operation-requests', () => ({ getOperationRequestStatusApi: api.get }))
vi.mock('@/api/fulfillment', () => ({ getFulfillment: async () => ({ impacts: [] }) }))
vi.mock('@/lib/toast', () => ({ toast: { success: api.success, error: api.error, warning: api.error } }))
vi.mock('@/hooks/usePurchase', () => ({
  usePurchaseList: () => ({ data: { list: api.orders, pagination: { total: api.orders.length } } }),
  usePurchaseDetail: (id: number) => ({ data: api.orders.find(o => o.id === id) }),
  ...Object.fromEntries(['useConfirmPurchase', 'useWithdrawConfirmPurchase', 'useApprovePurchase', 'useRejectPurchase', 'useCancelPurchase', 'useClosePurchase', 'useUpdatePurchaseExpectedDate'].map(k => [k, () => ({ isPending: false })])),
}))
vi.mock('./PurchaseQueryDialog', () => ({ default: () => null }))
vi.mock('@/components/print/OrderPrintOverlay', () => ({ OrderPrintOverlay: () => null }))
vi.mock('@/components/shared/OrderDetailSections', () => ({ OrderDetailSections: ({ children }: { children: React.ReactNode }) => <>{children}</> }))
// 保留采购页的操作列、详情按钮和实际权限判断，只缩减表格布局和菜单外框。
vi.mock('@/components/shared/DataTable', () => ({ default: ({ columns, data }: { columns: TableColumn<PurchaseOrder>[]; data: PurchaseOrder[] }) =>
  <>{data.map(row => <div key={row.id} data-order={row.id}>{columns.find(c => c.title === '操作')!.render!(row.id, row) as React.ReactNode}</div>)}</> }))
vi.mock('@/components/shared/TableActionsMenu', () => ({ default: ({ items }: { items: { label: string; disabled?: boolean; onClick: () => void }[] }) =>
  <>{items.map(i => <button key={i.label} onClick={i.onClick} disabled={i.disabled}>{i.label}</button>)}</> }))

const create = '新建收货订单', query = '查询原收货结果', retry = '按原请求重试'
const order = (id: number): PurchaseOrder => ({ id, orderNo: 'PO' + id, status: 2, statusName: '已下单', supplierId: 2, supplierName: '合成供应商', warehouseId: 3, warehouseName: '合成仓', totalAmount: 20, availableToCreateQty: 2, operatorId: 8, operatorName: '合成', createdAt: '2026-12-20', items: [] })
const login = (id = 91, perms: string[] = [P.INBOUND_ORDER_CREATE, P.INBOUND_ORDER_VIEW]) => act(() =>
  useAuthStore.getState().login('synthetic', null, { id, roleId: 99, permissions: [P.PURCHASE_ORDER_VIEW, ...perms] } as User))
function Location() { return <output>{useLocation().pathname}</output> }
let root: Root, host: HTMLDivElement, page = 0
async function show(id = 0, visible = true) {
  const path = id ? '/purchase/' + id : '/purchase?range=all'
  page = id
  await act(async () => root.render(<MemoryRouter key={path} initialEntries={[path]}>
    <SectionVisibilityContext.Provider value={visible}><TabPathContext.Provider value={path}>
      {id ? <Detail /> : <List />}
    </TabPathContext.Provider></SectionVisibilityContext.Provider><Location />
  </MemoryRouter>))
}
const button = (name: string, id = 11) =>
  [...host.querySelectorAll<HTMLButtonElement>(page ? 'button' : '[data-order="' + id + '"] button')].find(b => b.textContent === name)
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 12)) })
async function click(name: string, id = 11) {
  const target = button(name, id)
  expect(target?.disabled, '操作应可用 ' + name).toBe(false)
  await act(async () => target!.click())
  await settle()
}
const result = (fingerprint: string) => ({ taskId: 71, taskNo: 'IT71', warehouseId: 3, requestFingerprint: fingerprint })
const receipt = (fingerprint: string) => ({ status: 'success', resourceType: 'inbound_task', resourceId: 71, data: result(fingerprint) })
const missing = { status: 'not_found', data: null }
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.stubGlobal('crypto', webcrypto)
  vi.stubGlobal('TextEncoder', TextEncoder)
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  localStorage.clear(); setApiClientBaseURL('/api'); useCompanyStore.setState({ companyId: 1 })
  api.orders = [order(11), order(22)]
  api.post.mockReset().mockRejectedValue({ code: 'REQUEST_TIMEOUT', message: '响应超时' })
  api.get.mockReset().mockResolvedValue(missing)
  api.error.mockReset(); api.success.mockReset()
  login()
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals()
  useWorkspaceStore.setState({ tabs: [HOME_TAB], activeKey: HOME_TAB.key })
  useAuthStore.getState().logout(); localStorage.clear()
})

test.each([[0, 11], [11, 0]])('快建从 %i 切到 %i，余量归零仍可查原回执，不自动补发', async (from, to) => {
  await show(from); await click(create)
  const key = api.post.mock.calls[0][2]
  api.orders[0].availableToCreateQty = 0
  await show(to)
  expect(button(create)).toBeUndefined()
  expect(api.get).not.toHaveBeenCalled()
  api.get.mockImplementationOnce(async (_key, _action, config) => receipt(config.params.requestFingerprint))
  await click(query)
  expect(api.get).toHaveBeenCalledWith(key, 'inbound.create', expect.objectContaining({ params: { warehouseId: 3, requestFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) } }))
  expect(api.post).toHaveBeenCalledTimes(1)
  expect(host.querySelector('output')?.textContent).toBe('/inbound-tasks/71')
})

test('同一列表 A、B 先后超时，重开 A 查询两次后按原键原正文重试，B 独立保留', async () => {
  await show(); await click(create); await click(create, 22)
  const [[, , a], [, , b]] = api.post.mock.calls
  expect(a).not.toBe(b)
  await show(11); await click(query); await click(retry)
  expect(api.get.mock.calls.map(c => c[0])).toEqual([a, a])
  expect(api.post.mock.calls.map(([body, config, key]) => [body, key, config.automaticReplay, config._companyScopeId])).toEqual([
    [{ poId: 11 }, a, false, 1], [{ poId: 22 }, b, false, 1], [{ poId: 11 }, a, false, 1],
  ])
  await show(); await click(query, 22)
  expect(api.get.mock.calls.at(-1)?.[0]).toBe(b)
})

const pendingKeys = () => Object.keys(localStorage).filter(k => k.startsWith('flowcube-inbound-po-v1:') && !k.includes(':done:'))
const changeCompany = (companyId: number) => act(() => useCompanyStore.setState({ companyId }))
const changeEndpoint = (url: string) => act(() => setApiClientBaseURL(url))
const changed = () => act(() => { window.dispatchEvent(new StorageEvent('storage', { key: null })) })
function delayed() {
  let resolve!: (data: unknown) => void
  const promise = new Promise<unknown>(r => { resolve = r })
  return { promise, resolve }
}
const sha11 = '880452845488aa64cbaf7d54dc8cae8918f7e51ea62b579987e2b9e37e81bcaa'

test('同一单在不同账号、账套和 API 下分别保留原键，不沿用另一身份的查后重试资格', async () => {
  await show(11); await click(create); await click(query)
  expect(button(retry)).toBeDefined()
  login(92); await click(create)
  login(); changeCompany(2); await click(create)
  changeEndpoint('/other'); await click(create)
  expect(new Set(api.post.mock.calls.map(c => c[2])).size).toBe(4)
  expect(pendingKeys()).toHaveLength(4)
  await click(query)
  changeEndpoint('/api'); changeCompany(2); await click(query)
  changeCompany(1); login(92); await click(query)
  login(); expect(button(retry)).toBeUndefined(); await click(query)
  expect(api.get.mock.calls.slice(1).map(c => c[0])).toEqual(api.post.mock.calls.map(c => c[2]).reverse())
  expect(api.get.mock.calls[2][2]._companyScopeId).toBe(2)
  expect(api.get.mock.calls[0][2].params.requestFingerprint).toBe(sha11)
})

test('只有创建权可按原键继续，只有查看权只能查询，两权均撤销时隐藏操作', async () => {
  login(91, [P.INBOUND_ORDER_CREATE])
  await show(11); await click(create); await show()
  expect(button(query)).toBeUndefined()
  await click(retry); await click(retry)
  expect(api.get).not.toHaveBeenCalled()
  expect(api.post).toHaveBeenCalledTimes(3)
  expect(new Set(api.post.mock.calls.map(c => c[2])).size).toBe(1)
  login(91, [P.INBOUND_ORDER_VIEW])
  await click(query); expect(button(retry)).toBeUndefined(); expect(button(create)).toBeUndefined()
  login(91, [])
  expect([button(create), button(retry), button(query)]).toEqual([undefined, undefined, undefined])
  expect(pendingKeys()).toHaveLength(1)
})

test.each([{ status: 408 }, { status: 504 }, { code: 'NETWORK_ERROR' }, { status: 409 }, { status: 401 }])('未证实首发回滚时保留 $status $code 原请求', async failure => {
  api.post.mockRejectedValueOnce(failure)
  await show(); await click(create)
  expect(button(create)).toBeUndefined(); expect(button(query)).toBeDefined()
  expect(pendingKeys()).toHaveLength(1)
})

test('只信首发明确未执行。原键重试再收到同样回滚也保留先前未知结果', async () => {
  const rollback = { status: 400, data: { inboundCreateNotExecuted: true }, message: '该采购单已有未完结的入库任务' }
  api.post.mockRejectedValueOnce(rollback)
  await show(11); await click(create)
  expect(pendingKeys()).toHaveLength(0)
  await click(create); await click(query)
  api.post.mockRejectedValueOnce(rollback); await click(retry)
  const [a, b, c] = api.post.mock.calls.map(call => call[2])
  expect(b).not.toBe(a); expect(b).toBe(c)
  expect(button(create)).toBeUndefined(); expect(button(query)).toBeDefined()
  expect(button(retry)).toBeUndefined(); expect(pendingKeys()).toHaveLength(1)
})

test('查得成功需同仓、同指纹、同资源。重试前二次查询找到原单即结束，后续另一次创建独立', async () => {
  await show(11); await click(create)
  for (const bad of [
    { status: 'failed' }, { status: 'pending' }, { ...receipt(sha11), resourceType: 'purchase_order' },
    { ...receipt(sha11), resourceId: 72 }, receipt('b'.repeat(64)), { ...receipt(sha11), data: { ...result(sha11), warehouseId: 4 } },
  ]) {
    api.get.mockResolvedValueOnce(bad)
    await click(query)
    expect(pendingKeys()).toHaveLength(1); expect(button(retry)).toBeUndefined()
  }
  await click(query)
  api.get.mockResolvedValueOnce(receipt(sha11))
  await click(retry)
  expect(pendingKeys()).toHaveLength(0); expect(api.post).toHaveBeenCalledTimes(1)
  await show(); await click(create)
  expect(api.post.mock.calls[1][2]).not.toBe(api.post.mock.calls[0][2])
})

test('查无同时带回任务或内容时，不生成重试资格，二次查询矛盾也不重发', async () => {
  await show(); await click(create)
  for (const extra of [{ resourceType: 'inbound_task' }, { resourceId: 71 }, { data: result(sha11) }]) {
    api.get.mockResolvedValueOnce({ ...missing, ...extra })
    await click(query)
    expect(button(retry)).toBeUndefined()
    await click(query)
    api.get.mockResolvedValueOnce({ ...missing, ...extra })
    await click(retry)
    expect(api.post).toHaveBeenCalledTimes(1)
    expect(pendingKeys()).toHaveLength(1)
  }
})

test('另一浏览器标签正在办理同单时不换键，不在解锁后自动提交', async () => {
  const names: string[] = []
  const locks = { request: async (name: string, options: LockOptions, run: LockGrantedCallback<void>) => {
    expect(options.ifAvailable).toBe(true)
    names.push(name)
    return run(null)
  } }
  const saved = Object.getOwnPropertyDescriptor(navigator, 'locks')
  Object.defineProperty(navigator, 'locks', { value: locks, configurable: true })
  try {
    await show(); await click(create); await show(11); await click(create)
    expect(names).toHaveLength(2)
    expect(names[0]).toBe(names[1])
    await show(); await click(create, 22)
    expect(names[2]).not.toBe(names[0])
    expect(api.post).not.toHaveBeenCalled()
    expect(pendingKeys()).toEqual([])
  } finally {
    if (saved) Object.defineProperty(navigator, 'locks', saved)
    else Reflect.deleteProperty(navigator, 'locks')
  }
})

test('七天边缘留出服务端清理余量，届时只查原单', async () => {
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  await show(); await click(create)
  clock.mockReturnValue(now + 7 * 86400000 - 120000)
  await click(query)
  expect(button(retry)).toBeUndefined()
  expect(button(query)).toBeTruthy()
  expect(api.post).toHaveBeenCalledTimes(1)
})

test('只回收当前身份已过安全期的完成标记，保留待确认请求和其他账号', async () => {
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  const done = () => Object.keys(localStorage).filter(k => k.startsWith('flowcube-inbound-po-v1:done:'))
  const confirm = async () => {
    // 上一笔成功后路由已转至收货详情，重新打开采购列表。
    await show(11); await show()
    api.post.mockResolvedValueOnce(result(sha11))
    await click(create)
    expect(host.querySelector('output')?.textContent).toBe('/inbound-tasks/71')
  }
  await confirm()
  const first = done()[0]
  expect(first).toBeTruthy()
  login(92)
  await confirm()
  const other = done().find(k => k !== first)!
  expect(other).toBeTruthy()
  login(); await show(11); await show(); await click(create, 22)
  const pending = pendingKeys()[0]
  clock.mockReturnValue(now + 7 * 86400000)
  await confirm()
  expect(done()).toHaveLength(3)
  clock.mockReturnValue(now + 7 * 86400000 + 120001)
  await confirm()
  expect(done()).not.toContain(first)
  expect(done()).toContain(other)
  expect(done()).toHaveLength(3)
  expect(pendingKeys()).toEqual([pending])
})

test.each(['切回页面', '换账户再切回', '换账套再切回', '改端点再切回', '切单'])('迟到创建成功遇到%s，不跳页、不报成功、不清原键', async mode => {
  const wait = delayed()
  api.post.mockReturnValueOnce(wait.promise)
  await show(); await click(create)
  if (mode === '切回页面') { await show(0, false); await show() }
  if (mode === '换账户再切回') { login(92); login() }
  if (mode === '换账套再切回') { changeCompany(2); changeCompany(1) }
  if (mode === '改端点再切回') { changeEndpoint('/other'); changeEndpoint('/api') }
  if (mode === '切单') await show(22)
  await act(async () => wait.resolve(result(sha11)))
  expect(api.success).not.toHaveBeenCalled()
  expect(pendingKeys()).toHaveLength(1)
  expect(host.querySelector('output')?.textContent).toBe(mode === '切单' ? '/purchase/22' : '/purchase')
  await show(11); await click(query)
  expect(api.get.mock.calls[0][0]).toBe(api.post.mock.calls[0][2])
})

test('重试等待回执时超过 30 秒或切换账号，不能再次提交', async () => {
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  await show(); await click(create)
  for (const toggle of [() => clock.mockReturnValue(now + 30_001), () => { login(92); login() }]) {
    const wait = delayed()
    await click(query)
    api.get.mockReturnValueOnce(wait.promise)
    await click(retry)
    toggle(); await act(async () => wait.resolve(missing))
    expect(api.post).toHaveBeenCalledTimes(1)
  }
})

test('仓库、余量、供应商变化或满七天后保留核对入口，不沿用旧重试资格', async () => {
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  await show(11); await click(create)
  for (const changed of [{ warehouseId: 4 }, { availableToCreateQty: 1 }, { supplierId: 5 }]) {
    api.orders[0] = { ...order(11), ...changed }
    await show(11); await click(query); expect(button(retry)).toBeUndefined()
  }
  api.orders[0] = order(11)
  for (const time of [now - 1, now + 7 * 86400000]) {
    clock.mockReturnValue(time)
    await show(11); await click(query); expect(button(retry)).toBeUndefined()
  }
  expect(api.post).toHaveBeenCalledTimes(1); expect(pendingKeys()).toHaveLength(1)
})

test('本地存储不可用不首发。损坏或丢失已观察记录时保留该单阻断，不影响其他采购单', async () => {
  await show()
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw Error('存储已满') })
  await click(create)
  expect(api.post).not.toHaveBeenCalled(); write.mockRestore()
  await click(create)
  const key = pendingKeys()[0]
  localStorage.setItem(key, '{'); changed()
  expect(button(create)).toBeUndefined(); expect(button(retry)).toBeUndefined()
  localStorage.removeItem(key); changed()
  expect(button(create)).toBeUndefined()
  await click(create, 22)
  expect(api.post.mock.calls.map(c => c[0].poId)).toEqual([11, 22])
})

test('同一页面连点和另一入口同时进入时，保留唯一在途请求。跨窗成功终态不复活', async () => {
  const wait = delayed()
  api.post.mockReturnValueOnce(wait.promise)
  await show()
  const submit = button(create)!
  await act(async () => { submit.click(); submit.click() })
  await settle()
  const key = pendingKeys()[0], original = localStorage.getItem(key)!
  expect(api.post).toHaveBeenCalledTimes(1)
  await show(11)
  expect(button(create)).toBeUndefined(); expect(button(query)).toBeUndefined()
  await act(async () => wait.resolve(result(sha11)))
  api.get.mockResolvedValueOnce(receipt(sha11))
  await click(query)
  localStorage.setItem(key, original); changed(); await show()
  expect(button(retry)).toBeUndefined(); expect(button(create)).toBeUndefined()
  expect(api.post).toHaveBeenCalledTimes(1)
})

const timeout = { code: 'REQUEST_TIMEOUT' }, pending = { status: 409, code: 'REQUEST_IN_PROGRESS' }
const noWrite = { status: 400, data: { inboundCreateNotExecuted: true } }
const failures = [
  [timeout], [{ code: 'NETWORK_ERROR' }], [{ status: 504 }], [{ status: 408 }], [{ status: 499 }], [pending],
  [noWrite], [timeout, { status: 403 }], [timeout, pending], [timeout, noWrite],
]
test.each([0, 11].flatMap(from => failures.map((errors, index) => ({ from, errors, index }))))(
  '采购入口 $from 合成接口错误序列 $index，只有首发明确未执行才允许另发', async ({ from, errors }) => {
    login(91, [P.INBOUND_ORDER_CREATE])
    await show(from)
    for (const failure of errors) api.post.mockRejectedValueOnce(failure)
    await click(create)
    for (let i = 1; i < errors.length; i++) await click(retry)
    const reset = errors[0] === noWrite
    await click(reset ? create : retry)
    const keys = api.post.mock.calls.map(c => c[2])
    expect(keys).toHaveLength(errors.length + 1)
    expect(new Set(keys).size).toBe(reset ? 2 : 1)
  },
)

function Manual() {
  const flow = useInboundTaskCreateRecovery()
  return <button onClick={() => { void flow.submit({ supplierId: 2, supplierName: '合成供应商', items: [{ purchaseItemId: 33, qty: 1 }] }, 3) }}>
    {flow.pendingRecord ? '手工收货待确认' : '手工选行收货'}
  </button>
}
test('快建与手工选行收货独立存储，不互相恢复或覆盖', async () => {
  page = 11
  await act(async () => root.render(<Manual />)); await click('手工选行收货')
  const key = Object.keys(localStorage).find(k => k.startsWith('flowcube-inbound-create-v1:request:'))!
  const record = localStorage.getItem(key)
  expect(record).toBeTruthy()
  await show(11); await click(create)
  expect(pendingKeys()).toHaveLength(1)
  api.get.mockResolvedValueOnce(receipt(sha11)); await click(query)
  expect(pendingKeys()).toHaveLength(0)
  expect(localStorage.getItem(key)).toBe(record)
  await act(async () => root.render(<Manual />))
  expect(button('手工收货待确认')).toBeDefined()
  expect(api.post).toHaveBeenCalledTimes(2)
})

test('同单多笔均保留，不能任选一笔核对或自动换键；其他单仍可独立发起', async () => {
  await show(); await click(create)
  const key = pendingKeys()[0], first = JSON.parse(localStorage.getItem(key)!)
  const second = first.requestKey + '-b'
  localStorage.setItem(key.replace(first.requestKey, second), JSON.stringify({ ...first, requestKey: second }))
  changed()
  expect([button(query), button(create), button(retry)]).toEqual([undefined, undefined, undefined])
  await click(create, 22)
  expect(pendingKeys()).toHaveLength(3)
})
