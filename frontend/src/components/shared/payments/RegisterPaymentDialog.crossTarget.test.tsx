// @vitest-environment jsdom
import { stubFinanceStorage } from '@/test/financeStorage'
import { act } from 'react'
import { createHash, randomUUID } from 'node:crypto'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { RegisterPaymentDialog } from './RegisterPaymentDialog'
import { useAuthStore } from '@/store/authStore'


Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

beforeEach(() => {
  localStorage.clear()
  useAuthStore.setState({ user: { id: 31, roleId: 5, permissions: ['payment.execute', 'finance.account.view'] } as never })
  stubFinanceStorage()
  vi.stubGlobal('crypto', { randomUUID, subtle: {
    digest: async (_algorithm: string, input: Uint8Array) => Uint8Array.from(createHash('sha256').update(input).digest()).buffer,
  } })
})
afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.clear()
  useAuthStore.setState({ user: null })
})

const fixture = vi.hoisted(() => ({
  statusCalls: [] as Array<{ key: string; action: string }>,
  payCalls: [] as Array<{ id: number; requestKey: string; body: Record<string, unknown> }>,
  toasts: [] as string[],
  failWith: null as unknown,
  receiptStatus: 'success' as 'success' | 'failed' | 'pending' | 'not_found',
  balance: 1000,
  pendingConfirm: null as null | (() => void),
}))

vi.mock('@/components/shared/AppDialog', () => ({
  AppDialog: ({ title, children, footer }: { title?: React.ReactNode; children?: React.ReactNode; footer?: React.ReactNode }) =>
    <div>{title}{children}{footer}</div>,
}))
vi.mock('@/components/shared/DatePicker', () => ({
  DatePicker: ({ value, onChange }: { value: string; onChange?: (v: string) => void }) => (
    <input data-testid="pay-date" value={value} onChange={e => onChange?.(e.target.value)} />
  ),
}))
vi.mock('@/components/shared/payments/BackfillRequestDialog', () => ({ BackfillRequestDialog: () => null }))
vi.mock('./usePaymentViewInvalidation', () => ({ usePaymentViewInvalidation: () => () => {} }))
vi.mock('@/lib/toast', () => ({ toast: { success: (m: string) => fixture.toasts.push(m), error: vi.fn(), warning: vi.fn() } }))
vi.mock('@/lib/confirm', () => ({ confirmAction: ({ onConfirm }: { onConfirm?: () => void }) => { fixture.pendingConfirm = onConfirm ?? null } }))
vi.mock('@/components/ui/select', () => {
  const SelectItem = ({ value, children }: { value: string; children?: React.ReactNode }) => <option value={value}>{children}</option>
  return {
    Select: ({ value, onValueChange, children }: { value: string; onValueChange?: (v: string) => void; children?: React.ReactNode }) => (
      <select value={value} onChange={e => onValueChange?.(e.target.value)}>{children}</select>
    ),
    SelectTrigger: () => null,
    SelectValue: () => null,
    SelectContent: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
    SelectItem,
  }
})
vi.mock('@/api/finance', () => ({ getActiveAccountsApi: async () => [{ id: 1, name: '验收账户', currentBalance: fixture.balance }] }))
vi.mock('@/api/payments', () => ({
  payApi: async (id: number, d: object, requestKey: string) => {
    fixture.payCalls.push({ id, requestKey, body: d as Record<string, unknown> })
    if (fixture.failWith) throw fixture.failWith
    return { entryId: 80, newPaid: 60, newBalance: 40, status: 2 }
  },
}))
vi.mock('@/api/operation-requests', () => ({
  getOperationRequestStatusApi: async (key: string, action: string) => {
    fixture.statusCalls.push({ key, action })
    const resourceId = Number(action.split('.').at(-1))
    return { status: fixture.receiptStatus, resourceType: 'payment_record', resourceId, message: '',
      data: fixture.receiptStatus === 'success' ? { entryId: 80, newPaid: 60, newBalance: 40, status: 2 } : null }
  },
}))

const hosts: HTMLDivElement[] = []
const roots: Array<ReturnType<typeof createRoot>> = []
const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
let closeCount = 0

const REC = (id: number, orderNo: string) => ({
  id, orderNo, partyName: `供应商${id}`, totalAmount: 100, balance: 50, status: 2, confirmStatus: 1,
} as never)

async function renderInto(root: ReturnType<typeof createRoot>, record: unknown) {
  await act(async () => root.render(
    <QueryClientProvider client={qc}>
      <RegisterPaymentDialog open onClose={() => { closeCount++ }} type={1} record={record as never} />
    </QueryClientProvider>,
  ))
  await act(async () => { await Promise.resolve() })
  await act(async () => { await new Promise(r => setTimeout(r, 0)) })
}

async function mount(record: unknown) {
  const host = document.createElement('div'); document.body.append(host); hosts.push(host)
  const root = createRoot(host); roots.push(root)
  await renderInto(root, record)
  return { host, root, rerender: (r: unknown) => renderInto(root, r) }
}

const button = (text: string) =>
  Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes(text))!
const numInput = () => document.querySelector<HTMLInputElement>('input[type=number]')!

async function setAmount(v: string) {
  await act(async () => {
    const el = numInput()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, v)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

afterEach(() => {
  useAuthStore.setState({ user: null })
  roots.splice(0).forEach(r => { try { r.unmount() } catch { /* 已卸载 */ } })
  hosts.splice(0).forEach(h => h.remove())
  qc.clear()
  fixture.statusCalls.length = 0; fixture.payCalls.length = 0; fixture.toasts.length = 0
  fixture.failWith = null; closeCount = 0; fixture.balance = 1000; fixture.pendingConfirm = null
  fixture.receiptStatus = 'success'
})

async function fillPayment(amount = '20') {
  await act(async () => {
    const select = document.querySelector<HTMLSelectElement>('select')!
    select.value = '1'
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await setAmount(amount)
}

const lost = { code: 'NETWORK_ERROR' }
async function register(failure: unknown) {
  fixture.failWith = failure
  await act(async () => button('确认登记').click())
}

it('查询确认成功后再开原单，不带入已记账的金额和资金账户', async () => {
  const { root, rerender } = await mount(REC(1, 'AP-A-1'))
  try {
    await fillPayment()
    await register(lost)
    await act(async () => button('查询上次结果').click())
    expect(closeCount).toBe(1)
    await rerender(REC(1, 'AP-A-1'))
    expect(numInput().value).toBe('')
    await setAmount('20')
    await register(null)
    expect(fixture.payCalls).toHaveLength(1)
    await fillPayment()
    await register(null)
    expect(fixture.payCalls).toHaveLength(2)
    expect(fixture.payCalls[1].requestKey).not.toBe(fixture.payCalls[0].requestKey)
  } finally { await act(async () => root.unmount()) }
})

it.each([401, 403, 409, 503])('登记已提交但断线，重试收到 %s 仍保留原键和核对入口', async status => {
  const { root } = await mount(REC(1, 'AP-A-1'))
  try {
    await fillPayment()
    await register(lost)
    const original = fixture.payCalls[0]
    await register({ status })
    expect(button('查询上次结果')).toBeTruthy()
    expect(closeCount).toBe(0)
    await register(null)
    expect(fixture.payCalls).toEqual([original, original, original])
    expect(closeCount).toBe(1)
  } finally { await act(async () => root.unmount()) }
})

it('未确认时拒绝改金额套用原键，查无回执继续保留，明确失败才可按新键提交', async () => {
  const { root } = await mount(REC(1, 'AP-A-1'))
  try {
    await fillPayment()
    await register(lost)
    const firstKey = fixture.payCalls[0].requestKey
    await setAmount('15')
    await register(null)
    expect(fixture.payCalls).toHaveLength(1)
    fixture.receiptStatus = 'not_found'
    await act(async () => button('查询上次结果').click())
    await register(null)
    expect(fixture.payCalls).toHaveLength(1)
    fixture.receiptStatus = 'failed'
    await act(async () => button('查询上次结果').click())
    expect(fixture.statusCalls).toEqual(Array.from({ length: 2 }, () => ({ key: firstKey, action: 'payment.record.pay.1' })))
    await register(null)
    expect(fixture.payCalls).toHaveLength(2)
    expect(fixture.payCalls[1].requestKey).not.toBe(firstKey)
    expect(fixture.payCalls[1].body.amount).toBe(15)
  } finally { await act(async () => root.unmount()) }
})

it('切到账款 B 仍核本单余额，B 成功后回到 A 仍查原键和原单号', async () => {
  const { root, rerender } = await mount(REC(1, 'AP-A-1'))
  try {
    await fillPayment()
    await register(lost)
    const firstKey = fixture.payCalls[0].requestKey
    await rerender(REC(2, 'AP-B-2'))
    expect(numInput().value).toBe('')
    await register(null)
    expect(fixture.payCalls).toHaveLength(1)
    await fillPayment('70')
    await register(null)
    expect(fixture.payCalls).toHaveLength(1)
    await setAmount('10')
    await register(null)
    expect(fixture.payCalls.map(p => p.id)).toEqual([1, 2])
    await rerender(REC(1, 'AP-A-1'))
    expect(document.body.textContent).toContain('没有收到')
    await act(async () => button('查询上次结果').click())
    expect(fixture.statusCalls).toEqual([{ key: firstKey, action: 'payment.record.pay.1' }])
    expect(fixture.toasts.at(-1)).toContain('AP-A-1')
  } finally { await act(async () => root.unmount()) }
})

it('透支确认挂起时经历撤权和重新授权，或窗口已卸载，旧确认不能继续付款', async () => {
  fixture.balance = 0
  const { root } = await mount(REC(1, 'AP-A-1'))
  await fillPayment()
  await register(null)
  const stale = fixture.pendingConfirm!
  await act(async () => useAuthStore.setState({ user: { id: 31, roleId: 5, permissions: ['payment.view'] } as never }))
  await act(async () => useAuthStore.setState({ user: { id: 31, roleId: 5, permissions: ['payment.execute', 'finance.account.view'] } as never }))
  await act(async () => stale())
  expect(fixture.payCalls).toHaveLength(0)
  await register(null)
  const afterRenew = fixture.pendingConfirm!
  expect(afterRenew).not.toBe(stale)
  await act(async () => root.unmount())
  await act(async () => afterRenew())
  expect(fixture.payCalls).toHaveLength(0)
})

it('连按登记同单只发送一次，重试收到拒绝时仍可查询原单', async () => {
  const { root } = await mount(REC(1, 'AP-A-1'))
  try {
    await fillPayment()
    fixture.failWith = lost
    await act(async () => {
      const form = document.querySelector('form')!
      for (let i = 0; i < 2; i++) form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(fixture.payCalls).toHaveLength(1)
    await register({ status: 403 })
    await act(async () => button('查询上次结果').click())
    expect(fixture.statusCalls).toEqual([{ key: fixture.payCalls[0].requestKey, action: 'payment.record.pay.1' }])
    expect(closeCount).toBe(1)
  } finally { await act(async () => root.unmount()) }
})

it('原单未确认时离线重试不排队到切单复联后才发，核对仍指向原单', async () => {
  const { root, rerender } = await mount(REC(1, 'AP-A-1'))
  try {
    await fillPayment()
    await register(lost)
    await act(async () => onlineManager.setOnline(false))
    await register(lost)
    const beforeReconnect = fixture.payCalls.length
    await rerender(REC(2, 'AP-B-2'))
    await act(async () => {
      onlineManager.setOnline(true)
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    expect(fixture.payCalls).toHaveLength(beforeReconnect)
    await act(async () => button('查询上次结果').click())
    expect(fixture.statusCalls).toEqual([{ key: fixture.payCalls[0].requestKey, action: 'payment.record.pay.1' }])
    expect(closeCount).toBe(0)
  } finally {
    await act(async () => { onlineManager.setOnline(true); root.unmount() })
  }
})

it.each([
  { reason: '明确未发出', failure: new Error('本次请求未发出'), uncertain: false },
  { reason: '未收到回复', failure: lost, uncertain: true },
])('离线时第一笔付款$reason，不能在切到另一账款后因恢复网络自动发出', async ({ failure, uncertain }) => {
  const { root, rerender } = await mount(REC(1, 'AP-A-1'))
  try {
    await fillPayment()
    await act(async () => onlineManager.setOnline(false))
    // 网络状态本身不能替代实际调用结果。
    await register(failure)
    expect(Boolean(button('查询上次结果'))).toBe(uncertain)
    const beforeReconnect = fixture.payCalls.length
    expect(beforeReconnect).toBe(1)
    fixture.failWith = null
    await rerender(REC(2, 'AP-B-2'))
    await act(async () => {
      onlineManager.setOnline(true)
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    expect(fixture.payCalls).toHaveLength(beforeReconnect)
    expect(closeCount).toBe(0)
  } finally {
    await act(async () => { onlineManager.setOnline(true); root.unmount() })
  }
})

it('同一透支确认回调只发一次，跨账款迟到的成功不关闭 B 或清空新输入', async () => {
  fixture.balance = 0
  const { root, rerender } = await mount(REC(1, 'AP-A-1'))
  try {
    await fillPayment()
    await register(null)
    const confirm = fixture.pendingConfirm!
    await rerender(REC(2, 'AP-B-2'))
    await setAmount('13')
    await act(async () => { confirm(); confirm() })
    expect(fixture.payCalls).toHaveLength(1)
    expect(fixture.payCalls[0]).toMatchObject({ id: 1, body: { amount: 20 } })
    expect(closeCount).toBe(0)
    expect(numInput().value).toBe('13')
  } finally { await act(async () => root.unmount()) }
})

it('余额不足确认已打开时撤权，原确认回调不能发送付款请求', async () => {
  fixture.balance = 0
  const { root } = await mount(REC(1, 'AP-A-1'))
  await act(async () => {
    const sel = document.querySelector<HTMLSelectElement>('select')!
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(sel, '1')
    sel.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await setAmount('7')
  await act(async () => button('确认登记').click())
  expect(fixture.pendingConfirm).toBeTypeOf('function')
  await act(async () => useAuthStore.setState({ user: { id: 31, roleId: 5, permissions: ['payment.view'] } as never }))
  await act(async () => { fixture.pendingConfirm?.(); await Promise.resolve() })
  expect(fixture.payCalls).toHaveLength(0)
  expect(document.querySelector('button[type="submit"]')).toBeNull()
  await act(async () => root.unmount())
})

it('★ 付款「查询上次结果」要按本次账款 ID 定位；切到另一笔后查询上一笔成功不得关掉当前弹窗，提示要点出原单号', async () => {
  const { root, rerender } = await mount(REC(1, 'AP-A-1'))
  // 账户下拉在 mock 里是原生 <select>：直接设值（否则 handlePay 会因未选账户提前返回）
  await act(async () => {
    const sel = document.querySelector<HTMLSelectElement>('select')!
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(sel, '1')
    sel.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await setAmount('5')
  fixture.failWith = Object.assign(new Error('Network Error'), { code: 'NETWORK_ERROR' })
  await act(async () => button('确认登记').click())
  fixture.pendingConfirm = null
  expect(fixture.payCalls).toHaveLength(1)
  expect(fixture.payCalls[0].id).toBe(1)

  await rerender(REC(2, 'AP-B-2'))                     // 切到另一笔（未提交）
  const before = closeCount
  await act(async () => button('查询上次结果').click())
  await act(async () => { await Promise.resolve() })

  // 查询必须带本次账款 ID（否则同键多条查不到；同键一条时又会误定位/误关）
  expect(fixture.statusCalls.at(-1)!.action).toBe('payment.record.pay.1')
  // 当前看的是 2：不得关弹窗
  expect(closeCount).toBe(before)
  // 成功提示要点出被确认的原单号
  expect(fixture.toasts.some(t => t.includes('AP-A-1'))).toBe(true)
  await act(async () => root.unmount())
})

it('★ 余额不足确认挂起期间切到另一笔，执行原确认仍必须写原账款（id/金额/日期/单号取提交时快照）', async () => {
  // 这正是本次审查纠正的边界：写入用的是 mutation 参数 id，而「余额不足确认」的回调可能
  // 在用户切到另一笔之后才被执行——真实写入本仍为 A，会被**误标成 B** 的是回执查询身份
  // （以及从当前表单取的金额/日期快照）。
  fixture.balance = 0                                  // 触发余额不足二次确认
  const { root, rerender } = await mount(REC(1, 'AP-A-1'))
  await act(async () => {
    const sel = document.querySelector<HTMLSelectElement>('select')!
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(sel, '1')
    sel.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await setAmount('7')
  // 捕获**提交前**的原日期，断言用它（硬编码具体日期会在换日后假失败）
  const originalDate = document.querySelector<HTMLInputElement>('[data-testid="pay-date"]')!.value
  fixture.failWith = Object.assign(new Error('Network Error'), { code: 'NETWORK_ERROR' })
  await act(async () => button('确认登记').click())
  expect(typeof fixture.pendingConfirm).toBe('function')   // 确认框挂起，尚未提交
  expect(fixture.payCalls).toHaveLength(0)

  await rerender(REC(2, 'AP-B-2'))                      // 挂起期间切到另一笔
  // 并在 B 上把金额/日期改成不同值。**注意**：真实写入目标始终是 A（mutation 参数 id 未被改动），
  // 「钱记到 B」不会发生；这里要看住的是**回执查询身份**与**载荷快照**——若它们取当前表单/当前 record，
  // 就会以 B 的身份去查 A 那次提交的回执、或把 A 的付款按 B 的金额/日期提交
  await setAmount('999')
  await act(async () => {
    const dateEl = document.querySelector<HTMLInputElement>('[data-testid="pay-date"]')!
    // 选一个与**提交前原日期必然不同**的值（原日期恰好是 12-31 时，固定 12-31 就不构成改变）
    const otherDate = originalDate === '2026-12-31' ? '2026-12-30' : '2026-12-31'
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(dateEl, otherDate)
    dateEl.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => { fixture.pendingConfirm?.(); await Promise.resolve() })

  // 实际写入的仍是 A，且金额/日期取的是**提交时快照**而非 B 上的当前值
  expect(fixture.payCalls).toHaveLength(1)
  expect(fixture.payCalls[0].id).toBe(1)
  expect(fixture.payCalls[0].body.amount).toBe(7)
  expect(fixture.payCalls[0].body.paymentDate).toBe(originalDate)

  // 查询与提示也必须指 A，且不得关掉当前正在看的 B
  const before = closeCount
  await act(async () => button('查询上次结果').click())
  await act(async () => { await Promise.resolve() })
  expect(fixture.statusCalls.at(-1)!.action).toBe('payment.record.pay.1')
  expect(fixture.toasts.some(t => t.includes('AP-A-1'))).toBe(true)
  expect(closeCount).toBe(before)
  await act(async () => root.unmount())
})
