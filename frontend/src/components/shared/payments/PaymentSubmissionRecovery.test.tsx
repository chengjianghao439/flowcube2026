// @vitest-environment jsdom
import { stubFinanceStorage } from '@/test/financeStorage'
import { act } from 'react'
import { createHash, randomUUID } from 'node:crypto'
import { createRoot } from 'react-dom/client'
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ApiClientError, getApiClientBaseURL, setApiClientBaseURL } from '@/api/client'
import { useAuthStore } from '@/store/authStore'
import { useCompanyStore } from '@/store/companyStore'
import { RegisterPaymentDialog } from './RegisterPaymentDialog'
import { SettleReceiptDialog } from './SettleReceiptDialog'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
type Mode = 'pay' | 'create' | 'allocate' | 'settle'
type Body = { amount?: number; accountId?: number; allocations?: Array<{ amount: number }> }
type Call = { mode: Mode; id: number; body: Body; key: string; config?: unknown }
const api = vi.hoisted(() => ({ post: vi.fn(), check: vi.fn(), success: vi.fn(), warning: vi.fn(), confirm: vi.fn(), candidates: vi.fn(), accounts: vi.fn() }))
vi.mock('@/api/payments', () => ({
  payApi: (id: number, body: Body, key: string, config: unknown) => api.post({ mode: 'pay', id, body, key, config }),
  createReceiptApi: (body: Body, key: string, config: unknown) => api.post({ mode: body.allocations?.length ? 'allocate' : 'create', id: 91, body, key, config }),
  settleReceiptApi: (id: number, allocations: unknown, key: string, config: unknown) => api.post({ mode: 'settle', id, body: { allocations }, key, config }),
  getPaymentsApi: api.candidates, getStatementsApi: api.candidates,
}))
vi.mock('@/api/operation-requests', () => ({ getOperationRequestStatusApi: api.check }))
vi.mock('@/api/finance', () => ({
  getActiveAccountsApi: api.accounts,
}))
vi.mock('@/hooks/useActiveWorkspaceTab', () => ({ useActiveWorkspaceTab: () => true }))
vi.mock('@/components/finder/CustomerFinder', () => ({ CustomerFinder: () => null }))
vi.mock('@/components/finder/SupplierFinder', () => ({ SupplierFinder: () => null }))
vi.mock('@/components/shared/AppDialog', () => ({
  AppDialog: ({ open, title, children, footer }: {open: boolean; title: string; children: React.ReactNode; footer: React.ReactNode}) =>
    open ? <div role="dialog">{title}{children}{footer}</div> : null,
}))
vi.mock('@/components/shared/DatePicker', () => ({ DatePicker: ({ value }: {value: string}) => <input data-day value={value} readOnly /> }))
vi.mock('@/lib/toast', () => ({ toast: { success: api.success, warning: api.warning, error: api.warning } }))
vi.mock('@/lib/confirm', () => ({ confirmAction: api.confirm }))
vi.mock('@/components/ui/select', () => ({
  Select: ({ value, onValueChange, children, disabled }: {
    value: string; onValueChange: (v: string) => void; children: React.ReactNode; disabled: boolean
  }) => <select value={value} disabled={disabled} onChange={e => onValueChange(e.target.value)}>
    <option value="" />{children}
  </select>,
  SelectItem: ({ value, children }: {value: string; children: React.ReactNode}) => <option value={value}>{children}</option>,
  SelectTrigger: () => null, SelectValue: () => null, SelectContent: ({ children }: {children: React.ReactNode}) => <>{children}</>,
}))

const rights = ['payment.view', 'payment.execute', 'finance.account.view']
function login(id = 31) {
  useAuthStore.getState().login('test', null, {
    id, username: 'fixture', realName: '合成员工', roleId: 5, roleName: '财务', permissions: rights,
  })
}
const originalServer = getApiClientBaseURL()
const mounted = new Set<() => Promise<void>>()
const releases = new Set<() => void>()
function pause() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  releases.add(release)
  return { promise, release }
}
const call = (index: number): Call => api.post.mock.calls[index][0]
const lost = () => new ApiClientError({ code: 'NETWORK_ERROR', message: '合成失联' })
function posted(c: Call) {
  const amount = c.body.amount ?? 80
  const settledAmount = c.body.allocations?.[0]?.amount ?? 0
  return c.mode === 'pay' ? { entryId: 80, newPaid: 60, newBalance: 40, status: 2 }
    : { id: c.id, receiptNo: 'SYN-R-' + c.id, ...(c.mode === 'settle' ? {} : { amount }), settledAmount, balance: amount - settledAmount }
}
function success(c: Call) {
  return { status: 'success', data: posted(c), message: '合成结果', resourceId: c.id,
    resourceType: c.mode === 'pay' ? 'payment_record' : 'payment_receipt' }
}
const action = (mode: Mode) => mode === 'pay' ? 'payment.record.pay.41'
  : mode === 'settle' ? 'payment.receipt.settle.77' : 'payment.receipt.create'
beforeEach(() => {
  vi.resetAllMocks()
  localStorage.clear()
  login()
  useCompanyStore.setState({ companyId: 1 })
  stubFinanceStorage()
  vi.stubGlobal('crypto', { randomUUID, subtle: {
    digest: async (_algorithm: string, input: Uint8Array) => Uint8Array.from(createHash('sha256').update(input).digest()).buffer,
  } })
  api.post.mockImplementation(async (c: Call) => posted(c))
  api.accounts.mockResolvedValue([1, 2].map(id => ({ id, name: '合成账户' + id, currentBalance: 1000 })))
  api.candidates.mockResolvedValue({ list: [record(41)] })
  api.check.mockResolvedValue({ status: 'pending', data: null })
})
afterEach(async () => {
  await act(async () => releases.forEach(release => release()))
  for (const destroy of mounted) await destroy()
  releases.clear()
  onlineManager.setOnline(true)
  useAuthStore.getState().logout()
  setApiClientBaseURL(originalServer)
  localStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
function record(id: number, balance = 60) {
  return { id, orderNo: '合成来源-' + id, partyName: '合成单位', totalAmount: 100, balance,
    paidAmount: 100 - balance, confirmStatus: 1, status: 2, createdAt: '2026-12-01', dueDate: '2026-12-17' }
}
const receipt = { id: 77, receiptNo: 'SYN-R-77', partyName: '合成单位', partyId: null,
  amount: 80, settledAmount: 30, balance: 50, status: 2, paymentDate: '2026-12-01', method: '转账', accountId: 1 }

const quiet = () => act(async () => { await new Promise(r => setTimeout(r, 1)) })
async function change(el: HTMLInputElement | HTMLSelectElement, value: string | number) {
  expect(el, 'missing field').toBeTruthy()
  await act(async () => {
    const w = el.ownerDocument.defaultView!
    const select = el.tagName === 'SELECT'
    Object.getOwnPropertyDescriptor(select ? w.HTMLSelectElement.prototype : w.HTMLInputElement.prototype, 'value')!.set!.call(el, String(value))
    el.dispatchEvent(new w.Event(select ? 'change' : 'input', { bubbles: true }))
  })
}
async function mount(mode: Mode, type: 1 | 2 = 1, initiallyOpen = true, balance = 60) {
  // 独立 document 确保两个窗口的 form 属性不会交叉指向同一个表单。
  const frame = document.createElement('iframe'); document.body.append(frame)
  const host = frame.contentDocument!.createElement('div'); frame.contentDocument!.body.append(host)
  const root = createRoot(host)
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  const close = vi.fn()
  const button = (text: string) => Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes(text))
  const account = () => Array.from(host.querySelectorAll('select')).find(e => e.querySelector('option[value="1"]') && e.querySelector('option[value="2"]'))!
  const find = (selector: string) => host.querySelector<HTMLInputElement>(selector)!
  const amount = () => find('input[id$="-amount"]')
  const allocation = () => find('input[placeholder="0.00"]')
  const party = () => find('input[placeholder^="输入"][placeholder$="名称"]')
  const bill = { ...record(41, balance), type }
  const source = { ...receipt, type }
  async function draw(visible = true) {
    await act(async () => root.render(<QueryClientProvider client={qc}>
      {mode === 'pay' ? <RegisterPaymentDialog open={visible} onClose={close} type={type} record={bill as never} />
        : <SettleReceiptDialog open={visible} onClose={close} type={type} receipt={mode === 'settle' && visible ? source as never : null} settlementTypes="1" />}
    </QueryClientProvider>))
    await quiet()
  }
  async function fill(n = 20, acct = 1) {
    if (mode === 'pay') {
      await change(account(), acct)
      await change(amount(), n)
    } else if (mode === 'settle') {
      await change(allocation(), n)
    } else {
      await change(party(), '合成单位')
      await quiet()
      await change(amount(), n)
      await change(account(), acct)
      if (mode === 'allocate') await change(allocation(), n)
    }
    await quiet()
  }
  function submitButton() { return button(mode === 'pay' ? '确认登记' : mode === 'create' ? '仅登记不核销' : '确认核销') }
  async function click(b?: HTMLButtonElement) {
    expect(b, 'missing control').toBeTruthy()
    await act(async () => b!.click())
    await quiet()
  }
  async function destroy() {
    if (!mounted.delete(destroy)) return
    await act(async () => root.unmount())
    qc.clear(); frame.remove()
  }
  mounted.add(destroy)
  await draw(initiallyOpen)
  async function reload() {
    await act(async () => qc.invalidateQueries({ queryKey: ['finance-accounts', 'active'] }))
    await quiet()
  }
  return { host, draw, fill, reload, close, amount, allocation, party, account, submitButton, destroy,
    submit: () => click(submitButton()), cancel: () => click(button('取消')), check: () => click(button('查询上次结果')), notice: () => button('查询上次结果') }
}
async function start(mode: Mode, type: 1 | 2 = 1) {
  const app = await mount(mode, type)
  await app.fill()
  api.post.mockRejectedValueOnce(lost())
  await app.submit()
  expect(api.post).toHaveBeenCalledTimes(1)
  expect(app.notice()).toBeTruthy()
  return app
}

for (const type of [1, 2] as const) for (const mode of ['pay', 'create', 'allocate', 'settle'] as const) {
  const tag = (type === 1 ? '应付' : '应收') + ' ' + mode
  if (mode === 'pay' || mode === 'settle') it(tag + ' 首次返回正文冲突时仍能按原键核对，改金额不能重录', async () => {
    const app = await mount(mode, type)
    await app.fill()
    api.post.mockRejectedValueOnce(new ApiClientError({ code: 'REQUEST_BODY_CONFLICT', status: 409, message: '请核对原结果' }))
    await app.submit()
    expect(app.notice()).toBeTruthy()
    expect(app.close).not.toHaveBeenCalled()
    const key = call(0).key
    await app.fill(mode === 'settle' ? 7 : 20, 2)
    await app.submit()
    expect(api.post).toHaveBeenCalledTimes(1)
    await app.check()
    expect(api.check.mock.calls[0].slice(0, 2)).toEqual([key, action(mode)])
    expect(app.notice()).toBeTruthy()
    expect(app.host.textContent).toContain('与原操作不一致')
    expect(app.submitButton()!.disabled).toBe(true)
    await app.destroy()
    const reopened = await mount(mode, type)
    expect(reopened.host.textContent).toContain('与原操作不一致')
    await reopened.fill()
    await reopened.submit()
    expect(api.post).toHaveBeenCalledTimes(1)
    api.check.mockResolvedValueOnce(success(call(0)))
    await reopened.check()
    expect(reopened.notice()).toBeUndefined()
    expect(reopened.close).not.toHaveBeenCalled()
    expect(api.success).not.toHaveBeenCalled()
    expect(api.warning).toHaveBeenCalledWith(expect.stringContaining('本次内容未提交'))
    expect(reopened.submitButton()!.disabled).toBe(true)
  })
  it.each(['刷新', '同人重登'])(tag + ' 部分金额失联后%s保留原键，变更账户或分配不重录', async transition => {
    const a = await start(mode, type)
    const key = call(0).key
    const storage = JSON.stringify(Object.entries(localStorage).filter(([,raw]) => raw.includes(key)))
    expect(storage).toContain(key)
    expect(storage).not.toMatch(/合成单位|合成来源|SYN-R-|accountId|amount|allocations|remark|paymentDate/)
    await a.destroy()
    if (transition === '同人重登') { useAuthStore.getState().logout(); login() }
    const b = await mount(mode, type, true, 40)
    expect(b.notice()).toBeTruthy()
    await b.fill(mode === 'settle' ? 7 : 20, 2)
    await b.submit()
    expect(api.post).toHaveBeenCalledTimes(1)
    api.check.mockResolvedValueOnce({ status: 'not_found', data: null })
    await b.check()
    expect(api.check.mock.calls[0].slice(0, 2)).toEqual([key, action(mode)])
    await b.fill()
    await b.submit()
    expect(call(1)).toEqual(call(0))
    expect(b.close).toHaveBeenCalledTimes(1)
  })
  it(tag + ' 原单退出未结清列表后可从已挂载的关闭窗口查回', async () => {
    const a = await start(mode, type)
    await a.destroy()
    const b = await mount(mode, type, false)
    api.check.mockResolvedValueOnce(success(call(0)))
    await b.check()
    expect(api.check.mock.calls[0].slice(0, 2)).toEqual([call(0).key, action(mode)])
    expect(b.notice()).toBeUndefined()
    expect(b.close).not.toHaveBeenCalled()
    expect(api.post).toHaveBeenCalledTimes(1)
  })
  it.each(['直接成功', '失联后查回成功'])(tag + ' 两窗原稿：一窗%s，另一窗不能直接补发，重开后明确第二笔可继续', async outcome => {
    const a = await mount(mode, type), b = await mount(mode, type)
    await a.fill(); await b.fill()
    if (outcome !== '直接成功') api.post.mockRejectedValueOnce(lost())
    await a.submit()
    if (outcome !== '直接成功') {
      api.check.mockResolvedValueOnce(success(call(0)))
      await a.check()
    }
    await act(async () => b.submitButton()?.click())
    expect(api.post).toHaveBeenCalledTimes(1)
    await b.draw(false); await b.draw()
    await b.fill()
    await b.submit()
    expect(api.post).toHaveBeenCalledTimes(2)
    expect(call(1).key).not.toBe(call(0).key)
  })
  it.each(['写入', '核对'])(tag + ' 迟到%s成功不能关闭同一原单重开的新草稿', async step => {
    const a = await mount(mode, type)
    await a.fill()
    const paused = pause()
    if (step === '写入') api.post.mockImplementationOnce(async (c: Call) => { await paused.promise; return posted(c) })
    else api.post.mockRejectedValueOnce(lost())
    await a.submit()
    if (step === '核对') {
      api.check.mockImplementationOnce(async () => { await paused.promise; return success(call(0)) })
      await a.check()
    }
    await a.cancel(); await a.draw(false); await a.draw(true)
    await a.fill(7, 2)
    await act(async () => paused.release())
    expect(a.close).toHaveBeenCalledTimes(1)
    expect((mode === 'settle' ? a.allocation() : a.amount()).value).toBe('7')
    if (mode !== 'settle') expect(a.account().value).toBe('2')
  })
}

for (const mode of ['pay', 'create', 'settle'] as const) {
  it(mode + ' 空结果、范围错配或错误编号都不能解除保护', async () => {
    const app = await mount(mode)
    await app.fill()
    api.post.mockResolvedValueOnce({})
    await app.submit()
    expect(app.notice()).toBeTruthy()
    const ok = success(call(0))
    for (const wrong of [
      { ...ok, data: null }, { ...ok, resourceType: 'other' }, { ...ok, resourceId: 999 },
      { ...ok, data: { ...ok.data, entryId: 0, id: 999 } },
    ]) {
      api.check.mockResolvedValueOnce(wrong)
      await app.check()
      expect(app.notice()).toBeTruthy()
      expect(app.close).not.toHaveBeenCalled()
    }
    api.check.mockResolvedValueOnce(ok)
    await app.check()
    expect(app.close).toHaveBeenCalledTimes(1)
  })

  it(mode + ' 先登出再换人或切服务器，不看到别人的待核信息', async () => {
    const a = await start(mode)
    await act(async () => { useAuthStore.getState().logout(); login(42) })
    expect(a.notice()).toBeUndefined()
    expect(a.host.textContent).not.toContain('没有收到')
    expect(a.host.querySelector('[role="dialog"]')).toBeNull()
    expect(a.close).toHaveBeenCalledTimes(1)
    await act(async () => login())
    expect(a.notice()).toBeTruthy()
    await act(async () => setApiClientBaseURL('https://other-fixture.invalid/api'))
    expect(a.notice()).toBeUndefined()
    await act(async () => setApiClientBaseURL(originalServer))
    expect(a.notice()).toBeTruthy()
    expect(api.post).toHaveBeenCalledTimes(1)
  })

  it(mode + ' 账套切换不带出原稿，新输入不能覆盖原请求，切回后可核对', async () => {
    const a = await start(mode)
    await act(async () => useCompanyStore.setState({ companyId: 2 }))
    if (mode !== 'settle') expect(a.amount().value).toBe('')
    await a.fill(7, 2)
    await a.submit()
    expect(api.post).toHaveBeenCalledTimes(1)
    await act(async () => useCompanyStore.setState({ companyId: 1 }))
    api.check.mockResolvedValueOnce(success(call(0)))
    await a.check()
    expect(api.check.mock.calls[0].slice(0, 2)).toEqual([call(0).key, action(mode)])
  })

  it(mode + ' 已保留的待核操作不能在七天期限临近或时钟异常时重放', async () => {
    const startTime = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(startTime)
    const a = await start(mode)
    vi.mocked(Date.now).mockReturnValue(startTime - 60000)
    await a.submit()
    vi.mocked(Date.now).mockReturnValue(startTime + 7 * 86400000 - 120000)
    await a.submit()
    expect(api.post).toHaveBeenCalledTimes(1)
    api.check.mockResolvedValueOnce(success(call(0)))
    await a.check()
    expect(a.close).toHaveBeenCalledTimes(1)
  })
}

async function grant(...permissions: string[]) {
  const { user } = useAuthStore.getState()
  await act(async () => useAuthStore.setState({ user: { ...user!, permissions } }))
  await quiet()
}

for (const mode of ['pay', 'create', 'settle'] as const) {
  it(mode + ' 失联、重试 401 和 403、撤权再授权，不自动切服务器或改键重发', async () => {
    const a = await start(mode)
    for (const status of [401, 403]) {
      api.post.mockRejectedValueOnce(new ApiClientError({ status, message: '合成拒绝' }))
      await a.submit()
      expect(a.notice()).toBeTruthy()
    }
    expect(api.post).toHaveBeenCalledTimes(3)
    expect(call(1)).toEqual(call(0))
    expect(call(2)).toEqual(call(0))
    await grant()
    expect(a.notice()).toBeUndefined()
    expect(a.host.textContent).not.toContain('合成单位')
    expect(a.host.textContent).not.toContain('SYN-R-')
    expect(a.host.textContent).not.toContain('合成账户1')
    await grant('payment.view')
    expect(a.submitButton()).toBeUndefined()
    await a.check()
    await grant('payment.execute')
    api.check.mockResolvedValueOnce(success(call(0)))
    await a.check()
    expect(a.notice()).toBeUndefined()
    expect(api.check).toHaveBeenCalledTimes(2)
    expect(api.post).toHaveBeenCalledTimes(3)
    expect(call(0).config).toMatchObject({ automaticReplay: false })
  })

  it(mode + ' 离线点击立即返回本次结果，复联不自动提交，只有员工原样明确重试才重发', async () => {
    const app = await mount(mode)
    await app.fill()
    await act(async () => onlineManager.setOnline(false))
    api.post.mockRejectedValueOnce(lost())
    await app.submit()
    expect(api.post).toHaveBeenCalledTimes(1)
    expect(app.notice()).toBeTruthy()
    await app.draw(false)
    await act(async () => onlineManager.setOnline(true))
    await app.draw(true)
    expect(api.post).toHaveBeenCalledTimes(1)
    await app.submit()
    expect(call(1)).toEqual(call(0))
  })

  it(mode + ' 初次写入被存储拒绝，不能向服务端提交或假报成功', async () => {
    const app = await mount(mode)
    await app.fill()
    vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw Error('模拟存储已满') })
    await app.submit()
    expect(api.post).not.toHaveBeenCalled()
    expect(api.warning).toHaveBeenCalled()
    expect(app.close).not.toHaveBeenCalled()
    await app.submit()
    expect(api.post).toHaveBeenCalledTimes(1)
  })

  it(mode + ' 另一窗口完成后，即使 storage 事件迟到也不能从旧草稿直接重发', async () => {
    const app = await start(mode)
    const [slot] = Object.entries(localStorage).find(([, v]) => v.includes(call(0).key))!
    const next = 'done-' + Date.now() + '-syn'
    localStorage.setItem(slot, next)
    await app.submit()
    expect(api.post).toHaveBeenCalledTimes(1)
    await act(async () => { window.dispatchEvent(new StorageEvent('storage', { key: slot, newValue: next })) })
    expect(app.notice()).toBeUndefined()
    expect(app.submitButton()!.disabled).toBe(true)
  })

  it(mode + ' 更换员工或服务器时，原单、旧的查询结果和待确认资料不显示给新会话', async () => {
    const app = await start(mode)
    const paused = pause()
    api.check.mockImplementationOnce(async () => { await paused.promise; return success(call(0)) })
    await app.check()
    await act(async () => { useAuthStore.getState().logout(); login(43) })
    await act(async () => paused.release())
    expect(app.host.textContent).not.toMatch(/合成来源|SYN-R-|合成单位|合成账户1/)
    expect(api.success).not.toHaveBeenCalled()
    await act(async () => login())
    expect(app.notice()).toBeTruthy()
    await act(async () => setApiClientBaseURL('https://other-fixture.invalid/api'))
    expect(app.host.textContent).not.toMatch(/合成来源|SYN-R-|合成单位|合成账户1/)
    expect(app.notice()).toBeUndefined()
  })
}

for (const mode of ['pay', 'create'] as const) {
  it(mode + ' 仅撤账户查看权时不能继续使用缓存中的余额或提交原选项，执行权恢复仍可重新核对', async () => {
    const app = await mount(mode)
    await app.fill()
    expect(app.host.textContent).toContain('合成账户1')
    await grant('payment.view', 'payment.execute')
    expect(app.host.textContent).not.toContain('合成账户1')
    expect(app.host.textContent).toContain('无账户查看权限')
    await app.submit()
    expect(api.post).not.toHaveBeenCalled()
    await grant(...rights)
    await app.fill()
    await app.submit()
    expect(api.post).toHaveBeenCalledTimes(1)
  })
}

it('仅撤账户查看权不影响原汇款继续核销', async () => {
  await grant('payment.view', 'payment.execute')
  const app = await mount('settle')
  await app.fill()
  await app.submit()
  expect(api.post).toHaveBeenCalledTimes(1)
  expect(app.close).toHaveBeenCalledTimes(1)
})

it('服务端已核原账款的历史付款结果可缺 entryId，但必须有完整金额和状态', async () => {
  const app = await start('pay')
  const ack = success(call(0))
  api.check.mockResolvedValueOnce({ ...ack, data: { newPaid: 60, newBalance: 40 } })
  await app.check()
  expect(app.notice()).toBeTruthy()
  api.check.mockResolvedValueOnce({ ...ack, data: { newPaid: 60, newBalance: 40, status: 2 } })
  await app.check()
  expect(app.close).toHaveBeenCalledTimes(1)
})

it('同一新建入口从结算甲改为乙，改名或取消分配均不能覆盖上次未核对的创建', async () => {
  const app = await start('allocate')
  await change(app.party(), '合成乙单位')
  await quiet()
  await act(async () => app.host.querySelectorAll('button').forEach(b => {
    if (b.textContent?.includes('仅登记不核销')) b.click()
  }))
  expect(api.post).toHaveBeenCalledTimes(1)
  api.check.mockResolvedValueOnce(success(call(0)))
  await app.check()
  await app.draw(false); await app.draw()
  await app.fill()
  await app.submit()
  expect(api.post).toHaveBeenCalledTimes(2)
  expect(call(1).key).not.toEqual(call(0).key)
})

for (const mode of ['pay', 'create', 'settle'] as const) {
  it(mode + ' 甲窗迟到的查询不得消除乙窗原键的新一次失联', async () => {
    const a = await start(mode)
    const b = await mount(mode)
    const paused = pause()
    api.check.mockImplementationOnce(async () => { await paused.promise; return success(call(0)) })
    await a.check()
    api.post.mockRejectedValueOnce(lost())
    await b.submit()
    expect(call(1)).toEqual(call(0))
    await act(async () => paused.release())
    expect(a.notice()).toBeTruthy()
    expect(b.notice()).toBeTruthy()
    expect(a.close).not.toHaveBeenCalled()
    expect(b.close).not.toHaveBeenCalled()
    api.check.mockResolvedValueOnce(success(call(0)))
    await b.check()
    expect(a.notice()).toBeUndefined()
    expect(a.submitButton()!.disabled).toBe(true)
    expect(b.close).toHaveBeenCalledTimes(1)
  })
  it.each([undefined, 408, 499])(mode + ' 未收到可判定的响应（状态 %s），恢复后仍按原键原文提交', async status => {
    const a = await mount(mode)
    await a.fill()
    api.post.mockRejectedValueOnce(new ApiClientError({ status, message: '响应中断' }))
    await a.submit()
    expect(a.notice()).toBeTruthy()
    await a.destroy()
    const b = await mount(mode)
    await b.submit()
    expect(call(1)).toEqual(call(0))
    expect(b.close).toHaveBeenCalledTimes(1)
  })
}

for (const mode of ['pay', 'create'] as const) {
  it(mode + ' 账户刷新 403 时缓存余额及旧选项不可用于新登记，账户可读后恢复', async () => {
    const app = await mount(mode)
    await app.fill()
    expect(app.host.textContent).toContain('合成账户1')
    api.accounts.mockRejectedValueOnce(new ApiClientError({ status: 403, message: '合成账户已撤权' }))
    await app.reload()
    expect(app.host.textContent).not.toContain('合成账户1')
    await app.submit()
    expect(api.post).not.toHaveBeenCalled()
    await app.reload()
    await app.fill()
    await app.submit()
    expect(api.post).toHaveBeenCalledTimes(1)
  })
}

for (const mode of ['pay', 'create', 'allocate', 'settle'] as const) {
  it(mode + ' 已记账但首次失联，重登和重试只影响一次余额，明确第二笔再次记账', async () => {
    const seen = new Map<string, ReturnType<typeof posted>>()
    let cash = 0, allocated = 0
    api.post.mockImplementation(async (c: Call) => {
      const previous = seen.get(c.key)
      if (previous) return previous
      cash += c.body.amount ?? 0
      allocated += c.mode === 'pay' ? c.body.amount! : c.body.allocations?.[0]?.amount ?? 0
      const result = posted(c)
      seen.set(c.key, result)
      if (seen.size === 1) throw lost()
      return result
    })
    const first = await mount(mode)
    await first.fill()
    await first.submit()
    await first.destroy()
    useAuthStore.getState().logout(); login()
    const again = await mount(mode, 1, true, 40)
    await again.fill()
    await again.submit()
    expect(call(0)).toEqual(call(1))
    expect(again.close).toHaveBeenCalledTimes(1)
    expect([cash, allocated]).toEqual([mode === 'settle' ? 0 : 20, mode === 'create' ? 0 : 20])
    await again.draw(false); await again.draw(true)
    await again.fill()
    await again.submit()
    expect(call(2).key).not.toEqual(call(0).key)
    expect([cash, allocated]).toEqual([mode === 'settle' ? 0 : 40, mode === 'create' ? 0 : 40])
  })
}

it('新建汇款查到金额相同但核销及余额不守恒的结果，仍保留原记录', async () => {
  const a = await start('allocate')
  const ok = success(call(0))
  api.check.mockResolvedValueOnce({ ...ok, data: { ...ok.data, balance: 20 } })
  await a.check()
  expect(a.notice()).toBeTruthy()
  api.check.mockResolvedValueOnce(ok)
  await a.check()
  expect(a.close).toHaveBeenCalledTimes(1)
})

for (const mode of ['pay', 'create', 'settle'] as const) {
  it(mode + ' 两种窗口协调能力都不可用时拒绝写入，保留输入', async () => {
    vi.stubGlobal('navigator', { locks: undefined })
    vi.stubGlobal('indexedDB', undefined)
    const app = await mount(mode)
    await app.fill()
    await app.submit()
    expect(api.post).not.toHaveBeenCalled()
    expect(app.close).not.toHaveBeenCalled()
    expect(api.warning).toHaveBeenCalledWith(expect.stringMatching(/窗口/))
  })

  it(mode + ' 另一窗口持有同操作锁时不排队，释放后明确重试才写入', async () => {
    let busy = true
    const locks = vi.fn(async (name: string, opts: {ifAvailable: boolean}, run: (lock: unknown) => Promise<void>) => {
      expect(name).toContain(action(mode))
      expect(opts.ifAvailable).toBe(true)
      await run(busy ? null : { name })
    })
    vi.stubGlobal('navigator', { ...navigator, locks: { request: locks } })
    const app = await mount(mode)
    await app.fill()
    await app.submit()
    expect(api.post).not.toHaveBeenCalled()
    expect(locks).toHaveBeenCalledTimes(1)
    busy = false
    await quiet()
    expect(api.post).not.toHaveBeenCalled()
    await app.submit()
    expect(api.post).toHaveBeenCalledTimes(1)
    expect(app.close).toHaveBeenCalledTimes(1)
  })

  it(mode + ' 本地操作与原动作不匹配，不能按本地编号查单或默认上次未执行', async () => {
    const app = await start(mode)
    const [slot, raw] = Object.entries(localStorage).find(([, v]) => v.includes(call(0).key))!
    await app.destroy()
    const forged = { ...JSON.parse(raw), slot: slot + '.999' }
    localStorage.setItem(slot, JSON.stringify(forged))
    const b = await mount(mode)
    expect(b.host.textContent).toContain('原操作记录不可用')
    expect(b.notice()).toBeUndefined()
    expect(api.check).not.toHaveBeenCalled()
    await b.fill()
    await b.submit()
    expect(api.post).toHaveBeenCalledTimes(1)
    expect(localStorage.getItem(slot)).toBe(JSON.stringify(forged))
  })
}
