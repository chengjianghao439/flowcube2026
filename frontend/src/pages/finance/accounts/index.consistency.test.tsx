// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import client, { setApiClientBaseURL } from '@/api/client'
import * as finance from '@/api/finance'
import { SectionVisibilityContext } from '@/components/layout/SectionVisibilityContext'
import { PERMISSIONS as P } from '@/lib/permission-codes'
import { useAuthStore } from '@/store/authStore'
import { useCompanyStore } from '@/store/companyStore'
import Page from './index'

const notices = vi.hoisted(() => ({ success: vi.fn(), warning: vi.fn(), error: vi.fn() }))
vi.mock('@/lib/toast', () => ({ toast: notices }))
const originalAdapter = client.defaults.adapter
const originalBase = client.defaults.baseURL
const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks')
const server = 'https://account.fixture.invalid/api'
const user = { id: 7, username: 'fixture', roleId: 2, roleName: '合成角色', realName: '测试', permissions: [P.FINANCE_ACCOUNT_VIEW] }
const accounts = ['合成现金', '合成银行', '合成停用'].map((name, i) => ({
  name, code: 'FA' + i, id: i + 1, type: 2, openingBalance: 100, currentBalance: 100, isActive: i < 2,
}))
const healthy = { checked: 3, mismatchCount: 0, mismatches: [] }
const mismatch = { id: 1, code: 'FA0', name: '合成现金', recorded: 100.0001, expected: 100 }
const transactions = {
  summary: { inAmount: 10.25, outAmount: 0 }, pagination: { total: 1, pageSize: 200, page: 1 },
  list: [{ accountId: 1, id: 11, partyName: '新到账', direction: 1, amount: 10.25, balanceAfter: 110.25, happenedAt: '2026-12-01' }],
}
let host: HTMLDivElement, root: Root, cache: QueryClient
const calls: { path: string; method?: string; auto?: false; params: Record<string, unknown>; aborted: () => boolean }[] = []
const read = { check: vi.fn(), active: vi.fn(), detail: vi.fn(), transactions: vi.fn() }
const pause = () => new Promise(resolve => setTimeout(resolve, 10))
const flush = async () => { await act(async () => { await pause() }) }
function defer() {
  let resolve!: (result: unknown) => void
  const pending = new Promise<unknown>(r => { resolve = r })
  return { resolve, pending }
}
function denied(status = 403) { throw Object.assign(new Error('合成查询失败'), { status }) }
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!
function button(name: string, index = 0) {
  return Array.from((dialog() || host).querySelectorAll('button')).filter(b => b.textContent?.trim() === name)[index]
}
async function click(name: string, index = 0, twice = false) {
  const target = button(name, index)
  expect(target, name).toBeTruthy()
  await act(async () => {
    target.click()
    if (twice) target.click()
    await pause()
  })
  await flush()
}
async function render(active = true) {
  await act(async () => root.render(<QueryClientProvider client={cache}>
    <SectionVisibilityContext.Provider value={active}><Page /></SectionVisibilityContext.Provider>
  </QueryClientProvider>))
  await flush()
}
async function permissions(...perms: string[]) {
  await act(async () => { useAuthStore.setState({ user: { ...user, permissions: perms } }) })
  await flush()
}
async function fill(selector: string, value: string) {
  const input = dialog().querySelector<HTMLInputElement>(selector)!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
async function options(index: number) {
  const trigger = dialog().querySelectorAll('[role="combobox"]')[index]
  await act(async () => { trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
  return Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
}
async function choose(index: number, name: string) {
  const match = (await options(index)).find(el => el.textContent?.startsWith(name))
  expect(match, name).toBeTruthy()
  await act(async () => match!.click())
  await flush()
}
async function filter() {
  await permissions(P.FINANCE_ACCOUNT_VIEW, P.FINANCE_ACCOUNT_ADJUST)
  await click('查询')
  await fill('[id$="-keyword"]', '合成现金')
  await click('查询')
  expect(host.textContent).toContain('合成现金')
  expect(host.textContent).not.toContain('合成银行')
}
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  Element.prototype.scrollIntoView = vi.fn()
  vi.resetAllMocks()
  Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: vi.fn() } })
  calls.length = 0
  read.check.mockResolvedValue(healthy)
  read.active.mockResolvedValue(accounts.slice(0, 2))
  read.detail.mockImplementation((id: number) => ({ ...accounts[id - 1], currentBalance: id === 1 ? 110.25 : 222 }))
  read.transactions.mockResolvedValue(transactions)
  localStorage.clear()
  setApiClientBaseURL(server)
  useCompanyStore.setState({ companyId: 1 })
  useAuthStore.getState().login('fixture', null, user)
  client.defaults.adapter = async config => {
    const path = config.url!.replace('/finance/accounts', '')
    calls.push({ path, method: config.method, params: { ...config.params }, auto: config.automaticReplay, aborted: () => !!config.signal?.aborted })
    let data: unknown
    try {
      if (config.method !== 'get') throw Error('禁止写入')
      switch (path) {
        case '': data = { list: config.params?.keyword ? accounts.slice(0, 1) : accounts, fundRequestVersion: 1 }; break
        case '/consistency': data = await read.check(); break
        case '/active': data = await read.active(); break
        case '/transactions': data = await read.transactions(config.params.accountId); break
        case '/1':
        case '/2':
        case '/3': data = await read.detail(Number(path.slice(1))); break
        default: throw Error('未预期请求')
      }
    } catch (e) {
      throw Object.assign(new Error('合成查询失败'), {
        config, response: { status: (e as { status: number }).status || 503, data: { success: false, message: '合成查询失败' } },
      })
    }
    return { config, headers: {}, status: 200, statusText: 'OK', data: { success: true, data } }
  }
  cache = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60000 } } })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  await render()
})
afterEach(async () => {
  await act(async () => root.unmount())
  cache.clear()
  host.remove()
  vi.restoreAllMocks()
  client.defaults.adapter = originalAdapter
  setApiClientBaseURL(originalBase!)
  useAuthStore.setState({ user: null })
  useCompanyStore.setState({ companyId: 1 })
  localStorage.clear()
  vi.unstubAllGlobals()
  expect(navigator.locks.request).not.toHaveBeenCalled()
  if (originalLocks) Object.defineProperty(navigator, 'locks', originalLocks)
  else Reflect.deleteProperty(navigator, 'locks')
  expect(calls.filter(c => c.method !== 'get')).toEqual([])
})

test('仅账户查看者可自检全部未删除账户，单次双击只查一次，不受筛选或账套限制', async () => {
  expect(button('内部互转')).toBeUndefined()
  await click('查询')
  await fill('[id$="-keyword"]', '合成现金')
  await click('查询')
  await click('余额自检', 0, true)
  expect(read.check).toHaveBeenCalledTimes(1)
  const request = calls.find(c => c.path === '/consistency')
  expect(request?.params).toEqual({ resultFormat: 'counts' })
  expect(request?.auto).toBe(false)
  expect(notices.success).toHaveBeenCalledWith(expect.stringMatching(/3 个.*余额与流水.*一致/))
  expect(notices.error).not.toHaveBeenCalled()
})

test('按实库契约使用服务端差异数，不能二次取整抹去历史尾差或按屏幕条数截断', async () => {
  read.check.mockResolvedValueOnce({ checked: 5001, mismatchCount: 1, mismatches: [mismatch] })
    .mockResolvedValueOnce({ checked: 5001, mismatchCount: 5001, mismatches: Array.from({ length: 5001 }, (_, i) => ({ ...mismatch, id: i + 1 })) })
  await click('余额自检')
  expect(notices.warning).toHaveBeenLastCalledWith(expect.stringMatching(/1 个账户.*差异/))
  await click('余额自检')
  expect(notices.warning).toHaveBeenLastCalledWith(expect.stringMatching(/5001 个账户.*差异/))
  expect(notices.success).not.toHaveBeenCalled()
  expect(JSON.stringify(notices.warning.mock.calls)).not.toContain(mismatch.name)
})

test('没有账户时提供明确空结果', async () => {
  read.check.mockResolvedValue({ checked: 0, mismatchCount: 0, mismatches: [] })
  await click('余额自检')
  expect(notices.warning).toHaveBeenCalledWith(expect.stringContaining('没有可核对'))
  expect(notices.success).not.toHaveBeenCalled()
})

test.each([
  ['未知服务', { healthy: true, accounts: [] }], ['空对象', {}], ['缺失结果', null],
  ['总数不符', { checked: 0, mismatchCount: 1, mismatches: [mismatch] }],
  ['漏项', { ...healthy, mismatchCount: 1 }], ['计数格式错误', { ...healthy, checked: '3' }],
  ['伪零', { ...healthy, mismatches: [mismatch] }], ['无效明细', { ...healthy, mismatchCount: 1, mismatches: [null] }],
])('%s 时不能宣称核对成功或显示脚本错误', async (_, data) => {
  read.check.mockResolvedValue(data)
  await click('余额自检')
  expect(notices.error).toHaveBeenCalledWith(expect.stringMatching(/无法核对|核对失败/))
  expect(notices.success).not.toHaveBeenCalled()
  expect(notices.warning).not.toHaveBeenCalled()
})

test.each([403, 503])('自检 %i 可以手工重试', async status => {
  read.check.mockImplementationOnce(() => denied(status))
  await click('余额自检')
  expect(notices.error).toHaveBeenCalledTimes(1)
  expect(notices.success).not.toHaveBeenCalled()
  await click('余额自检')
  expect(notices.success).toHaveBeenCalledTimes(1)
})

test.each(['公司', '重登', '换人', '换服务', '撤权', '页签隐藏'])('%s 后的自检晚回不能展示，恢复后可再次核对', async transition => {
  const task = defer()
  read.check.mockReturnValueOnce(task.pending)
  await click('余额自检')
  const previous = calls.find(c => c.path === '/consistency')!
  expect(button('核对中…').disabled).toBe(true)
  if (transition === '公司') {
    await act(async () => { useCompanyStore.getState().setCompany(2) })
    await act(async () => { useCompanyStore.getState().setCompany(1) })
  } else if (transition === '重登' || transition === '换人') {
    await act(async () => { useAuthStore.getState().login('fixture-2', null, { ...user, id: transition === '重登' ? user.id : 8 }) })
  } else if (transition === '换服务') {
    await act(async () => setApiClientBaseURL('https://second.fixture.invalid/api'))
  } else if (transition === '撤权') {
    await permissions(P.FINANCE_ACCOUNT_ADJUST)
    expect(button('余额自检')).toBeUndefined()
    expect(host.textContent).not.toContain('合成现金')
    await permissions(P.FINANCE_ACCOUNT_VIEW)
  } else {
    await render(false)
    await render()
  }
  await flush()
  expect(previous.aborted()).toBe(true)
  await click('余额自检')
  await act(async () => task.resolve({ ...healthy, mismatchCount: 1, mismatches: [mismatch] }))
  await flush()
  expect(notices.success).toHaveBeenCalledTimes(1)
  expect(notices.error).not.toHaveBeenCalled()
  expect(notices.warning).not.toHaveBeenCalled()
})

test.each(['详情', '流水'])('%s 读取失败和重试时都不显示列表的旧余额，重试重读两份结果', async failure => {
  const failing = failure === '详情' ? read.detail : read.transactions
  failing.mockImplementationOnce(() => denied(503))
  await click('流水')
  expect(dialog().textContent).toContain('账户流水加载失败')
  expect(dialog().textContent).not.toContain('100.00')
  const task = defer()
  read.detail.mockReturnValueOnce(task.pending)
  await act(async () => button('重试').click())
  await flush()
  expect(dialog().textContent).not.toContain('新到账')
  expect(dialog().textContent).not.toContain('100.00')
  await act(async () => task.resolve({ ...accounts[0], currentBalance: 110.25 }))
  await flush()
  expect(dialog().textContent).toMatch(/当前余额\s*¥110\.25/)
  expect(dialog().textContent).toContain('新到账')
  expect(read.detail).toHaveBeenCalledTimes(2)
  expect(read.transactions).toHaveBeenCalledTimes(2)
  await click('关闭')
  await click('流水')
  expect(read.detail).toHaveBeenCalledTimes(3)
  expect(read.transactions).toHaveBeenCalledTimes(3)
})

test.each(['账户', '明细', '余额', '空单'])('返回不相符的%s 时隐藏结果', async mismatchKind => {
  if (mismatchKind === '账户') read.detail.mockResolvedValueOnce(accounts[1])
  if (mismatchKind === '余额') read.detail.mockResolvedValueOnce({ ...accounts[0], currentBalance: null })
  if (mismatchKind === '明细') read.transactions.mockResolvedValueOnce({ ...transactions, list: [{ ...transactions.list[0], accountId: 2 }] })
  if (mismatchKind === '空单') read.detail.mockResolvedValueOnce(null)
  await click('流水')
  expect(dialog().textContent).toContain('账户流水加载失败')
  expect(dialog().textContent).not.toContain('新到账')
  expect(dialog().textContent).not.toContain('100.00')
})

test('关单后延迟流水不会覆盖其他账户，撤权关闭窗口且不恢复旧余额', async () => {
  const wait = defer()
  read.transactions.mockReturnValueOnce(wait.pending).mockResolvedValueOnce({ ...transactions, list: [], pagination: { total: 0 } })
  await click('流水')
  await click('关闭')
  await click('流水', 1)
  await act(async () => wait.resolve(transactions))
  await flush()
  expect(dialog().textContent).toMatch(/当前余额\s*¥222\.00/)
  expect(dialog().textContent).not.toContain('新到账')
  await permissions()
  expect(dialog()).toBeNull()
  expect(host.textContent).not.toContain('合成现金')
  await permissions(P.FINANCE_ACCOUNT_VIEW)
  expect(dialog()).toBeNull()
})

test.each(['内部互转', '其他收支'])('筛选账户后打开%s 仍可选择所有启用账户，不显示停用项', async action => {
  await filter()
  await click(action)
  const first = await options(0)
  expect(first.map(i => i.textContent)).toEqual([expect.stringContaining('合成现金'), expect.stringContaining('合成银行')])
  expect(read.active).toHaveBeenCalledTimes(1)
  await act(async () => first[0].click())
  await flush()
  if (action === '内部互转') {
    const target = await options(1)
    expect(target.map(i => i.textContent)).toEqual(['合成银行'])
    await act(async () => target[0].click())
  }
  await click('取消')
  expect(host.textContent).not.toContain('合成银行')
})

test('选项加载失败不沿用旧余额，手工重读后停用账户不能继续互转，原金额草稿保留', async () => {
  await filter()
  await click('内部互转')
  await choose(0, '合成现金')
  await choose(1, '合成银行')
  await fill('[id$="-transfer-amount"]', '8')
  await click('取消')
  read.active.mockImplementationOnce(() => denied(503)).mockResolvedValueOnce([accounts[0]])
  await click('内部互转')
  expect(dialog().textContent).toContain('可用账户加载失败')
  expect(button('重试').form).toBeNull()
  expect(dialog().textContent).not.toContain('100.00')
  expect(button('确认互转').disabled).toBe(true)
  await click('重试')
  expect(dialog().querySelector<HTMLInputElement>('[id$="-transfer-amount"]')?.value).toBe('8')
  expect(button('确认互转').disabled).toBe(true)
  expect(read.active).toHaveBeenCalledTimes(3)
})

test('未筛选时沿用完整列表，改变转出账户不能继续向同一账户互转', async () => {
  await permissions(P.FINANCE_ACCOUNT_VIEW, P.FINANCE_ACCOUNT_ADJUST)
  await click('内部互转')
  await choose(0, '合成现金')
  await choose(1, '合成银行')
  await fill('[id$="-transfer-amount"]', '8')
  expect(button('确认互转').disabled).toBe(false)
  await choose(0, '合成银行')
  expect(button('确认互转').disabled).toBe(true)
  expect(read.active).not.toHaveBeenCalled()
})

test('无筛选首笔流水与当前余额相差一分时保留两种读数，手工重读两份结果', async () => {
  read.detail.mockResolvedValueOnce({ ...accounts[0], currentBalance: 110.26 })
  await click('流水')
  expect(dialog().textContent).toMatch(/当前余额\s*¥110\.26/)
  expect(dialog().textContent).toMatch(/最新一笔流水.*¥110\.25.*与当前余额不同/)
  expect(dialog().textContent).toContain('余额自检')
  expect(dialog().textContent).toContain('新到账')
  await click('重新加载')
  expect(read.detail).toHaveBeenCalledTimes(2)
  expect(read.transactions).toHaveBeenCalledTimes(2)
  expect(dialog().textContent).toMatch(/当前余额\s*¥110\.25/)
  expect(dialog().textContent).not.toContain('与当前余额不同')
  expect(button('重新加载')).toBeUndefined()
})

test.each([
  ['历史尾差', 110.2549, 110.25, 1],
  ['负零', -0.0001, 0, 1],
  ['首笔余额缺失', 111, null, 1],
] as const)('流水%s 不误报余额差异', async (_, currentBalance, balanceAfter, page) => {
  read.detail.mockResolvedValueOnce({ ...accounts[0], currentBalance })
  read.transactions.mockResolvedValueOnce({
    ...transactions, list: [{ ...transactions.list[0], balanceAfter }], pagination: { page, total: 1, pageSize: 200 },
  })
  await click('流水')
  expect(dialog().textContent).toContain('新到账')
  expect(dialog().textContent).not.toContain('与当前余额不同')
  expect(button('重新加载')).toBeUndefined()
})

test('流水非首页不误报余额差异', async () => {
  // 正常客户端会自动取齐并归一为第一页，单独从 API 边界注入非首页快照。
  vi.spyOn(finance, 'getAccountTransactionsApi').mockResolvedValueOnce({
    ...transactions, pagination: { page: 2, total: 2, pageSize: 1 },
    list: [{ ...transactions.list[0], direction: 1, bizType: 10, directionName: '收入', bizTypeName: '其他收支', createdAt: '2026-12-01' }],
  })
  read.detail.mockResolvedValueOnce({ ...accounts[0], currentBalance: 120 })
  await click('流水')
  expect(dialog().textContent).toContain('新到账')
  expect(dialog().textContent).not.toContain('与当前余额不同')
  expect(button('重新加载')).toBeUndefined()
})

test('停用账户仍能查询实际期初和空流水，不参与可用账户选择', async () => {
  read.transactions.mockResolvedValueOnce({ list: [], pagination: { page: 1, pageSize: 200, total: 0 }, summary: { inAmount: 0, outAmount: 0 } })
  await click('流水', 2)
  expect(dialog().textContent).toContain('该账户还没有流水')
  expect(dialog().textContent).toMatch(/当前余额\s*¥222\.00/)
  expect(dialog().textContent).not.toContain('与当前余额不同')
  expect(button('重新加载')).toBeUndefined()
  await click('关闭')
  await permissions(P.FINANCE_ACCOUNT_VIEW, P.FINANCE_ACCOUNT_ADJUST)
  await click('其他收支')
  const choices = await options(0)
  expect(choices.map(x => x.textContent)).toEqual(['合成现金', '合成银行'])
  await act(async () => choices[0].click())
})

test.each(['公司', '撤权'])('同轮%s切回也不能恢复检查中的旧结果', async kind => {
  const task = defer()
  read.check.mockReturnValueOnce(task.pending)
  await click('余额自检')
  await act(async () => {
    if (kind === '公司') {
      useCompanyStore.getState().setCompany(2)
      useCompanyStore.getState().setCompany(1)
    } else {
      useAuthStore.setState({ user: { ...user, permissions: [] } })
      useAuthStore.setState({ user })
    }
  })
  await act(async () => task.resolve(healthy))
  await flush()
  expect(calls.find(c => c.path === '/consistency')?.aborted()).toBe(true)
  expect(notices.success).not.toHaveBeenCalled()
  expect(notices.warning).not.toHaveBeenCalled()
  expect(notices.error).not.toHaveBeenCalled()
  expect(button('余额自检').disabled).toBe(false)
})

test('筛选后候选账户不完整时提示重读，不提交业务表单', async () => {
  read.active.mockResolvedValueOnce({ list: accounts })
  await filter()
  await click('其他收支')
  expect(dialog().textContent).toContain('可用账户加载失败')
  expect(button('重试').form).toBeNull()
  expect(button('确认登记').disabled).toBe(true)
  await click('重试')
  await choose(0, '合成银行')
  expect(dialog().textContent).not.toContain('加载失败')
})
