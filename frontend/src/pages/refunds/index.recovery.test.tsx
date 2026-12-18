// @vitest-environment jsdom
import { webcrypto } from 'node:crypto'
import { stubFinanceStorage } from '@/test/financeStorage'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, getByRole } from '@testing-library/dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useAuthStore } from '@/store/authStore'
import { PERMISSIONS as P } from '@/lib/permission-codes'
import { ApiClientError } from '@/api/client'
import { getApiClientBaseURL, setApiClientBaseURL } from '@/api/clientBase'
import { OPERATION_RETENTION_MS } from '@/lib/criticalTerminalStorage'
import RefundsPage from './index'

const fixture = vi.hoisted(() => ({ create: vi.fn(), check: vi.fn(), accounts: vi.fn(), success: vi.fn() }))
vi.mock('@/api/refund', async original => ({
  ...await original<typeof import('@/api/refund')>(),
  getRefundListApi: async () => ({ list: [], pagination: { total: 0 } }),
  createRefundApi: fixture.create,
}))
vi.mock('@/api/finance', () => ({ getActiveAccountsApi: fixture.accounts }))
vi.mock('@/api/operation-requests', () => ({ getOperationRequestStatusApi: fixture.check }))
vi.mock('@/lib/toast', () => ({ toast: { success: fixture.success, warning: vi.fn(), error: vi.fn() } }))

let host: HTMLDivElement, root: Root, cache: QueryClient
const permissions = [P.REFUND_ORDER_CREATE, P.REFUND_ORDER_VIEW, P.FINANCE_ACCOUNT_VIEW]
const user = { id: 44, username: 'fixture', realName: '合成', roleName: '财务', roleId: 5, permissions }
const response = { id: 17, refundNo: 'RF-17' }
const network = Object.assign(new Error('合成断线'), { code: 'NETWORK_ERROR' })
const rejectAmount = new ApiClientError({ message: '超额', status: 400, code: 'REFUND_EXCEED_PAID' })
const rejectSale = new ApiClientError({ message: '原单不存在', status: 404, code: 'REFUND_SALE_NOT_FOUND' })
const receipt = (status: string) => ({
  refundRequestVersion: 1, status, data: status === 'success' ? response : null, message: '',
  ...(status === 'success' && { resourceType: 'refund_order', resourceId: 17 }),
})
const dialog = () => getByRole(document.body, 'dialog', { name: '新建退款单' })
const button = (text: string) => [...document.body.querySelectorAll('button')].find(b => b.textContent?.trim() === text)
const settle = () => act(async () => { return new Promise<void>(resolve => setTimeout(resolve, 26)) })
async function click(text: string) {
  expect(button(text), text).toBeTruthy()
  await act(async () => button(text)!.click())
  await settle()
}
const input = (name: string) => dialog().querySelector<HTMLInputElement>(`[data-entry-field="${name}"] input`)!
const fill = (field: HTMLInputElement, value: string) => act(async () => { fireEvent.change(field, { target: { value } }) })
const firstKey = () => fixture.create.mock.calls[0]?.[1]
async function open(sale = 'SYN-ORD-1', amount = '20') {
  await click('新建退款单')
  await fill(input('sale'), sale)
  await fill(input('amount'), amount)
  const trigger = getByRole(dialog(), 'combobox')
  await act(async () => { fireEvent.keyDown(trigger, { key: 'Enter' }) })
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(el => el.textContent?.includes('合成账户'))
  expect(option).toBeTruthy()
  await act(async () => option!.click())
  await settle()
}
async function render(key = 'first') {
  await act(async () => root.render(<QueryClientProvider client={cache}><MemoryRouter><RefundsPage key={key} /></MemoryRouter></QueryClientProvider>))
  await settle()
}
const previousScroll = Element.prototype.scrollIntoView
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  Element.prototype.scrollIntoView = vi.fn()
  vi.stubGlobal('crypto', webcrypto)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  localStorage.clear()
  vi.resetAllMocks()
  stubFinanceStorage()
  useAuthStore.getState().login('test', null, user)
  fixture.create.mockResolvedValue(response)
  fixture.accounts.mockResolvedValue([{ id: 9, name: '合成账户' }])
  fixture.check.mockResolvedValue(receipt('not_found'))
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  cache = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  await render()
})
afterEach(async () => {
  await act(async () => root.unmount())
  cache.clear()
  host.remove()
  vi.restoreAllMocks()
  useAuthStore.getState().logout()
  localStorage.clear()
  Element.prototype.scrollIntoView = previousScroll
  vi.unstubAllGlobals()
})

it('回包丢失后重开仍可按原键核对，成功后允许用户另建同金额独立退款草稿', async () => {
  fixture.create.mockRejectedValueOnce(network)
  await open()
  const note = dialog().querySelector<HTMLInputElement>('input[id$="-remark"]')!
  await fill(note, '合成敏感备注')
  await click('创建退款单')
  expect(firstKey()).toEqual(expect.any(String))
  expect(button('查询上次结果')).toBeTruthy()
  expect(input('sale').value).toBe('SYN-ORD-1')
  expect(input('amount').value).toBe('20')
  const stored = JSON.stringify(localStorage)
  expect(stored).toContain(firstKey())
  expect(stored).not.toMatch(/SYN-ORD-1|合成敏感备注|合成账户/)
  await render('reopen')
  await click('新建退款单')
  fixture.check.mockResolvedValueOnce(receipt('success'))
  await click('查询上次结果')
  expect(fixture.check).toHaveBeenCalledWith(firstKey(), 'refund.order.create', expect.anything())
  expect(fixture.create).toHaveBeenCalledOnce()
  expect(JSON.stringify(localStorage)).not.toContain(firstKey())
  if (button('取消')) await click('取消')
  await open()
  await click('创建退款单')
  expect(fixture.create).toHaveBeenCalledTimes(2)
  expect(fixture.create.mock.calls[1][1]).not.toBe(firstKey())
})

it.each([rejectAmount, rejectSale])('查无回执需明确按原内容重试，重试被拒 $code 不能当作原单失败，确认后才清除', async rejection => {
  fixture.create.mockRejectedValueOnce(network).mockRejectedValueOnce(rejection)
  await open()
  await click('创建退款单')
  await click('查询上次结果')
  expect(fixture.create).toHaveBeenCalledOnce()
  await click('按原内容重试')
  expect(fixture.create).toHaveBeenCalledTimes(2)
  expect(fixture.create.mock.calls[1][1]).toBe(firstKey())
  expect(button('查询上次结果')).toBeTruthy()
  fixture.check.mockResolvedValueOnce(receipt('success'))
  await click('查询上次结果')
  expect(button('查询上次结果')).toBeUndefined()
  expect(fixture.create).toHaveBeenCalledTimes(2)
})

it.each(['旧服务', '原单不符', '仍在处理', '过期'])('%s 不换键，也不把暂未确认显示为成功', async mode => {
  fixture.create.mockRejectedValueOnce(network)
  await open()
  await click('创建退款单')
  if (mode === '旧服务') fixture.check.mockResolvedValue({ status: 'not_found', data: null })
  if (mode === '原单不符') fixture.check.mockResolvedValue({ ...receipt('success'), resourceId: 55 })
  if (mode === '仍在处理') fixture.check.mockResolvedValue(receipt('pending'))
  if (mode === '过期') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + OPERATION_RETENTION_MS)
  await click('查询上次结果')
  expect(button('查询上次结果')).toBeTruthy()
  expect(button('按原内容重试')?.disabled ?? true).toBe(true)
  expect(JSON.stringify(localStorage)).toContain(firstKey())
  expect(fixture.create).toHaveBeenCalledOnce()
  expect(fixture.success).not.toHaveBeenCalled()
})

it('同一来源修改金额不能复用原键重开，另一销售单可单独提交', async () => {
  fixture.create.mockRejectedValueOnce(network)
  await open()
  await click('创建退款单')
  await click('取消')
  await open('syn-ord-1', '35')
  await click('创建退款单')
  expect(fixture.create).toHaveBeenCalledOnce()
  await click('取消')
  await open('SYN-ORD-2')
  await click('创建退款单')
  expect(fixture.create).toHaveBeenCalledTimes(2)
  expect(fixture.create.mock.calls[1][1]).not.toBe(firstKey())
  expect(JSON.stringify(localStorage)).toContain(firstKey())
})

it.each([rejectAmount, rejectSale])('首次可信拒绝 $code 可纠正后新提交，首次异常成功响应须核对', async rejection => {
  fixture.create.mockRejectedValueOnce(rejection).mockResolvedValueOnce({})
  await open()
  await click('创建退款单')
  expect(button('查询上次结果')).toBeUndefined()
  await fill(input('amount'), '10')
  await click('创建退款单')
  expect(fixture.create.mock.calls[1][1]).not.toBe(firstKey())
  expect(button('查询上次结果')).toBeTruthy()
  expect(fixture.success).not.toHaveBeenCalled()
})

it.each(['资金账户权限', '创建权限', '账户身份', '服务地址'])('%s 变化后不沿用原创建表单', async mode => {
  const base = getApiClientBaseURL()
  try {
    await open()
    const submit = button('创建退款单')!
    await act(async () => {
      if (mode === '账户身份') useAuthStore.getState().updateUser({ id: 45 })
      else if (mode === '服务地址') setApiClientBaseURL('/fixture-other')
      else useAuthStore.getState().updateUser({ permissions: permissions.filter(v =>
        v !== (mode === '资金账户权限' ? P.FINANCE_ACCOUNT_VIEW : P.REFUND_ORDER_CREATE)) })
    })
    await settle()
    await act(async () => submit.click())
    expect(fixture.create).not.toHaveBeenCalled()
    expect(document.body.textContent).not.toContain('合成账户')
  } finally { await act(async () => setApiClientBaseURL(base)) }
})

it('重开核对原请求未找到时，不能用另一单的内容重试', async () => {
  fixture.create.mockRejectedValueOnce(network)
  await open()
  await click('创建退款单')
  await click('取消')
  await open('SYN-ORD-2')
  await click('查询上次结果')
  await click('按原内容重试')
  expect(fixture.create).toHaveBeenCalledOnce()
  expect(JSON.stringify(localStorage)).toContain(firstKey())
})

it('手动复查发现仍在处理时不再展示此前查无记录的重试入口', async () => {
  fixture.create.mockRejectedValueOnce(network)
  await open()
  await click('创建退款单')
  await click('查询上次结果')
  expect(button('按原内容重试')).toBeTruthy()
  fixture.check.mockResolvedValueOnce(receipt('pending'))
  await click('查询上次结果')
  expect(button('按原内容重试')).toBeUndefined()
  expect(button('查询上次结果')).toBeTruthy()
})

it('同一窗口连续两次触发只写一次，其他窗口先确认后当前表单不能再次提交', async () => {
  fixture.create.mockRejectedValueOnce(network)
  await open()
  const submit = button('创建退款单')!
  await act(async () => { submit.click(); submit.click() })
  await settle()
  expect(fixture.create).toHaveBeenCalledOnce()
  const slot = Object.keys(localStorage).find(key => localStorage.getItem(key)?.includes(firstKey()))!
  expect(slot).toBeTruthy()
  const oldValue = localStorage.getItem(slot)
  await act(async () => {
    localStorage.removeItem(slot)
    window.dispatchEvent(new StorageEvent('storage', { key: slot, oldValue, newValue: null }))
  })
  await settle()
  expect(document.body.textContent).not.toContain('合成账户')
  await act(async () => submit.click())
  await settle()
  expect(fixture.create).toHaveBeenCalledOnce()
})

it('浏览器既无原生锁也无法领取备用锁时不提交退款，保留原稿', async () => {
  await open()
  stubFinanceStorage().options.abort = true
  await click('创建退款单')
  expect(fixture.create).not.toHaveBeenCalled()
  expect(input('sale').value).toBe('SYN-ORD-1')
})

it('无法可靠保存原请求时不发送退款创建请求', async () => {
  await open()
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('合成存储写入失败') })
  await click('创建退款单')
  expect(fixture.create).not.toHaveBeenCalled()
  expect(input('sale').value).toBe('SYN-ORD-1')
})

it('断线后不能接受无退款单号的异常成功回执', async () => {
  fixture.create.mockRejectedValueOnce(network)
  await open()
  await click('创建退款单')
  fixture.check.mockResolvedValueOnce({ ...receipt('success'), data: { id: 17 } })
  await click('查询上次结果')
  expect(button('查询上次结果')).toBeTruthy()
  expect(JSON.stringify(localStorage)).toContain(firstKey())
  expect(fixture.success).not.toHaveBeenCalled()
})

it('创建已发出后权限变化，迟到响应不污染其他账号，原账号仍可按原键核对', async () => {
  let done!: (result: typeof response) => void
  fixture.create.mockImplementationOnce(() => new Promise(resolve => { done = resolve }))
  await open()
  await click('创建退款单')
  expect(fixture.create).toHaveBeenCalledOnce()
  await act(async () => useAuthStore.getState().updateUser({ id: 49 }))
  await settle()
  await act(async () => done(response))
  await settle()
  await click('新建退款单')
  expect(button('查询上次结果')).toBeUndefined()
  expect(fixture.success).not.toHaveBeenCalled()
  expect(input('sale').value).toBe('')
  await act(async () => useAuthStore.getState().updateUser(user))
  await settle()
  await click('新建退款单')
  fixture.check.mockResolvedValueOnce(receipt('success'))
  await click('查询上次结果')
  expect(fixture.check).toHaveBeenCalledWith(firstKey(), 'refund.order.create', expect.anything())
  expect(fixture.create).toHaveBeenCalledOnce()
})

it('另一个窗口持有写锁时不排队补发，表单仍可修正', async () => {
  const lock = vi.fn(async (_name: string, _options: object, run: (held: null) => unknown) => run(null))
  vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { locks: { request: lock } }))
  await open()
  await click('创建退款单')
  expect(lock).toHaveBeenCalledWith(expect.any(String), { ifAvailable: true }, expect.anything())
  expect(fixture.create).not.toHaveBeenCalled()
  expect(input('sale').value).toBe('SYN-ORD-1')
})

it('断线后明确失败才释放原键，修改后按新意图提交', async () => {
  fixture.create.mockRejectedValueOnce(network)
  await open()
  await click('创建退款单')
  fixture.check.mockResolvedValueOnce(receipt('failed'))
  await click('查询上次结果')
  expect(button('查询上次结果')).toBeUndefined()
  await fill(input('amount'), '25')
  await click('创建退款单')
  expect(fixture.create).toHaveBeenCalledTimes(2)
  expect(fixture.create.mock.calls[1][1]).not.toBe(firstKey())
})
