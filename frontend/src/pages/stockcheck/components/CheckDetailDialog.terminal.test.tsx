// @vitest-environment jsdom
// Real stockcheck hook, API, QueryClient and browser ConfirmDialog; no backend.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { submitCheckApi, cancelCheckDraftApi, approveCheckDiffApi, rejectCheckDiffApi, refreshCheckItemApi, cancelCheckApi } from '@/api/stockcheck'
import apiClient, { setApiClientBaseURL } from '@/api/client'
import { useAuthStore } from '@/store/authStore'
import { useDirtyGuardStore } from '@/store/dirtyGuardStore'
import type { StockCheck } from '@/types/stockcheck'
import CheckDetailDialog from './CheckDetailDialog'

// Observe callbacks at the real confirmation boundary, retaining its actual UI.
const observed = vi.hoisted(() => ({ confirms: new Map<string, () => void>() }))
vi.mock('@/components/shared/ConfirmDialog', async original => {
  const actual = await original<typeof import('@/components/shared/ConfirmDialog')>()
  return { ...actual, ConfirmDialog: (props: React.ComponentProps<typeof actual.ConfirmDialog>) => {
    if (props.open) observed.confirms.set(props.confirmText!, props.onConfirm)
    return <actual.ConfirmDialog {...props} />
  } }
})
vi.mock('@/components/shared/OrderDetailSections', () => ({ OrderDetailSections: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }))

const initial: StockCheck = { id: 1, checkNo: 'SYN-CK1', warehouseId: 8, warehouseName: '合成仓', checkType: 1, scopeType: null, scopeValue: null, status: 0, statusName: '草稿', operatorId: 9, operatorName: '合成员工', createdAt: '2026-10-15 08:00:00', items: [{ id: 11, productId: 3, productCode: 'SYN-P3', productName: '合成商品', unit: '个', bookQty: 5, actualQty: 3, diffQty: -2, scanDriven: false }] }
let check: StockCheck, readStatus: number, host: HTMLDivElement, root: Root, query: QueryClient
const requests: string[] = [], unexpected: string[] = [], closed = vi.fn()
const oldAdapter = apiClient.defaults.adapter, oldEnv = apiClient.defaults.env
function json(data: unknown, status = 200) { return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } }) }
const transport = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
  const method = (typeof input === 'object' && 'method' in input ? input.method : init?.method) || 'GET'
  requests.push(`${method} ${url.pathname}`)
  if (method === 'GET' && /^\/api\/stockcheck\/[12]$/.test(url.pathname)) return readStatus === 200 ? json({ success: true, data: check }) : json({ success: false, message: '合成详情读取失败', code: 'SYNTHETIC_READ_FAILURE' }, readStatus)
  if (method === 'GET' && url.pathname === '/api/products/qty-policies') return json({ success: true, data: [{ id: 3, allowDecimal: false }] })
  unexpected.push(`${method} ${url.pathname}`)
  return json({ success: false, message: '禁止非预期业务请求', code: 'SYNTHETIC_FORBIDDEN' }, 403)
}
function button(label: string) { return [...document.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.trim() === label) }
async function click(label: string) { const target = button(label); expect(target, label).toBeTruthy(); await act(async () => target!.click()) }
async function wait(assertion: () => void) { await vi.waitFor(async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)) }); assertion() }) }
async function draw(id: number | null = 1, open = id !== null) { await act(async () => root.render(<QueryClientProvider client={query}><CheckDetailDialog open={open} checkId={id} onClose={closed} /></QueryClientProvider>)) }
async function refresh() { await act(async () => { await query.invalidateQueries({ queryKey: ['stockcheck', 1] }) }); await wait(() => expect(query.getQueryState(['stockcheck', 1])?.status).toBe(readStatus === 200 ? 'success' : 'error')) }

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  check = structuredClone(initial); readStatus = 200; requests.length = 0; unexpected.length = 0; closed.mockClear(); observed.confirms.clear()
  localStorage.clear(); sessionStorage.clear(); useDirtyGuardStore.setState({ pendingConfirm: null })
  setApiClientBaseURL('http://stockcheck.fixture.invalid/api')
  useAuthStore.getState().login('synthetic', null, { id: 9, username: 'synthetic', realName: '合成员工', roleId: 2, roleName: '合成角色', permissions: ['stockcheck.update', 'stockcheck.submit', 'stockcheck.cancel', 'stockcheck.approve', 'stockcheck.create'] })
  apiClient.defaults.adapter = 'fetch'; apiClient.defaults.env = { ...oldEnv, fetch: transport }
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  query = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
})
afterEach(async () => {
  await act(async () => root.unmount()); host.remove(); query.clear()
  apiClient.defaults.adapter = oldAdapter; apiClient.defaults.env = oldEnv; setApiClientBaseURL('/api')
  useDirtyGuardStore.setState({ pendingConfirm: null }); localStorage.clear(); sessionStorage.clear()
  expect(unexpected).toEqual([])
})

const action = { open: '取消草稿', confirm: '确认取消', title: '确认取消这份盘点草稿？' }

test('电脑即使有盘点更新和提交权限，未盘明细也不能录数、按账面填充、刷新重盘或提交', async () => {
  check.status = 1; check.statusName = '进行中'
  check.items![0] = { ...check.items![0], actualQty: null, diffQty: null, scanDriven: false }
  await draw()
  await wait(() => expect(document.body.textContent).toContain('合成商品'))
  expect(document.querySelector('input, [contenteditable="true"]')).toBeNull()
  for (const label of ['一键按账面填充', '刷新账面', '保存实盘数', '提交盘点', '确认提交']) {
    expect(button(label), label).toBeUndefined()
  }
  expect(document.body.textContent).toContain('待盘')
  expect(button('仅看未盘（1）')).toBeTruthy()
  await click('关闭')
  expect(closed).toHaveBeenCalledTimes(1)
  expect(useDirtyGuardStore.getState().pendingConfirm).toBeNull()
  expect(requests.filter(item => !item.startsWith('GET '))).toEqual([])
})

test('电脑只读使用正式记录，PDA 确认零盘后未盘和差异筛选随刷新变化，旧行也不可改', async () => {
  check.status = 1; check.statusName = '进行中'
  const item = check.items![0]
  check.items = [
    { ...item, actualQty: null, diffQty: null, scanDriven: false },
    { ...item, id: 12, productId: 4, productName: '旧单商品', actualQty: 2, diffQty: -3, scanDriven: false },
  ]
  await draw()
  await wait(() => expect(document.body.textContent).toContain('旧单商品'))
  expect(document.querySelector('input')).toBeNull()
  expect(button('仅看差异（1）')).toBeTruthy()
  await click('仅看未盘（1）')
  expect(document.body.textContent).toContain('合成商品')
  expect(document.body.textContent).not.toContain('旧单商品')
  check = { ...check, items: [{ ...item, scanDriven: true, actualQty: 0, diffQty: -5, scannedContainerCount: 0 }, check.items[1]] }
  await refresh()
  await wait(() => expect(button('仅看未盘（0）')).toBeTruthy())
  expect(document.body.textContent).toContain('当前筛选条件下无匹配明细')
  await click('仅看差异（2）')
  const row = Array.from(document.querySelectorAll('tbody tr')).find(r => r.textContent?.includes('合成商品'))!
  expect(row.querySelectorAll('td')[3].textContent).toMatch(/^0/)
  expect(row.textContent).toContain('-5.00')
  expect(document.body.textContent).toContain('旧单商品')
  expect(requests.filter(item => !item.startsWith('GET '))).toEqual([])
})

test.each([1, 2, 3, 4, 5] as const)('同ID成功GET成为非草稿状态%i撤回已开取消草稿资格', async status => {
  await draw(); await wait(() => expect(button(action.open)).toBeTruthy())
  expect(button('提交盘点')).toBeUndefined()
  expect(button('保存实盘数')).toBeUndefined()
  await click(action.open); expect(button(action.confirm)).toBeTruthy()
  check = { ...check, status, statusName: ['草稿', '进行中', '已完成', '已取消', '待审批', '待落账'][status] }
  await refresh()
  await wait(() => expect(document.body.textContent).toContain(check.statusName))
  expect(button(action.confirm)).toBeUndefined()
  expect(document.body.textContent).not.toContain(action.title)
  expect([...document.querySelectorAll('button')].map(b => b.textContent).join('|')).not.toMatch(/取消盘点|取消草稿|确认下发|移除|确认盘点结果|驳回重盘|刷新账面|提交盘点/)
  expect(requests.filter(item => !item.startsWith('GET '))).toEqual([])
  expect(closed).not.toHaveBeenCalled()
})

test.each([1, 2, 3, 4, 5] as const)('保留的旧取消草稿回调在同ID成功GET非草稿状态%i后也不发送写请求', async status => {
  await draw(); await wait(() => expect(button(action.open)).toBeTruthy())
  await click(action.open)
  const oldConfirm = observed.confirms.get(action.confirm)!
  expect(oldConfirm).toBeTypeOf('function')
  check = { ...check, status, statusName: ['草稿', '进行中', '已完成', '已取消', '待审批', '待落账'][status] }
  await refresh(); await wait(() => expect(document.body.textContent).toContain(check.statusName))
  await act(async () => oldConfirm())
  expect(requests.filter(item => !item.startsWith('GET '))).toEqual([])
  expect(closed).not.toHaveBeenCalled()
})

test('保留的旧取消草稿回调在换ID或关闭同ID后不发送写请求', async () => {
  await draw(); await wait(() => expect(button(action.open)).toBeTruthy())
  await click(action.open)
  const firstConfirm = observed.confirms.get(action.confirm)!
  check = { ...initial, id: 2, checkNo: 'SYN-CK2' }; await draw(2)
  await wait(() => expect(document.body.textContent).toContain('SYN-CK2'))
  await act(async () => firstConfirm())
  expect(requests.filter(item => !item.startsWith('GET '))).toEqual([])
  await click(action.open)
  const secondConfirm = observed.confirms.get(action.confirm)!
  await draw(2, false)
  expect(button(action.confirm)).toBeUndefined()
  await act(async () => secondConfirm())
  expect(requests.filter(item => !item.startsWith('GET '))).toEqual([])
})

test('正常同ID成功刷新保持合法取消确认，用户关闭确认不发写请求', async () => {
  await draw(); await wait(() => expect(button('取消草稿')).toBeTruthy())
  await click('取消草稿')
  check = { ...check, remark: '合成后台刷新' }; await refresh()
  await wait(() => expect(document.body.textContent).toContain('合成后台刷新'))
  expect(button('确认取消')).toBeTruthy()
  await click('取消')
  expect(button('确认取消')).toBeUndefined()
  expect(requests.filter(item => !item.startsWith('GET '))).toEqual([])
})

test('切换当前ID或关闭详情清除旧确认，回原单不自动重开', async () => {
  await draw(); await wait(() => expect(button('取消草稿')).toBeTruthy())
  await click('取消草稿')
  check = { ...initial, id: 2, checkNo: 'SYN-CK2' }; await draw(2)
  await wait(() => expect(document.body.textContent).toContain('SYN-CK2'))
  expect(button('确认取消')).toBeUndefined()
  await click('取消草稿'); await draw(null)
  expect(button('确认取消')).toBeUndefined()
  await draw(2)
  expect(button('确认取消')).toBeUndefined()
})

test('正式提交断网后用原 action 和键核对，错单回执保留待核对；同单重试不换键', async () => {
  const sent: string[] = [], queries: string[] = []
  let verifiedId = 2
  apiClient.defaults.adapter = async config => {
    if (config.method === 'post') {
      sent.push(String(config.headers.get('X-Request-Key')))
      expect(config.automaticReplay).toBe(false)
      throw new Error('合成网络断开')
    }
    queries.push(config.url!)
    expect(config.params.action).toBe('stockcheck.submit.1')
    return { config, status: 200, statusText: 'OK', headers: {}, data: { success: true, data: {
      status: 'success', resourceType: 'stockcheck', resourceId: verifiedId,
    } } }
  }
  await expect(submitCheckApi(1)).rejects.toThrow('待核对')
  verifiedId = 1
  await expect(submitCheckApi(1)).resolves.toBeNull()
  expect(sent).toHaveLength(2)
  expect(sent[0]).toBeTruthy()
  expect(sent[1]).toBe(sent[0])
  expect(queries).toEqual(sent.map(key => '/system/request-status/' + key))
})

test('取消草稿不调用现场取消，重盘、审核、驳回和现场取消只走 PDA 并保留原操作键', async () => {
  const sent: unknown[] = []
  apiClient.defaults.adapter = async config => {
    sent.push([config.url, config.headers.get('X-Client'), config.headers.get('X-Request-Key'), config.automaticReplay, config.data])
    return { config, status: 200, statusText: 'OK', headers: {}, data: { success: true, data: null } }
  }
  await cancelCheckDraftApi(1)
  await refreshCheckItemApi(1, 11, 'v1', 'recount-1')
  await approveCheckDiffApi(1, 'approved-v1', 'confirm-1')
  await rejectCheckDiffApi(1, '请核实', 'approved-v1', 'reject-1')
  await cancelCheckApi(1, 'cancel-1')
  expect(sent[0]).toEqual(expect.arrayContaining(['/stockcheck/1/cancel-draft']))
  expect(sent.slice(1)).toEqual([
    ['/stockcheck/1/items/11/refresh', 'pda', 'recount-1', false, JSON.stringify({ expectedFormalVersion: 'v1' })],
    ['/stockcheck/1/approve-diff', 'pda', 'confirm-1', false, JSON.stringify({ expectedReviewVersion: 'approved-v1' })],
    ['/stockcheck/1/reject-diff', 'pda', 'reject-1', false, JSON.stringify({ reason: '请核实', expectedReviewVersion: 'approved-v1' })],
    ['/stockcheck/1/cancel', 'pda', 'cancel-1', false, '{}'],
  ])
})
