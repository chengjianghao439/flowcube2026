// @vitest-environment jsdom
import { webcrypto } from 'node:crypto'
import { stubFinanceStorage } from '@/test/financeStorage'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { getApiClientBaseURL, setApiClientBaseURL, ApiClientError } from '@/api/client'
import { OPERATION_RETENTION_MS } from '@/lib/criticalTerminalStorage'
import { useAuthStore } from '@/store/authStore'
import { PERMISSIONS as P } from '@/lib/permission-codes'
import ExpenseClaimsPage from './index'

const api = vi.hoisted(() => ({
  list: vi.fn(), detail: vi.fn(), categories: vi.fn(), accounts: vi.fn(), pay: vi.fn(), check: vi.fn(),
  success: vi.fn(), error: vi.fn(), warning: vi.fn(),
}))
vi.mock('@/api/finance', () => ({
  getExpenseClaimsApi: api.list, getExpenseClaimApi: api.detail, getExpenseCategoriesApi: api.categories,
  getActiveAccountsApi: api.accounts, payExpenseClaimApi: api.pay,
}))
vi.mock('@/api/operation-requests', () => ({ getOperationRequestStatusApi: api.check }))
vi.mock('@/lib/toast', () => ({ toast: { success: api.success, error: api.error, warning: api.warning } }))

const permissions = [P.FINANCE_EXPENSE_VIEW, P.FINANCE_EXPENSE_VIEW_ALL, P.FINANCE_EXPENSE_PAY, P.FINANCE_ACCOUNT_VIEW]
const user = { id: 61, roleId: 9, username: 'synthetic', realName: '合成出纳', roleName: '财务', permissions }
const claim = { id: 85, claimNo: 'SYN-EXP-R85', applicantId: 92, applicantName: '合成申请人', status: 3, statusName: '已批准', totalAmount: 86.42 }
const second = { ...claim, id: 86, claimNo: 'SYN-EXP-R86', totalAmount: 73.99, applicantId: user.id }
const account = { id: 8273, name: 'SYN-ACC-A27', accountNo: 'SYN-BANK', currentBalance: 873.61, isActive: true }
const other = { ...account, id: 8284, name: 'SYN-ACC-A28' }
const uncertain = new ApiClientError({ code: 'NETWORK_ERROR', message: '合成断线' })
const forbidden = new ApiClientError({ status: 403, code: 'PERMISSION_DENIED', message: '合成拒绝' })
const paid = (row = claim) => ({ id: row.id, status: 4, amount: row.totalAmount })
const ack = (status = 'success', row = claim) => ({
  expenseRequestVersion: 1, status, message: '',
  ...(status === 'success' ? { resourceType: 'expense_claim', resourceId: row.id, data: paid(row) } : { data: null }),
})
const button = (label: string) => [...document.querySelectorAll('button')].find(el => el.textContent?.trim() === label)
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')
const picker = () => dialog()?.querySelector<HTMLButtonElement>('[role="combobox"]')
const check = () => button('查询上次结果')
const firstKey = () => api.pay.mock.calls[0][2]
const settle = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) }) }
const click = async (el: HTMLElement | undefined | null, key?: string) => {
  expect(el).toBeTruthy()
  await act(async () => { if (key) el!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })); else el!.click() })
  await settle()
}
async function open(index = 0) {
  const menus = () => document.querySelectorAll<HTMLButtonElement>('button[aria-label^="更多操作 SYN-EXP-R"]')
  await vi.waitFor(() => expect(menus().length).toBeGreaterThan(index))
  await click(menus()[index], 'ArrowDown')
  const action = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(el => el.textContent === '付款')
  await vi.waitFor(() => expect(action()).toBeDefined())
  await click(action())
  await vi.waitFor(() => expect(dialog()).toBeTruthy())
  await settle()
}
async function select(name = account.name) {
  await vi.waitFor(() => expect(picker()?.disabled).toBe(false))
  await click(picker(), 'Enter')
  await click([...document.querySelectorAll<HTMLElement>('[role="option"]')].find(el => el.textContent?.includes(name)))
  expect(button('确认付款')?.disabled).toBe(false)
}
async function submit(index = 0) {
  await open(index)
  await select()
  await click(button('确认付款'))
  await vi.waitFor(() => expect(api.pay).toHaveBeenCalled())
  await settle()
}
async function change(next: string[]) {
  await act(async () => { useAuthStore.getState().updateUser({ permissions: next }) })
  await settle()
}
const stored = () => Object.keys(localStorage).filter(k => k.startsWith('flowcube-expense-pay-v1:'))
const previousScroll = Element.prototype.scrollIntoView
const previousBase = getApiClientBaseURL()
let host: HTMLDivElement, root: Root, client: QueryClient
async function mount() {
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  await act(async () => root.render(<MemoryRouter><QueryClientProvider client={client}><ExpenseClaimsPage /></QueryClientProvider></MemoryRouter>))
  await settle()
}
async function unmount() {
  await act(async () => root.unmount())
  client.clear()
  host.remove()
}
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  Element.prototype.scrollIntoView = vi.fn()
  vi.stubGlobal('crypto', webcrypto)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  localStorage.clear()
  vi.resetAllMocks()
  stubFinanceStorage()
  useAuthStore.setState({ user, isAuthenticated: true, sessionGeneration: 5 })
  api.list.mockImplementation(async () => {
    const actor = useAuthStore.getState().user!
    const list = [claim, second].filter(c => c.applicantId === actor.id || actor.permissions?.includes(P.FINANCE_EXPENSE_VIEW_ALL))
    return { list, pagination: { total: list.length } }
  })
  api.detail.mockImplementation(async id => ({ ...(id === claim.id ? claim : second), items: [] }))
  api.categories.mockResolvedValue([])
  api.accounts.mockResolvedValue([account, other])
  api.pay.mockRejectedValue(uncertain)
  api.check.mockResolvedValue(ack('pending'))
  await mount()
})
afterEach(async () => {
  await unmount()
  setApiClientBaseURL(previousBase)
  useAuthStore.getState().logout()
  localStorage.clear()
  Element.prototype.scrollIntoView = previousScroll
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('打开后撤回账户查看，不保留旧余额、旧选项和付款入口，恢复时重新读账户', async () => {
  await open()
  await select()
  await change(permissions.filter(code => code !== P.FINANCE_ACCOUNT_VIEW))
  expect(document.body.textContent).not.toContain(account.name)
  expect(document.body.textContent).not.toContain('873.61')
  expect(button('确认付款')).toBeUndefined()
  await change(permissions)
  expect(dialog()).toBeNull()
  api.accounts.mockResolvedValue([other])
  await open()
  await select(other.name)
  expect(dialog()?.textContent).not.toContain(account.name)
  expect(api.pay).not.toHaveBeenCalled()
})

it('撤回付款和全部查看后不显示他人报销的待核信息，单独恢复付款不弹回旧窗口', async () => {
  await submit()
  expect(check()).toBeDefined()
  await change([P.FINANCE_EXPENSE_VIEW])
  expect(dialog()).toBeNull()
  expect(document.body.textContent).not.toContain(claim.claimNo)
  expect(document.body.textContent).not.toContain('86.42')
  expect(check()).toBeUndefined()
  await change([P.FINANCE_EXPENSE_VIEW, P.FINANCE_EXPENSE_PAY, P.FINANCE_ACCOUNT_VIEW])
  expect(dialog()).toBeNull()
  expect(check()).toBeUndefined()
  await change(permissions)
  api.check.mockResolvedValue(ack())
  await click(check())
  expect(api.check.mock.calls[0].slice(0, 2)).toEqual([firstKey(), 'expense.pay.85'])
  expect(stored()).toHaveLength(0)
})

it('断线后锁定原账户，未知回执、未升级服务查无记录和错配不重新付款', async () => {
  await submit()
  expect(picker()?.disabled).toBe(true)
  for (const receipt of [ack('pending'), { status: 'not_found' }, ack('success', second), { ...ack(), data: { ...paid(), amount: 1 } }]) {
    api.check.mockResolvedValueOnce(receipt)
    await click(check())
    expect(check()).toBeTruthy()
    expect(button('按原账户重试')?.disabled).not.toBe(false)
    expect(api.pay).toHaveBeenCalledOnce()
  }
})

it('第二张成功后第一张断线的待核记录和精确动作仍在，分别使用不同键', async () => {
  await submit()
  await click(button('取消'))
  api.pay.mockResolvedValueOnce(paid(second))
  await submit(1)
  expect(api.pay.mock.calls[1][2]).not.toBe(firstKey())
  expect(dialog()).toBeNull()
  api.check.mockResolvedValue(ack())
  await click(check())
  expect(api.check.mock.calls[0].slice(0, 2)).toEqual([firstKey(), 'expense.pay.85'])
  expect(stored()).toHaveLength(0)
})

it('旧回执迟到不能关闭另一张未提交的付款窗口', async () => {
  await submit()
  await click(button('取消'))
  let resolve!: (v: unknown) => void
  api.check.mockImplementationOnce(() => new Promise(r => { resolve = r }))
  await click(check())
  await open(1)
  await select(other.name)
  await act(async () => { resolve(ack()) })
  await settle()
  expect(dialog()?.textContent).toContain(second.claimNo)
  expect(dialog()?.textContent).toContain(other.name)
  expect(api.pay).toHaveBeenCalledOnce()
})

it('只有受支持的未找到结果才可在复查后由用户按原账户原键重试，重试 403 保留原键', async () => {
  await submit()
  api.check.mockResolvedValue(ack('not_found'))
  await click(check())
  api.pay.mockRejectedValueOnce(forbidden)
  await click(button('按原账户重试'))
  expect(api.check).toHaveBeenCalledTimes(2)
  expect(api.pay.mock.calls[1].slice(0, 3)).toEqual([claim.id, { accountId: account.id }, firstKey()])
  expect(check()).toBeTruthy()
  api.check.mockResolvedValue(ack())
  await click(check())
  expect(api.check.mock.calls.at(-1)?.[0]).toEqual(firstKey())
  expect(api.pay).toHaveBeenCalledTimes(2)
  expect(check()).toBeUndefined()
})

it('本人仅剩查看仍能核对，用户和服务器切换不共享请求，回到原账号恢复原键', async () => {
  await submit(1)
  expect(stored()).toHaveLength(1)
  const slot = stored()[0]
  const raw = localStorage.getItem(slot)!
  for (const value of [second.claimNo, second.applicantName, String(second.totalAmount), user.username, account.name, account.accountNo, String(account.currentBalance)]) {
    expect(raw + slot).not.toContain(value)
  }
  expect(raw).not.toMatch(/"(?:accountId|claimNo|amount|name|applicantId)":/)
  await unmount()
  useAuthStore.setState({ user: { ...user, id: 62 }, sessionGeneration: 6 })
  await mount()
  expect(check()).toBeUndefined()
  await act(async () => { setApiClientBaseURL('/api-synthetic'); useAuthStore.setState({ user, sessionGeneration: 7 }) })
  await settle()
  expect(check()).toBeUndefined()
  await act(async () => { setApiClientBaseURL(previousBase) })
  await change([P.FINANCE_EXPENSE_VIEW])
  expect(check()).toBeTruthy()
  api.check.mockResolvedValue(ack('success', second))
  await click(check())
  expect(api.check.mock.calls[0].slice(0, 2)).toEqual([firstKey(), 'expense.pay.86'])
  expect(stored()).toHaveLength(0)
})

it('刷新后按原账户恢复，过期只能核对，不能重开或换键', async () => {
  await submit()
  await unmount()
  await mount()
  await open()
  await vi.waitFor(() => expect(picker()?.textContent).toContain(account.name))
  expect(picker()?.disabled).toBe(true)
  api.check.mockResolvedValue(ack('not_found'))
  const later = Date.now() + OPERATION_RETENTION_MS
  vi.spyOn(Date, 'now').mockReturnValue(later)
  await click(check())
  expect(button('按原账户重试')?.disabled).not.toBe(false)
  expect(stored()).toHaveLength(1)
  expect(api.pay).toHaveBeenCalledOnce()
})

it('账户变化和重新读取 403 不允许用旧余额及旧账户付款', async () => {
  await open()
  await select()
  api.accounts.mockResolvedValueOnce([{ ...account, currentBalance: 5 }])
  await click(button('确认付款'))
  expect(api.pay).not.toHaveBeenCalled()
  expect(dialog()?.textContent).toContain('5.00')
  api.accounts.mockRejectedValue(forbidden)
  await click(button('确认付款'))
  if (button('仍然付款')) await click(button('仍然付款'))
  expect(dialog()?.textContent).not.toContain(account.name)
  expect(button('确认付款')?.disabled).not.toBe(false)
  expect(api.pay).not.toHaveBeenCalled()
})

it('不能协调窗口时不发送付款，恢复后可按原表单重试', async () => {
  await open()
  await select()
  const db = stubFinanceStorage()
  db.options.fail = true
  await click(button('确认付款'))
  expect(api.pay).not.toHaveBeenCalled()
  expect(stored()).toHaveLength(0)
  db.options.fail = false
  await click(button('确认付款'))
  expect(api.pay).toHaveBeenCalledOnce()
})

it('本地记录写入失败绝不出款，首次确定的业务拒绝允许重新选择', async () => {
  await open()
  await select()
  const original = Storage.prototype.setItem
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    if (key.startsWith('flowcube-expense-pay-v1:')) throw new Error('存储不可用')
    original.call(this, key, value)
  })
  await click(button('确认付款'))
  expect(api.pay).not.toHaveBeenCalled()
  write.mockRestore()
  api.pay.mockRejectedValueOnce(new ApiClientError({ status: 400, code: 'VALIDATION_ERROR', message: '合成拒绝' }))
  await click(button('确认付款'))
  expect(api.pay).toHaveBeenCalledOnce()
  expect(stored()).toHaveLength(0)
  expect(check()).toBeUndefined()
  expect(picker()?.disabled).toBe(false)
})

it('迟到的付款结果在撤权后不展示内容，授权恢复时仅核查原键', async () => {
  let resolve!: (v: unknown) => void
  api.pay.mockImplementationOnce(() => new Promise(r => { resolve = r }))
  await submit()
  await change([P.FINANCE_EXPENSE_VIEW])
  await act(async () => { resolve(paid()) })
  await settle()
  expect(api.success).not.toHaveBeenCalled()
  expect(check()).toBeUndefined()
  await change(permissions)
  api.check.mockResolvedValue(ack())
  await click(check())
  expect(api.check.mock.calls[0][0]).toBe(firstKey())
  expect(api.pay).toHaveBeenCalledOnce()
})

it('旧服务有完整同单成功回执仍可确认，明确失败仅支持新版响应', async () => {
  await submit()
  api.check.mockResolvedValueOnce({ ...ack('failed'), expenseRequestVersion: undefined })
    .mockResolvedValueOnce({ ...ack(), expenseRequestVersion: undefined })
  await click(check())
  expect(check()).toBeTruthy()
  await click(check())
  expect(check()).toBeUndefined()
  expect(stored()).toHaveLength(0)
  await submit(1)
  api.check.mockResolvedValueOnce(ack('failed'))
  await click(check())
  expect(picker()?.disabled).toBe(false)
  expect(stored()).toHaveLength(0)
  expect(api.pay).toHaveBeenCalledTimes(2)
})

it('付款前复核审批状态、金额和本人归属，原单变化时不提交', async () => {
  await open()
  await select()
  for (const override of [{ status: 4 }, { totalAmount: 94 }, { applicantId: 77 }, { claimNo: 'SYN-DIFFERENT' }]) {
    api.detail.mockResolvedValueOnce({ ...claim, ...override })
    await click(button('确认付款'))
    expect(api.pay).not.toHaveBeenCalled()
    expect(stored()).toHaveLength(0)
  }
})

it('资金不足须二次确认，余额再次变化须重新确认', async () => {
  api.accounts.mockResolvedValue([{ ...account, currentBalance: 3 }])
  await open()
  await select()
  await click(button('确认付款'))
  expect(button('仍然付款')).toBeTruthy()
  expect(api.pay).not.toHaveBeenCalled()
  api.accounts.mockResolvedValue([{ ...account, currentBalance: 7 }])
  await click(button('仍然付款'))
  expect(button('仍然付款')).toBeUndefined()
  expect(api.pay).not.toHaveBeenCalled()
  await click(button('确认付款'))
  api.pay.mockResolvedValueOnce(paid())
  await click(button('仍然付款'))
  expect(api.pay).toHaveBeenCalledOnce()
  expect(dialog()).toBeNull()
})

it('首笔付款回查迟到时另一笔断线，两笔结果互不覆盖', async () => {
  await submit()
  await click(button('取消'))
  let resolve!: (v: unknown) => void
  api.check.mockImplementationOnce(() => new Promise(r => { resolve = r }))
  await click(check())
  try {
    await submit(1)
    await vi.waitFor(() => expect(api.pay).toHaveBeenCalledTimes(2))
  } finally {
    await act(async () => { resolve(ack()) })
    await settle()
  }
  expect(dialog()?.textContent).toContain(second.claimNo)
  expect(JSON.parse(localStorage.getItem(stored()[0])!)).toHaveLength(1)
  api.check.mockResolvedValueOnce(ack('success', second))
  await click(check())
  expect(api.check.mock.calls[1].slice(0, 2)).toEqual([api.pay.mock.calls[1][2], 'expense.pay.86'])
  expect(stored()).toHaveLength(0)
})

it('原窗口发现另一窗口已经处理本单时取消旧确认', async () => {
  await submit()
  const key = stored()[0]
  const oldValue = localStorage.getItem(key)
  await act(async () => {
    localStorage.removeItem(key)
    window.dispatchEvent(new StorageEvent('storage', { key, oldValue, newValue: null }))
  })
  await settle()
  expect(dialog()).toBeNull()
  expect(check()).toBeUndefined()
  expect(api.pay).toHaveBeenCalledOnce()
})

it('本地待核记录损坏时不覆盖旧值，不重新发起付款', async () => {
  await submit()
  const key = stored()[0]
  await act(async () => {
    const oldValue = localStorage.getItem(key)
    localStorage.setItem(key, '{')
    window.dispatchEvent(new StorageEvent('storage', { key, oldValue, newValue: '{' }))
  })
  await settle()
  await open()
  expect(button('确认付款')?.disabled).toBe(true)
  expect(localStorage.getItem(key)).toBe('{')
  expect(api.pay).toHaveBeenCalledOnce()
})

it('同一批次撤权又恢复也要废弃旧窗口及迟到的账户列表', async () => {
  let resolve!: (v: unknown) => void
  api.accounts.mockImplementationOnce(() => new Promise(r => { resolve = r }))
  await open()
  await act(async () => {
    useAuthStore.getState().updateUser({ permissions: [P.FINANCE_EXPENSE_VIEW] })
    useAuthStore.getState().updateUser({ permissions })
  })
  await act(async () => { resolve([account]) })
  await settle()
  expect(dialog()).toBeNull()
  api.accounts.mockResolvedValueOnce([other])
  await open()
  await select(other.name)
  expect(dialog()?.textContent).not.toContain(account.name)
})

it.each([401, 403, 503])('手动明细刷新返回 %i 时，权限或身份失效不能沿用旧明细，普通故障保留提示', async status => {
  await click(button('明细'))
  await vi.waitFor(() => expect(dialog()?.textContent).toContain(claim.applicantName))
  const rejection = new ApiClientError({ message: '合成拒绝', status })
  api.detail.mockRejectedValueOnce(rejection)
  await act(async () => { await client.invalidateQueries({ queryKey: ['expense-claim'] }) })
  await settle()
  if (status === 503) {
    expect(dialog()?.textContent).toContain('明细刷新失败')
    expect(dialog()?.textContent).toContain(claim.applicantName)
  } else {
    expect(dialog()?.textContent).not.toContain('明细刷新失败')
    expect(dialog()?.textContent).not.toContain(claim.applicantName)
    expect(dialog()?.textContent).not.toContain(claim.claimNo)
    expect(dialog()?.textContent).not.toContain('86.42')
    expect(dialog()?.textContent).toContain('报销明细加载失败')
  }
})

it('仅首次明确业务拒绝的 404 释放，更晚同样拒绝不能证明未执行', async () => {
  const reject = new ApiClientError({
    message: '资金账户不存在', status: 404, code: 'NOT_FOUND',
    response: { success: false, message: '资金账户不存在', code: null, data: null },
  })
  api.pay.mockRejectedValueOnce(reject)
  await submit()
  expect(stored()).toHaveLength(0)
  expect(api.error).toHaveBeenCalledWith('资金账户不存在')
  await click(button('确认付款'))
  const retryKey = api.pay.mock.calls[1][2]
  expect(retryKey).not.toBe(firstKey())
  api.check.mockResolvedValue(ack('not_found'))
  await click(check())
  api.pay.mockRejectedValueOnce(reject)
  await click(button('按原账户重试'))
  expect(api.pay.mock.calls[2][2]).toBe(retryKey)
  expect(check()).toBeTruthy()
  expect(stored()).toHaveLength(1)
})

it('原请求重试在明细核实期间过期，付款发送前仍须拦截', async () => {
  await submit()
  api.check.mockResolvedValue(ack('not_found'))
  await click(check())
  api.detail.mockImplementationOnce(async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + OPERATION_RETENTION_MS)
    return { ...claim, items: [] }
  })
  await click(button('按原账户重试'))
  expect(api.pay).toHaveBeenCalledOnce()
  expect(stored()).toHaveLength(1)
  expect(check()).toBeTruthy()
})

it('仅有报销管理和付款权不能在账户查看失效时沿用旧选项', async () => {
  await change([...permissions.filter(code => code !== P.FINANCE_ACCOUNT_VIEW), P.FINANCE_EXPENSE_UPDATE])
  const menu = document.querySelector<HTMLButtonElement>('button[aria-label="更多操作 SYN-EXP-R85"]')
  await click(menu, 'ArrowDown')
  const action = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(el => el.textContent?.startsWith('付款'))
  expect(action?.getAttribute('aria-disabled')).toBe('true')
  expect(api.accounts).not.toHaveBeenCalled()
  expect(dialog()).toBeNull()
})
