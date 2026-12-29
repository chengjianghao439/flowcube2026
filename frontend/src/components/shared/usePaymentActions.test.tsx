// @vitest-environment jsdom
import { stubFinanceStorage } from '@/test/financeStorage'
import { act } from 'react'
import { createHash, randomUUID } from 'node:crypto'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { OperationRequestStatus } from '@/api/operation-requests'
import { ApiClientError, getApiClientBaseURL, setApiClientBaseURL } from '@/api/client'
import { useAuthStore } from '@/store/authStore'
import { useCompanyStore } from '@/store/companyStore'
import { usePaymentActions } from './usePaymentActions'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
type Kind = 'adjust' | 'convert'
type Direction = 1 | 2
type Call = { kind: Kind; id: number; body: { amount?: number; reason?: string; remark?: string; adjustType?: string }; key: string }
const api = vi.hoisted(() => ({ post: vi.fn(), check: vi.fn(), success: vi.fn(), error: vi.fn() }))
vi.mock('@/api/payments', () => ({
  createPaymentAdjustmentApi: (id: number, body: Call['body'], key: string) => api.post({ kind: 'adjust', id, body, key }),
  convertExcessToAdvanceApi: (id: number, body: Call['body'], key: string) => api.post({ kind: 'convert', id, body, key }),
}))
vi.mock('@/api/operation-requests', () => ({ getOperationRequestStatusApi: api.check }))
vi.mock('@/lib/toast', () => ({ toast: { success: api.success, error: api.error, warning: api.error } }))
vi.mock('@/components/shared/payments/RegisterPaymentDialog', () => ({ RegisterPaymentDialog: () => null }))
vi.mock('@/components/shared/payments/SettlementConfirmDialog', () => ({ SettlementConfirmDialog: () => null }))
vi.mock('@/components/shared/TableActionsMenu', () => ({
  default: ({ items }: {items: Array<{label: string; onClick: () => void}>}) =>
    items.map(item => <button key={item.label} onClick={() => item.onClick()}>{item.label}</button>),
}))
vi.mock('@/components/ui/dialog', () => {
  const part = ({ children }: {children: React.ReactNode}) => <>{children}</>
  return {
    Dialog: ({ open, children }: {open: boolean; children: React.ReactNode}) => open ? <div role="dialog">{children}</div> : null,
    DialogHeader: ({ description, children }: {description: string; children: React.ReactNode}) => <>{description}{children}</>,
    DialogTitle: part, DialogContent: part, DialogFooter: part,
  }
})
vi.mock('@/components/ui/select', () => ({
  Select: ({ value, disabled, onValueChange, children }: {value: string; disabled: boolean; onValueChange: (v: string) => void; children: React.ReactNode}) =>
    <select disabled={disabled} value={value} onChange={e => onValueChange(e.target.value)}>{children}</select>,
  SelectTrigger: () => null, SelectValue: () => null,
  SelectContent: ({ children }: {children: React.ReactNode}) => <>{children}</>,
  SelectItem: ({ value, children }: {value: string; children: React.ReactNode}) => <option value={value}>{children}</option>,
}))

const rights = ['payment.view', 'payment.confirm', 'payment.execute']
function login(id = 31) {
  useAuthStore.getState().login('test', null, {
    id, username: 'fixture', realName: '合成员工', roleId: 5, roleName: '财务', permissions: rights,
  })
}
const roots = new Set<ReturnType<typeof createRoot>>()
const clients = new Set<QueryClient>()
const originalServer = getApiClientBaseURL()
const originalOnline = onlineManager.isOnline()
const releases = new Set<() => void>()
function pause() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  releases.add(release)
  return { promise, release }
}

function response(c: Call) {
  return c.kind === 'adjust'
    ? { recordId: c.id, id: 100 + c.id, adjustNo: 'PA-' + c.id, amount: c.body.amount }
    : { recordId: c.id, receiptId: 200 + c.id, receiptNo: 'RC-' + c.id, amount: c.body.amount ?? 20 }
}
function receipt(c: Call): OperationRequestStatus {
  return {
    status: 'success', data: response(c), message: '合成结果',
    resourceType: c.kind === 'adjust' ? 'payment_adjustment' : 'payment_record',
    resourceId: c.kind === 'adjust' ? 100 + c.id : c.id,
  }
}
function call(index: number): Call { return api.post.mock.calls[index][0] }
const lost = () => new ApiClientError({ message: '合成失联', code: 'NETWORK_ERROR' })
const action = (kind: Kind, id = 41) => 'payment.record.' + (kind === 'adjust' ? 'adjust.' : 'convertExcess.') + id
const label = (kind: Kind) => kind === 'adjust' ? '确认调整' : '确认转换'

beforeEach(() => {
  vi.resetAllMocks()
  localStorage.clear()
  login()
  useCompanyStore.setState({ companyId: 1 })
  stubFinanceStorage()
  vi.stubGlobal('crypto', { randomUUID, subtle: {
    digest: async (_algorithm: string, input: Uint8Array) => Uint8Array.from(createHash('sha256').update(input).digest()).buffer,
  } })
  api.post.mockImplementation(async (c: Call) => response(c))
  api.check.mockResolvedValue({ status: 'pending', data: null })
})
afterEach(async () => {
  await act(async () => {
    roots.forEach(root => root.unmount())
    releases.forEach(release => release())
    onlineManager.setOnline(originalOnline)
    for (const client of clients) { await client.resumePausedMutations(); client.clear() }
  })
  roots.clear(); releases.clear(); clients.clear()
  useAuthStore.getState().logout()
  setApiClientBaseURL(originalServer)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
  document.body.replaceChildren()
})

function Page({ type, kind, amount }: { type: Direction; kind: Kind; amount: number }) {
  const { renderActions, dialogs } = usePaymentActions(type)
  return <>
    {[41, 42].map(id => <section key={id} data-id={id}>
      {renderActions({ id, type, typeName: '', orderNo: '合成来源-' + id, orderId: id, partyName: '合成单位',
        totalAmount: 100, paidAmount: kind === 'adjust' ? 0 : 100 + amount,
        balance: kind === 'adjust' ? amount : 0, excessPaidAmount: kind === 'convert' ? amount : 0,
        status: kind === 'adjust' && amount > 0 ? 1 : 3, statusName: '', confirmStatus: 1, createdAt: '2026-12-18' })}
    </section>)}
    {dialogs}
  </>
}
async function mount(kind: Kind = 'adjust', type: Direction = 1) {
  const host = document.createElement('div'); document.body.append(host)
  const root = createRoot(host); roots.add(root)
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
  clients.add(client)
  const draw = (visible = true, amount = kind === 'adjust' ? 100 : 20) => act(async () => root.render(
    <QueryClientProvider client={client}>{visible && <Page kind={kind} type={type} amount={amount} />}</QueryClientProvider>,
  ))
  await draw()
  return { host, draw, client }
}
function button(host: Element, text: string) {
  return Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes(text))
}
const dialog = (host: Element) => host.querySelector<HTMLElement>('[role=dialog]')
async function click(host: Element, text: string) {
  const b = button(host, text)
  expect(b, text).toBeTruthy()
  await act(async () => b!.click())
}
async function change(el: HTMLInputElement | HTMLSelectElement, value: string) {
  await act(async () => {
    const select = el instanceof HTMLSelectElement
    Object.getOwnPropertyDescriptor(select ? HTMLSelectElement.prototype : HTMLInputElement.prototype, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event(select ? 'change' : 'input', { bubbles: true }))
  })
}
const amountField = (host: Element) => host.querySelector<HTMLInputElement>('input[type=number]')!
const noteField = (host: Element) => host.querySelector<HTMLInputElement>('input[placeholder]')!
async function open(host: Element, kind: Kind = 'adjust', id = 41, fill = true) {
  await click(host.querySelector('[data-id="' + id + '"]')!, kind === 'adjust' ? '坏账/折让调整' : '余额')
  if (fill) {
    if (kind === 'adjust') await change(amountField(host), '20')
    await change(noteField(host), '合成依据' + id)
  }
}
async function start(kind: Kind = 'adjust', type: Direction = 1) {
  const app = await mount(kind, type)
  await open(app.host, kind)
  api.post.mockRejectedValueOnce(lost())
  await click(app.host, label(kind))
  expect(api.post).toHaveBeenCalledTimes(1)
  return app
}

for (const type of [1, 2] as const) for (const kind of ['adjust', 'convert'] as const) {
  const tag = (type === 1 ? '应付' : '应收') + (kind === 'adjust' ? '调整' : '转预收付')
  it(tag + ' 内容冲突只能核原回执，跨窗不能重试或将原结果显示为本次成功', async () => {
    const { host } = await mount(kind, type)
    await open(host, kind)
    api.post.mockRejectedValueOnce(new ApiClientError({ status: 409, code: 'REQUEST_BODY_CONFLICT', message: '原操作内容不同' }))
    await click(host, label(kind))
    expect(button(host, label(kind))!.disabled).toBe(true)
    expect(host.textContent).toContain('与原操作不一致')
    const second = await mount(kind, type)
    await open(second.host, kind, 41, false)
    expect(button(second.host, label(kind))!.disabled).toBe(true)
    await click(second.host, label(kind))
    expect(api.post).toHaveBeenCalledTimes(1)
    api.check.mockResolvedValueOnce({ ...receipt(call(0)), resourceId: 900 })
    await click(second.host, '查询上次结果')
    expect(button(second.host, '查询上次结果')).toBeTruthy()
    api.check.mockResolvedValueOnce(receipt(call(0)))
    await click(second.host, '查询上次结果')
    expect(button(second.host, '查询上次结果')).toBeUndefined()
    expect(api.success).not.toHaveBeenCalled()
    expect(api.error).toHaveBeenCalledWith(expect.stringContaining('本次内容未提交'))
    expect(api.post).toHaveBeenCalledTimes(1)
  })

  it.each([403, 409, 502])(tag + ' 失联后再遇 %i，沿用原请求和原文', async status => {
    const { host } = await start(kind, type)
    api.post.mockRejectedValueOnce(new ApiClientError({ message: '合成拒绝', status }))
    await click(host, label(kind))
    await click(host, label(kind))
    expect(api.post).toHaveBeenCalledTimes(3)
    expect(call(1)).toEqual(call(0))
    expect(call(2)).toEqual(call(0))
    expect(call(0).body.amount).toBe(20)
    expect(api.success).toHaveBeenCalledTimes(1)
  })
  it(tag + ' 未决期间强行更改金额、类型、依据或备注也不改变重试内容', async () => {
    const { host } = await start(kind, type)
    if (kind === 'adjust') {
      await change(amountField(host), '7')
      await change(host.querySelector('select')!, 'bad_debt')
    }
    await change(noteField(host), '新内容')
    await click(host, label(kind))
    expect(call(1)).toEqual(call(0))
  })
  it(tag + ' 切换原单及重新挂载后仍按来源核对，甲单不占用乙单的请求', async () => {
    const { host, draw } = await start(kind, type)
    await click(host, '取消')
    await open(host, kind, 42)
    await click(host, label(kind))
    expect(call(1).id).toBe(42)
    expect(call(1).key).not.toBe(call(0).key)
    await open(host, kind, 41, false)
    expect(noteField(host).value).toBe('合成依据41')
    await draw(false); await draw()
    await open(host, kind, 41, false)
    expect(noteField(host).value).toBe('合成依据41')
    await click(host, label(kind))
    expect(call(2)).toEqual(call(0))
  })
  it(tag + ' 离线当次处理，卸载页面后复联不自动发送', async () => {
    const { host, draw, client } = await mount(kind, type)
    await open(host, kind)
    onlineManager.setOnline(false)
    api.post.mockRejectedValueOnce(lost())
    await click(host, label(kind))
    const first = api.post.mock.calls.length
    await draw(false)
    await act(async () => { onlineManager.setOnline(true); await client.resumePausedMutations() })
    expect([first, api.post.mock.calls.length]).toEqual([1, 1])
    await draw()
    await open(host, kind, 41, false)
    await click(host, label(kind))
    expect(call(1)).toEqual(call(0))
  })
  it(tag + ' 执行权限撤销后旧表单不能继续操作，恢复权限不自动重新打开', async () => {
    const { host } = await mount(kind, type)
    await open(host, kind)
    await act(async () => useAuthStore.getState().updateUser({ permissions: ['payment.view'] }))
    await act(async () => button(host, label(kind))?.click())
    expect(api.post).not.toHaveBeenCalled()
    expect(dialog(host)).toBeNull()
    await act(async () => useAuthStore.getState().updateUser({ permissions: rights }))
    expect(dialog(host)).toBeNull()
  })
  it(tag + ' 成功后原单已不再可操作，仍能按原动作与原账款编号核对', async () => {
    const { host, draw } = await start(kind, type)
    await draw(false); await draw(true, 0)
    api.check.mockResolvedValueOnce(receipt(call(0)))
    await click(host, '查询上次结果')
    expect(api.check.mock.calls[0].slice(0, 2)).toEqual([call(0).key, action(kind)])
    expect(api.success).toHaveBeenCalledTimes(1)
    expect(button(host, '查询上次结果')).toBeUndefined()
    expect(api.post).toHaveBeenCalledTimes(1)
  })
  if (kind === 'convert') it(tag + ' 确认额固定，后续新退货的可转余额不能被原稿带走', async () => {
    const { host, draw } = await start(kind, type)
    expect(call(0).body.amount).toBe(20)
    await click(host, '取消')
    await draw(true, 5)
    await open(host, kind, 41, false)
    await act(async () => button(host, label(kind))?.click())
    expect(api.post).toHaveBeenCalledTimes(1)
    api.check.mockResolvedValueOnce(receipt(call(0)))
    await click(host, '查询上次结果')
    await open(host, kind)
    await click(host, label(kind))
    expect(call(1).body.amount).toBe(5)
    expect(call(1).key).not.toBe(call(0).key)
  })
}

for (const kind of ['adjust', 'convert'] as const) {
  it.each(['提交', '查回'])('同一动作 ' + kind + ' 任一窗口%s成功，其他窗口不能把旧原稿当成新请求', async mode => {
    const a = await mount(kind), b = await mount(kind)
    await open(a.host, kind); await open(b.host, kind)
    if (mode === '查回') api.post.mockRejectedValueOnce(lost())
    await click(a.host, label(kind))
    if (mode === '查回') {
      api.check.mockResolvedValueOnce(receipt(call(0)))
      await click(a.host, '查询上次结果')
    }
    await act(async () => button(b.host, label(kind))?.click())
    expect(api.post).toHaveBeenCalledTimes(1)
    if (dialog(b.host)) await click(b.host, '取消')
    await open(b.host, kind)
    await click(b.host, label(kind))
    expect(api.post).toHaveBeenCalledTimes(2)
    expect(call(1).key).not.toBe(call(0).key)
  })

  it(kind + ' 查回 pending、not_found、拒绝或他单结果都不释放，failed 才可改正文重开', async () => {
    const { host } = await start(kind)
    api.check.mockResolvedValueOnce({ status: 'pending' }).mockResolvedValueOnce({ status: 'not_found' })
      .mockRejectedValueOnce(new ApiClientError({ message: '拒绝', status: 403 }))
      .mockResolvedValueOnce(receipt({ ...call(0), id: 42 }))
      .mockResolvedValueOnce({ ...receipt(call(0)), resourceId: 999 })
      .mockResolvedValueOnce({ status: 'failed' })
    for (let i = 0; i < 5; i++) {
      await click(host, '查询上次结果')
      expect(button(host, '查询上次结果')).toBeTruthy()
      expect(api.success).not.toHaveBeenCalled()
    }
    await click(host, '查询上次结果')
    expect(button(host, '查询上次结果')).toBeUndefined()
    expect(api.check.mock.calls.every(args => args[0] === call(0).key && args[1] === action(kind))).toBe(true)
    if (!dialog(host)) await open(host, kind)
    await change(noteField(host), '改后重新确认')
    await click(host, label(kind))
    expect(call(1).key).not.toBe(call(0).key)
    expect(call(1).body[kind === 'adjust' ? 'reason' : 'remark']).toBe('改后重新确认')
  })

  it(kind + ' 正在创建和核对时连点不多发', async () => {
    const { host } = await mount(kind)
    await open(host, kind)
    const creating = pause(), checking = pause()
    api.post.mockImplementationOnce(async () => { await creating.promise; throw lost() })
    await act(async () => { const b = button(host, label(kind))!; b.click(); b.click() })
    expect(api.post).toHaveBeenCalledTimes(1)
    await act(async () => creating.release())
    api.check.mockImplementationOnce(async () => { await checking.promise; return receipt(call(0)) })
    await click(host, '查询上次结果')
    await act(async () => button(host, label(kind))?.click())
    expect(api.post).toHaveBeenCalledTimes(1)
    await act(async () => checking.release())
    expect(api.success).toHaveBeenCalledTimes(1)
  })
}

it('调整只生成调整单，三个原类型值与业务中文名不变', async () => {
  const { host } = await mount()
  await open(host)
  const modal = dialog(host)!
  expect(modal.textContent).toContain('生成调整单')
  expect(modal.textContent).not.toMatch(/凭证|6603|6701|6301/)
  expect(Array.from(modal.querySelectorAll('option'), option => [option.value, option.textContent])).toEqual([
    ['discount', '商业折让/抹零'], ['bad_debt', '坏账核销'], ['rounding', '尾差清零转营业外'],
  ])
  await change(modal.querySelector('select')!, 'bad_debt')
  await click(host, '确认调整')
  expect(call(0).body).toEqual({ adjustType: 'bad_debt', amount: 20, reason: '合成依据41' })
})

it.each(['切员工', '换服务', '重新登录', '撤权', '切账套'])('%s后隐藏旧稿，旧回执不能结掉当前窗口', async mode => {
  const { host } = await start()
  const checking = pause()
  api.check.mockImplementationOnce(async () => { await checking.promise; return receipt(call(0)) })
  await click(host, '查询上次结果')
  await act(async () => {
    if (mode === '切员工') login(42)
    else if (mode === '换服务') setApiClientBaseURL('https://another-fixture.invalid/api')
    else if (mode === '重新登录') login()
    else if (mode === '撤权') useAuthStore.getState().updateUser({ permissions: [] })
    else useCompanyStore.setState({ companyId: 2 })
  })
  expect(dialog(host)).toBeNull()
  if (['切员工', '换服务', '撤权'].includes(mode)) expect(button(host, '查询上次结果')).toBeUndefined()
  await act(async () => checking.release())
  expect(api.success).not.toHaveBeenCalled()
  if (mode === '撤权') await act(async () => useAuthStore.getState().updateUser({ permissions: rights }))
  if (mode === '切账套') await act(async () => useCompanyStore.setState({ companyId: 1 }))
  await open(host, 'adjust', 41, false)
  if (mode === '撤权' || mode === '切账套') {
    expect(noteField(host).value).toBe('合成依据41')
    await click(host, '确认调整')
    expect(call(1)).toEqual(call(0))
  } else {
    expect(noteField(host).value).toBe('')
    if (mode === '重新登录') {
      await change(amountField(host), '7')
      await change(noteField(host), '改过')
      await click(host, '确认调整')
      expect(api.post).toHaveBeenCalledTimes(1)
      await change(amountField(host), '20')
      await change(noteField(host), '合成依据41')
      await click(host, '确认调整')
      expect(call(1)).toEqual(call(0))
    }
  }
})

it('查询甲单期间打开乙单，甲单的结果不关闭也不覆盖乙单', async () => {
  const { host } = await start()
  await click(host, '取消')
  const checking = pause()
  api.check.mockImplementationOnce(async () => { await checking.promise; return receipt(call(0)) })
  await click(host, '查询上次结果')
  await open(host, 'adjust', 42)
  await act(async () => checking.release())
  expect(dialog(host)!.textContent).toContain('合成来源-42')
  expect(noteField(host).value).toBe('合成依据42')
  await click(host, '确认调整')
  expect(call(1).id).toBe(42)
  expect(call(1).key).not.toBe(call(0).key)
})

it.each(['adjust', 'convert'] as const)('%s 查看权限单独保留时允许核对，不允许写入', async kind => {
  const { host } = await start(kind)
  await act(async () => useAuthStore.getState().updateUser({ permissions: ['payment.view'] }))
  expect(dialog(host)).toBeNull()
  expect(button(host, label(kind))).toBeUndefined()
  api.check.mockResolvedValueOnce(receipt(call(0)))
  await click(host, '查询上次结果')
  expect(api.post).toHaveBeenCalledTimes(1)
  expect(api.success).toHaveBeenCalledTimes(1)
})

it('首次可信的业务拒绝可以修改，已不确定后即使收到同样错误仍留原键', async () => {
  const { host } = await mount()
  await open(host)
  const err = new ApiClientError({ status: 400, code: 'VALIDATION_ERROR', message: '金额不合要求' })
  api.post.mockRejectedValueOnce(err).mockRejectedValueOnce(lost()).mockRejectedValueOnce(err)
  await click(host, '确认调整')
  expect(button(host, '查询上次结果')).toBeUndefined()
  expect(amountField(host).disabled).toBe(false)
  await change(amountField(host), '9.01')
  await click(host, '确认调整')
  await click(host, '确认调整')
  expect(button(host, '查询上次结果')).toBeTruthy()
  expect(amountField(host).disabled).toBe(true)
  await click(host, '确认调整')
  expect(call(1).body.amount).toBe(9.01)
  expect(call(1)).toEqual(call(2))
  expect(call(2)).toEqual(call(3))
})

it('超额转换显示并提交用户确认的精确金额，不将历史非分金额暗中取整', async () => {
  const { host, draw } = await mount('convert')
  await draw(true, 10.01)
  await open(host, 'convert')
  expect(dialog(host)!.textContent).toContain('本次确认转换金额 ¥10.01')
  await click(host, '确认转换')
  expect(call(0).body.amount).toBe(10.01)
  await draw(true, 10.019)
  await open(host, 'convert')
  await click(host, '确认转换')
  expect(api.post).toHaveBeenCalledTimes(1)
})

it.each([-60000, 7 * 86400000 - 120000])('重试时差 %i ms，允许查回，不允许再发', async age => {
  const t = Date.now()
  vi.spyOn(Date, 'now').mockReturnValue(t)
  const { host, draw } = await start()
  vi.mocked(Date.now).mockReturnValue(t + age)
  await draw()
  await click(host, '确认调整')
  expect(api.post).toHaveBeenCalledTimes(1)
  expect(host.textContent).toContain('安全重试期限')
  api.check.mockResolvedValueOnce(receipt(call(0)))
  await click(host, '查询上次结果')
  expect(api.success).toHaveBeenCalledTimes(1)
})

it('原单和备注不明文保存，异单摘要或本地写入失败都不可继续发送', async () => {
  const { host, draw } = await start()
  await click(host, '取消')
  await open(host, 'adjust', 42)
  api.post.mockRejectedValueOnce(lost())
  await click(host, '确认调整')
  await draw(false)
  const rows = Object.entries(localStorage).filter(([k]) => k.includes('payment-record-v1'))
  expect(rows).toHaveLength(2)
  expect(JSON.stringify(rows)).not.toMatch(/合成来源|合成单位|合成依据|amount|reason/)
  const [key] = rows.find(([,v]) => v.includes(call(1).key))!
  localStorage.setItem(key, rows.find(([,v]) => v.includes(call(0).key))![1])
  await draw()
  await click(host.querySelector('[data-id="42"]')!, '坏账/折让调整')
  expect(dialog(host)).toBeNull()
  await open(host, 'adjust', 41, false)
  api.check.mockResolvedValueOnce(receipt(call(0)))
  await click(host, '查询上次结果')
  await open(host)
  vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new DOMException('synthetic quota') })
  await click(host, '确认调整')
  expect(api.post).toHaveBeenCalledTimes(2)
})

it('原账款正确但回执实际金额不同，保留待核对', async () => {
  const { host } = await start()
  api.check.mockResolvedValueOnce({ ...receipt(call(0)), data: { ...response(call(0)), amount: 25 } })
  await click(host, '查询上次结果')
  expect(button(host, '查询上次结果')).toBeTruthy()
  expect(api.success).not.toHaveBeenCalled()
})

it('可转余额上升且原请求未送达，先核对再按原额重试，不转新增余额', async () => {
  const { host, draw } = await start('convert')
  await click(host, '取消')
  await draw(true, 25)
  await open(host, 'convert', 41, false)
  expect(dialog(host)?.textContent).toContain('可转余额已变化')
  expect(dialog(host)?.textContent).toContain('本次确认转换金额 ¥20.00')
  expect(button(host, '确认转换')!.disabled).toBe(true)
  api.check.mockResolvedValueOnce({ status: 'pending' }).mockResolvedValueOnce({ status: 'not_found' })
  await click(host, '查询上次结果')
  expect(button(host, '确认转换')!.disabled).toBe(true)
  await click(host, '查询上次结果')
  await click(host, '确认转换')
  expect(api.post).toHaveBeenCalledTimes(2)
  expect(call(1)).toEqual(call(0))
  expect(call(1).body.amount).toBe(20)
})

it('同一原单换人后不显示旧金额和说明，登录回来只允许核对或重填原内容', async () => {
  const { host } = await start()
  await act(async () => login(42))
  expect(button(host, '查询上次结果')).toBeUndefined()
  await open(host, 'adjust', 41, false)
  expect(noteField(host).value).toBe('')
  expect(amountField(host).value).toBe('100')
  await act(async () => login(31))
  expect(dialog(host)).toBeNull()
  expect(button(host, '查询上次结果')).toBeTruthy()
  await open(host, 'adjust', 41, false)
  expect(noteField(host).value).toBe('')
  await change(noteField(host), '借用原单')
  await click(host, '确认调整')
  expect(api.post).toHaveBeenCalledTimes(1)
})

it('确认时发现其他窗口已处理，即使尚未收到 storage 事件，也不重发旧稿', async () => {
  const { host } = await start()
  const key = Object.keys(localStorage).find(k => k.includes('payment-record-v1'))!
  localStorage.setItem(key, 'done-' + Date.now() + '-synthetic')
  await click(host, '确认调整')
  expect(api.post).toHaveBeenCalledTimes(1)
  expect(dialog(host)).toBeNull()
})

it('状态查询不符后未决不能误用另一种操作的键', async () => {
  const a = await start('adjust'), b = await mount('convert')
  await open(b.host, 'convert')
  api.post.mockRejectedValueOnce(lost())
  await click(b.host, '确认转换')
  expect(call(1).key).not.toBe(call(0).key)
  api.check.mockResolvedValueOnce(receipt(call(1))).mockResolvedValueOnce(receipt(call(0)))
  await click(a.host, '查询上次结果')
  await click(b.host, '查询上次结果')
  expect(api.check.mock.calls[0].slice(0, 2)).toEqual([call(0).key, action('adjust')])
  expect(api.check.mock.calls[1].slice(0, 2)).toEqual([call(1).key, action('convert')])
  expect(api.success).not.toHaveBeenCalled()
  expect(button(a.host, '查询上次结果')).toBeTruthy()
  expect(button(b.host, '查询上次结果')).toBeTruthy()
})
