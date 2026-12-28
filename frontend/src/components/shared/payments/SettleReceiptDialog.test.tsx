// @vitest-environment jsdom
import { stubFinanceStorage } from '@/test/financeStorage'
import { act } from 'react'
import { createHash, randomUUID } from 'node:crypto'
import { createRoot } from 'react-dom/client'
import { useAuthStore } from '@/store/authStore'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { SettleReceiptDialog } from './SettleReceiptDialog'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

beforeEach(() => {
  localStorage.clear()
  useAuthStore.setState({ user: { id: 31, roleId: 5, permissions: ['payment.execute'] } as never })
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
  /** 回执查询实际收到的 (requestKey, action)——本文件断言的就是这里的 action */
  statusCalls: [] as Array<{ key: string; action: string }>,
  settleCalls: [] as Array<{ id: number; requestKey: string }>,
  createCalls: [] as Array<{ amount: number; requestKey: string }>,
  deferConfirm: false,
  confirm: null as null | (() => void),
  allowed: true,
  receiptStatus: 'success' as 'pending' | 'success' | 'failed' | 'not_found',
  /** 非 null 时提交抛该错误（模拟超时/断网这类「结果未确认」） */
  failWith: null as unknown,
  toasts: [] as string[],
  /** 取证用：置 true 时回执查询挂起，直到测试调用 statusResolver */
  deferStatus: false,
  statusResolver: null as null | (() => void),
  accounts: vi.fn(async () => [{ id: 1, name: '测试账户', currentBalance: -100 }]),
  payments: vi.fn(async () => ({
    list: [{
      id: 6, orderNo: 'AP-TEST-1', partyName: '验收测试供应商', balance: 20,
      status: 2, confirmStatus: 1, dueDate: '2026-09-29',
    }],
  })),
  statements: vi.fn(async () => ({ list: [] as Array<Record<string, unknown>> })),
}))

vi.mock('@/components/shared/AppDialog', () => ({
  AppDialog: ({ title, children, footer }: { title?: React.ReactNode; children?: React.ReactNode; footer?: React.ReactNode }) =>
    <div>{title}{children}{footer}</div>,
}))
vi.mock('@/components/finder/CustomerFinder', () => ({ CustomerFinder: () => null }))
vi.mock('@/components/finder/SupplierFinder', () => ({ SupplierFinder: () => null }))
vi.mock('@/hooks/usePermission', () => ({ usePermission: () => ({ can: () => fixture.allowed }) }))
vi.mock('@/hooks/useActiveWorkspaceTab', () => ({ useActiveWorkspaceTab: () => true }))
vi.mock('@/components/shared/DatePicker', () => ({ DatePicker: ({ value }: { value: string }) => <input value={value} readOnly /> }))
vi.mock('@/lib/toast', () => ({
  toast: { success: (m: string) => fixture.toasts.push(m), error: vi.fn(), warning: vi.fn() },
}))
// 继续核销不动账户、不弹余额确认；这里仍兜底直接执行，避免测试卡在确认框
vi.mock('@/lib/confirm', () => ({ confirmAction: ({ onConfirm }: { onConfirm: () => void }) => {
  if (fixture.deferConfirm) fixture.confirm = onConfirm
  else onConfirm()
} }))
vi.mock('@/components/ui/select', () => {
  const SelectItem = (_props: { value: string; children?: React.ReactNode }) => null
  ;(SelectItem as unknown as { __isSelectItem?: boolean }).__isSelectItem = true
  const flatten = (node: React.ReactNode): Array<{ props: { value: string; children?: React.ReactNode } }> => {
    const out: Array<{ props: { value: string; children?: React.ReactNode } }> = []
    const walk = (n: React.ReactNode): void => {
      if (Array.isArray(n)) { n.forEach(walk); return }
      if (!n || typeof n !== 'object') return
      const el = n as { type?: unknown; props?: { children?: React.ReactNode } }
      if ((el.type as { __isSelectItem?: boolean } | undefined)?.__isSelectItem) {
        out.push(el as unknown as { props: { value: string; children?: React.ReactNode } })
        return
      }
      if (el.props?.children !== undefined) walk(el.props.children)
    }
    walk(node)
    return out
  }
  return {
    Select: ({ value, onValueChange, children }: { value: string; onValueChange?: (v: string) => void; children?: React.ReactNode }) => (
      <select value={value} onChange={e => onValueChange?.(e.target.value)}>
        {flatten(children).map(it => <option key={it.props.value} value={it.props.value}>{it.props.children}</option>)}
      </select>
    ),
    SelectTrigger: () => null,
    SelectValue: () => null,
    SelectContent: () => null,
    SelectItem,
  }
})
vi.mock('@/api/finance', () => ({
  getActiveAccountsApi: fixture.accounts,
}))
vi.mock('@/api/payments', () => ({
  getPaymentsApi: fixture.payments,
  getStatementsApi: fixture.statements,
  createReceiptApi: async ({ amount }: { amount: number }, requestKey: string) => {
    fixture.createCalls.push({ amount, requestKey })
    if (fixture.failWith) throw fixture.failWith
    return { id: 1, receiptNo: 'PY-NEW', amount, settledAmount: 0, balance: amount }
  },
  settleReceiptApi: async (id: number, _alloc: unknown, requestKey: string) => {
    fixture.settleCalls.push({ id, requestKey })
    if (fixture.failWith) throw fixture.failWith
    return { id, receiptNo: 'PY202609290' + id, settledAmount: 20, balance: 10 }
  },
}))
vi.mock('@/api/operation-requests', () => ({
  getOperationRequestStatusApi: async (key: string, action: string) => {
    fixture.statusCalls.push({ key, action })
    const create = action === 'payment.receipt.create'
    const id = create ? 1 : Number(action.split('.').at(-1))
    const data = create
      ? { id, receiptNo: 'PY-NEW', amount: fixture.createCalls.at(-1)?.amount, settledAmount: 0, balance: 20 }
      : { id, receiptNo: 'PY202609290' + id, settledAmount: 20, balance: 10 }
    const payload = { status: fixture.receiptStatus, data: fixture.receiptStatus === 'success' ? data : null,
      resourceType: 'payment_receipt', resourceId: id, message: '来自回执查询' }
    if (fixture.deferStatus) {
      return await new Promise(res => { fixture.statusResolver = () => res(payload) })
    }
    return payload
  },
}))

const hosts: HTMLDivElement[] = []
let closeCount = 0
const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })

const RECEIPT_A = {
  id: 77, receiptNo: 'PY20260929077', type: 1, partyName: '验收测试供应商',
  partyId: null, amount: 30, settledAmount: 0, balance: 30, status: 1,
  paymentDate: '2026-09-29', method: '转账',
}
const RECEIPT_B = { ...RECEIPT_A, id: 88, receiptNo: 'PY20260929088' }

async function renderInto(root: ReturnType<typeof createRoot>, receipt: unknown, target?: 'statement') {
  await act(async () => root.render(
    <QueryClientProvider client={qc}>
      <SettleReceiptDialog
        open
        onClose={() => { closeCount++ }}
        type={1}
        settlementTypes="1"
        target={target}
        receipt={receipt as never}
      />
    </QueryClientProvider>,
  ))
  // 候选是异步查询，等它落地（多等一轮宏任务，让 isFetching 归位）
  await act(async () => { await Promise.resolve() })
  await act(async () => { await new Promise(r => setTimeout(r, 0)) })
}

/** 继续核销模式：receipt 固定，弹窗打开即进入「继续核销 — PY20260929077」 */
async function mount(receipt: unknown = RECEIPT_A, target?: 'statement') {
  const host = document.createElement('div'); document.body.append(host); hosts.push(host)
  const root = createRoot(host)
  await renderInto(root, receipt, target)
  return { host, root, rerender: (r: unknown) => renderInto(root, r) }
}

const button = (host: HTMLElement, text: string) =>
  Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes(text))!

const field = (host: HTMLElement, placeholder: string) =>
  host.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`)!

/** 候选行的「本次核销金额」输入框（placeholder 0.00） */
const allocInput = (host: HTMLElement) => field(host, '0.00')

/** 原生 setter + input 事件：React 的受控 input 只认这种方式的事件 */
async function setField(el: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

/** 把候选的核销金额填满（该笔余额 ≤ 汇款单余额，故分配后 unallocated ≥ 0，可提交） */
async function allocateFull(host: HTMLElement) {
  await act(async () => button(host, '全额').click())
}

afterEach(() => {
  hosts.splice(0).forEach(h => h.remove())
  qc.clear()
  fixture.statusCalls.length = 0; fixture.settleCalls.length = 0
  fixture.toasts.length = 0; closeCount = 0
  fixture.receiptStatus = 'success'; fixture.failWith = null
  fixture.deferStatus = false; fixture.statusResolver = null
  fixture.createCalls.length = 0
  fixture.deferConfirm = false; fixture.confirm = null; fixture.allowed = true
})

const lost = { code: 'NETWORK_ERROR' }
async function submitAllocation(host: HTMLElement, failure: unknown) {
  fixture.failWith = failure
  await act(async () => button(host, '确认核销').click())
}

it('A、B 两单都丢响应后，切回 A 先查 A，B 的权限拒绝不清 A，核清 A 后 B 保留原键', async () => {
  const { host, root, rerender } = await mount(RECEIPT_A)
  try {
    await allocateFull(host)
    await submitAllocation(host, lost)
    await rerender(RECEIPT_B)
    await allocateFull(host)
    await submitAllocation(host, lost)
    await submitAllocation(host, { status: 403 })
    const [a, b] = fixture.settleCalls
    await rerender(RECEIPT_A)
    expect(host.textContent).toContain('没有收到')
    await act(async () => button(host, '查询上次结果').click())
    expect(fixture.statusCalls[0]).toEqual({ action: 'payment.receipt.settle.77', key: a.requestKey })
    await rerender(RECEIPT_B)
    expect(host.textContent).toContain('没有收到')
    await allocateFull(host)
    await submitAllocation(host, null)
    expect(fixture.settleCalls).toEqual([a, b, b, b])
  } finally { await act(async () => root.unmount()) }
})

it('同一汇款单在途查到失败也不能丢后续重试，核销金额改动不得按旧键提交', async () => {
  const { host, root } = await mount(RECEIPT_A)
  try {
    await allocateFull(host)
    await submitAllocation(host, lost)
    const [first] = fixture.settleCalls
    fixture.deferStatus = true
    fixture.receiptStatus = 'failed'
    await act(async () => button(host, '查询上次结果').click())
    await submitAllocation(host, { status: 409 })
    await act(async () => { fixture.statusResolver!(); await Promise.resolve() })
    await setField(allocInput(host), '15')
    await submitAllocation(host, null)
    expect(fixture.settleCalls).toEqual([first, first])
    expect(host.textContent).toContain('没有收到')
    await setField(allocInput(host), '20.00')
    await submitAllocation(host, null)
    expect(fixture.settleCalls).toEqual([first, first, first])
  } finally { await act(async () => root.unmount()) }
})

async function fillNewReceipt(host: HTMLElement) {
  await setField(field(host, '输入供应商名称'), '验收测试供应商')
  await setField(host.querySelector<HTMLInputElement>('input[id$="-amount"]')!, '20')
  await act(async () => {
    const select = Array.from(host.querySelectorAll('select')).find(s => s.querySelector('option[value="1"]'))!
    select.value = '1'
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

it('新建汇款断线后重试被拒，改金额不能再建另一张，原正文仍使用原键', async () => {
  const { host, root } = await mount(null)
  try {
    await fillNewReceipt(host)
    const submit = async (failure: unknown) => {
      fixture.failWith = failure
      await act(async () => button(host, '仅登记不核销').click())
    }
    await submit(lost)
    await submit({ status: 403 })
    const [original] = fixture.createCalls
    expect(original.amount).toBe(20)
    await setField(host.querySelector<HTMLInputElement>('input[id$="-amount"]')!, '30')
    await submit(null)
    expect(fixture.createCalls).toEqual([original, original])
    await setField(host.querySelector<HTMLInputElement>('input[id$="-amount"]')!, '20.00')
    await submit(null)
    expect(fixture.createCalls).toEqual([original, original, original])
  } finally { await act(async () => root.unmount()) }
})

it.each([true, false])('透支确认挂起后切换汇款单，只在仍获权时处理原新建单一次，授权为 %s', async allowed => {
  fixture.deferConfirm = true
  const { host, root, rerender } = await mount(null)
  try {
    await fillNewReceipt(host)
    await act(async () => button(host, '仅登记不核销').click())
    expect(fixture.confirm).toBeTypeOf('function')
    fixture.allowed = allowed
    await rerender(RECEIPT_B)
    await allocateFull(host)
    await act(async () => { fixture.confirm!(); fixture.confirm!() })
    expect(fixture.settleCalls).toHaveLength(0)
    expect(fixture.createCalls.map(c => c.amount)).toEqual(allowed ? [20] : [])
    expect(closeCount).toBe(0)
    expect(allocInput(host).value).toBe('20.00')
  } finally { await act(async () => root.unmount()) }
})

it.each(['empty', 'error'])('资金账户查询 %s 时显示相应原因并阻止登记', async state => {
  if (state === 'empty') fixture.accounts.mockResolvedValueOnce([])
  else fixture.accounts.mockRejectedValueOnce(new Error('模拟账户读取失败'))
  const { host, root } = await mount(null)
  try {
    await vi.waitFor(() => expect(host.textContent).toContain(state === 'empty' ? '暂无启用的资金账户' : '账户读取失败'))
    expect(button(host, '仅登记不核销').disabled).toBe(true)
    expect(Boolean(button(host, '重读账户'))).toBe(state === 'error')
  } finally {
    await act(async () => root.unmount())
  }
})

it('供应商对账单在核销前提示含待财务确认的应付及处理位置', async () => {
  fixture.statements.mockResolvedValueOnce({ list: [
    { id: 63, statementNo: 'SP-63', status: 2, balance: 20, totalAmount: 20, partyName: RECEIPT_A.partyName, hasPendingPayableConfirmation: true },
  ] })
  const { host, root } = await mount(RECEIPT_A, 'statement')
  try {
    await vi.waitFor(() => expect(host.textContent).toContain('SP-63'))
    expect(host.textContent).toContain('含待确认应付')
    expect(host.textContent).toContain('月结供应商对账 → 全部账款')
  } finally {
    await act(async () => root.unmount())
  }
})

it('候选请求失败可重试，待确认的应付说明为尚无符合条件的现结应付', async () => {
  fixture.payments.mockRejectedValueOnce(new Error('候选读取中断')).mockResolvedValueOnce({ list: [{
    id: 8, orderNo: 'AP-待确认', partyName: RECEIPT_A.partyName, balance: 20,
    status: 1, confirmStatus: 0, dueDate: '2026-09-29',
  }] })
  const { host, root } = await mount(RECEIPT_A)
  try {
    await vi.waitFor(() => expect(host.textContent).toContain('待核销明细读取失败'))
    expect(host.textContent).not.toContain('当前没有符合条件')
    await act(async () => {
      button(host, '重试').click()
      // 与首次挂载一致，等待 React Query 发送异步更新，再读取实际 DOM。
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    await vi.waitFor(() => expect(host.textContent).toContain('待确认账款请先确认结算'))
    expect(host.textContent).not.toContain('AP-待确认')
  } finally {
    await act(async () => root.unmount())
  }
})

it('★ 查询在途期间又提交一次时，陈旧的 success 回执不得抹掉新一次的未确认、不得轮换它的键', async () => {
  // 已取证的原始行为：陈旧回执（settle.77 的 success）会把 B 那一次（settle.88）的「未确认」
  // 一并清掉并轮换键——B 若其实已在服务端成功，用户按提示重试就会带新键而重复核销。
  // 现按提交代次保护：查询发起后若又提交过，则该回执只作提示，不动当前的未确认与请求键。
  const { host, root, rerender } = await mount(RECEIPT_A)
  await allocateFull(host)
  fixture.failWith = Object.assign(new Error('Network Error'), { code: 'NETWORK_ERROR' })
  await act(async () => button(host, '确认核销').click())
  const keyA = fixture.settleCalls[0].requestKey

  fixture.deferStatus = true
  await act(async () => button(host, '查询上次结果').click())

  await rerender(RECEIPT_B)
  await allocateFull(host)
  await act(async () => button(host, '确认核销').click())
  expect(fixture.settleCalls).toHaveLength(2)
  const keyB = fixture.settleCalls[1].requestKey
  expect(keyB).toBe(keyA)                       // 未确认期间不换键
  expect(host.textContent).toContain('没有收到') // B 之后仍是未确认态

  // 让陈旧的 A 回执返回 success
  await act(async () => { fixture.statusResolver?.(); await Promise.resolve() })
  await act(async () => { await Promise.resolve() })

  // B 那一次的未确认必须还在，键必须没被轮换
  expect(host.textContent).toContain('没有收到')
  await allocateFull(host)
  await act(async () => button(host, '确认核销').click())
  expect(fixture.settleCalls.at(-1)!.requestKey).toBe(keyB)
  await act(async () => root.unmount())
})

it('★ 继续核销的「查询上次结果」必须带本张汇款单的 receiptId，不能用 base action', async () => {
  // 前端在继续核销时**已经知道 receipt.id**（弹窗标题就是这张单），但查询仍传 base action
  // `payment.receipt.settle`。服务端 getScopedOperationRequestStatus 对同键多条只认「恰好一条」：
  //   · 同键下有两条（例如先后核销过两张单）→ 返回 not_found，两笔其实都已成功却报「查不到」；
  //   · 同键下只有一条（切到另一张单但未提交）→ 直接返回**那一张**的回执，界面会把它当成
  //     「本次提交成功」，并关窗丢掉当前这张单的草稿。
  // 因为 action 里带了 receiptId，服务端本可精确定位（settle.77 → 恰好那条）。
  const { host, root } = await mount()
  expect(host.textContent).toContain('继续核销 — PY20260929077')

  await allocateFull(host)
  fixture.failWith = Object.assign(new Error('Network Error'), { code: 'NETWORK_ERROR' })
  await act(async () => button(host, '确认核销').click())
  expect(host.textContent).toContain('没有收到')
  expect(fixture.settleCalls).toHaveLength(1)
  expect(fixture.settleCalls[0].id).toBe(77)

  await act(async () => button(host, '查询上次结果').click())
  await act(async () => { await Promise.resolve() })

  expect(fixture.statusCalls).toHaveLength(1)
  // 查询键要与提交时一致（这条不变）
  expect(fixture.statusCalls[0].key).toBe(fixture.settleCalls[0].requestKey)
  // ← 本行是缺陷所在：查询必须能定位到本张单
  expect(fixture.statusCalls[0].action).toBe('payment.receipt.settle.77')
  await act(async () => root.unmount())
})

it('★ 切到另一张单并填了草稿后，查询上一张的成功不得关窗、不得丢当前草稿', async () => {
  // 查询是异步的，期间用户可能切到另一张汇款单并开始填。此时若凭「提交时的那一张」关窗，
  // 会把当前这张单上未提交的草稿一并丢掉。
  const { host, root, rerender } = await mount(RECEIPT_A)
  await allocateFull(host)
  fixture.failWith = Object.assign(new Error('Network Error'), { code: 'NETWORK_ERROR' })
  await act(async () => button(host, '确认核销').click())
  expect(host.textContent).toContain('没有收到')

  // 切到 B，并填一笔尚未提交的分配（草稿）
  await rerender(RECEIPT_B)
  await allocateFull(host)
  expect(host.textContent).toContain('继续核销 — PY20260929088')
  expect(Number(allocInput(host).value)).toBe(20)
  const before = closeCount

  await act(async () => button(host, '查询上次结果').click())
  await act(async () => { await Promise.resolve() })

  // 查的是上一张（A）——按 A 的 receiptId 定位
  expect(fixture.statusCalls.at(-1)!.action).toBe('payment.receipt.settle.77')
  // 当前目标是 B：不得关窗，B 的标题与**草稿值**都还在
  expect(closeCount).toBe(before)
  expect(host.textContent).toContain('继续核销 — PY20260929088')
  expect(Number(allocInput(host).value)).toBe(20)
  await act(async () => root.unmount())
})

it('★ 已有单丢响应后切到「新建」并填草稿，查询上一张成功不得关窗、不得清空新建草稿', async () => {
  // 反向的同目标误判：新建模式的 receipt 是 null，若把「提交目标为 null」直接当成同目标，
  // 就会关掉用户正在填的新建草稿。
  const { host, root, rerender } = await mount(RECEIPT_A)
  await allocateFull(host)
  fixture.failWith = Object.assign(new Error('Network Error'), { code: 'NETWORK_ERROR' })
  await act(async () => button(host, '确认核销').click())
  expect(host.textContent).toContain('没有收到')

  // 切到新建模式，填一份未提交的草稿
  await rerender(null)
  const draftName = '新建草稿供应商'
  await setField(field(host, '输入供应商名称'), draftName)
  expect(host.textContent).toContain('登记付款并核销')
  const before = closeCount

  await act(async () => button(host, '查询上次结果').click())
  await act(async () => { await Promise.resolve() })

  expect(fixture.statusCalls.at(-1)!.action).toBe('payment.receipt.settle.77')
  // 当前是新建模式：不得关窗，新建草稿的输入值不得被清掉
  expect(closeCount).toBe(before)
  expect(host.textContent).toContain('登记付款并核销')
  expect(field(host, '输入供应商名称').value).toBe(draftName)
  await act(async () => root.unmount())
})

it('★ 两次提交都丢响应后，查询按最后一次提交的 receiptId 定位，提示条带该张单号', async () => {
  const { host, root, rerender } = await mount(RECEIPT_A)
  fixture.failWith = Object.assign(new Error('Network Error'), { code: 'NETWORK_ERROR' })

  await allocateFull(host)
  await act(async () => button(host, '确认核销').click())
  await rerender(RECEIPT_B)
  await allocateFull(host)
  await act(async () => button(host, '确认核销').click())
  expect(fixture.settleCalls).toHaveLength(2)
  expect(fixture.settleCalls[1].id).toBe(88)
  // 提示条要说清在确认哪一张（同单位同金额的两张单只靠金额无法区分）
  expect(host.textContent).toContain('汇款单 PY20260929088')

  await act(async () => button(host, '查询上次结果').click())
  await act(async () => { await Promise.resolve() })

  // 定位到最后一次提交的那一张，而不是 base action（否则同键多条会 not_found）
  expect(fixture.statusCalls.at(-1)!.action).toBe('payment.receipt.settle.88')
  await act(async () => root.unmount())
})
