// @vitest-environment jsdom
import { stubFinanceStorage } from '@/test/financeStorage'
import { act } from 'react'
import { createHash, randomUUID } from 'node:crypto'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { CreateManualPayableDialog, type ManualPayableInitialValues } from './CreateManualPayableDialog'
import { useAuthStore } from '@/store/authStore'
import { useCompanyStore } from '@/store/companyStore'
import { ApiClientError, getApiClientBaseURL, setApiClientBaseURL } from '@/api/client'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const fixture = vi.hoisted(() => ({
  calls: [] as Array<{ payload: Record<string, unknown>; requestKey: string }>,
  /** 字符串＝普通业务错误；Error 实例可带 code（用于模拟超时/断网这类「结果未确认」） */
  failWith: null as string | Error | null,
  /** 回执查询的返回（status 由各用例设置） */
  receiptStatus: 'pending' as 'pending' | 'success' | 'failed' | 'not_found',
  checks: [] as Array<[string, string]>,
  writing: null as Promise<void> | null,
  checking: null as Promise<void> | null,
  checkError: null as Error | null,
  toasts: [] as string[],
}))

vi.mock('@/components/shared/AppDialog', () => ({
  AppDialog: ({ children, footer }: { children: React.ReactNode; footer?: React.ReactNode }) => <div>{children}{footer}</div>,
}))
vi.mock('@/components/shared/DatePicker', () => ({
  DatePicker: ({ value }: { value: string }) => <input data-testid="due-date" value={value} readOnly />,
}))
vi.mock('./usePaymentViewInvalidation', () => ({ usePaymentViewInvalidation: () => () => {} }))
vi.mock('@/lib/toast', () => ({
  toast: { success: (m: string) => fixture.toasts.push(m), error: vi.fn(), warning: vi.fn() },
}))
// Radix Select 在 jsdom 里要靠 pointer 事件开列表，这里降级成原生 select：
// SelectItem 仍以元素形式出现在 children 里，展平后变成 option，值由 Select 上的 value 承载。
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
// 不 mock react-query：用真实 QueryClient，只把网络层换掉，测试跑的就是真实的
// 缓存/失效/mutation 生命周期（mock 掉它就只能验参数拼装，验不了行为）
function newClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
}

vi.mock('@/api/payments', () => ({
  createPaymentApi: async (payload: Record<string, unknown>, requestKey: string) => {
    fixture.calls.push({ payload, requestKey })
    if (fixture.writing) await fixture.writing
    if (fixture.failWith) throw fixture.failWith instanceof Error ? fixture.failWith : new Error(fixture.failWith)
    return { id: 7, settlementType: payload.settlementType }
  },
}))
vi.mock('@/api/operation-requests', () => ({
  getOperationRequestStatusApi: async (key: string, action: string) => {
    fixture.checks.push([key, action])
    if (fixture.checking) await fixture.checking
    if (fixture.checkError) throw fixture.checkError
    return { status: fixture.receiptStatus, data: null, message: '来自回执查询' }
  },
}))

const hosts: HTMLDivElement[] = []
const roots = new Set<ReturnType<typeof createRoot>>()
const releases = new Set<() => void>()
let closeCount = 0
const qc = newClient()
const originalServer = getApiClientBaseURL()
function login(id = 31) {
  useAuthStore.getState().login('test', null, {
    id, username: 'fixture', realName: '合成员工', roleId: 5, roleName: '财务', permissions: ['payment.create'],
  })
}
beforeEach(() => {
  localStorage.clear()
  login()
  useCompanyStore.setState({ companyId: 1 })
  stubFinanceStorage()
  vi.stubGlobal('crypto', { randomUUID, subtle: {
    digest: async (_algorithm: string, input: Uint8Array) => Uint8Array.from(createHash('sha256').update(input).digest()).buffer,
  } })
})

async function mount(open = true, initial?: ManualPayableInitialValues) {
  const host = document.createElement('div'); document.body.append(host); hosts.push(host)
  const root = createRoot(host)
  roots.add(root)
  const draw = (visible: boolean, source = initial) => act(async () => root.render(
    <QueryClientProvider client={qc}>
      <CreateManualPayableDialog open={visible} initialValues={source} onClose={() => { closeCount++ }} />
    </QueryClientProvider>,
  ))
  await draw(open)
  // 待请求摘要的安全上下文就绪。
  await act(async () => { await Promise.resolve() })
  return { host, root, draw }
}

/** 原生 setter + change 事件：React 的受控 input/select 只认这种方式的事件 */
async function setField(el: HTMLInputElement | HTMLSelectElement, value: string) {
  await act(async () => {
    const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
  })
}
const button = (host: HTMLElement, text: string) =>
  Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes(text))!
const field = (host: HTMLElement, placeholder: string) =>
  host.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`)!
/** 第一个 select 是结算方式 */
const selects = (host: HTMLElement) => host.querySelectorAll<HTMLSelectElement>('select')

async function fillValid(host: HTMLElement) {
  await setField(field(host, '输入供应商名称'), 'Smoke供应商')
  await setField(field(host, '本次应付金额'), '120.5')
}

afterEach(async () => {
  await act(async () => {
    roots.forEach(root => root.unmount())
    releases.forEach(release => release())
    await qc.resumePausedMutations()
  })
  roots.clear(); releases.clear()
  useAuthStore.getState().logout()
  setApiClientBaseURL(originalServer)
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  hosts.splice(0).forEach(h => h.remove())
  qc.clear()
  fixture.calls.length = 0; fixture.failWith = null; fixture.toasts.length = 0; closeCount = 0
  fixture.receiptStatus = 'pending'
  fixture.checks.length = 0; fixture.checkError = null; fixture.writing = null; fixture.checking = null
})

it('撤销创建权限后已打开手工应付表单不能提交', async () => {
  const { host, root } = await mount()
  await fillValid(host)
  await act(async () => useAuthStore.setState({ user: { roleId: 5, permissions: ['payment.view'] } as never }))
  await act(async () => host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
  expect(fixture.calls).toHaveLength(0)
  expect(host.querySelector('button[type="submit"]')).toBeNull()
  await act(async () => root.unmount())
})

it('★ 回执查不到（not_found）视为仍未确认：不换请求键，也不算「确定失败」', async () => {
  // 幂等记录的 PENDING 行写在业务事务里，事务提交前另一个连接读不到（见
  // tests/operation-request-concurrency.smoke.test.js 的可见性回归）。所以 not_found
  // 既可能是「正在处理」也可能是「没送到」——换键重提就会把同一笔应付录两遍。
  const { host, root } = await mount()
  await fillValid(host)
  fixture.failWith = Object.assign(new Error('Network Error'), { code: 'NETWORK_ERROR' })
  await act(async () => button(host, '创建').click())
  expect(host.textContent).toContain('提交结果未确认')
  expect(button(host, '查询上次结果')).toBeTruthy()

  fixture.receiptStatus = 'not_found'
  await act(async () => button(host, '查询上次结果').click())
  await act(async () => { await Promise.resolve() })

  // 文案必须说清「仍未确认」，不能给「服务器没收到，可以放心重试」这种确定性结论
  expect(host.textContent).toContain('还查不到')
  expect(host.textContent).toContain('系统会识别为同一笔，不会重复入账')
  expect(host.textContent).not.toContain('可以放心重试')
  // 「查询上次结果」仍在：未确认状态没被清掉，用户可继续查
  expect(button(host, '查询上次结果')).toBeTruthy()

  // 原样重提走的是同一个请求键（服务端据此认作同一笔，不会重复入账）
  fixture.failWith = null
  await act(async () => button(host, '创建').click())
  expect(fixture.calls).toHaveLength(2)
  expect(fixture.calls[1].requestKey).toBe(fixture.calls[0].requestKey)
  await act(async () => root.unmount())
})

it('★ 回执明确 failed 才算确定失败：换新请求键再重试', async () => {
  const { host, root } = await mount()
  await fillValid(host)
  fixture.failWith = Object.assign(new Error('Network Error'), { code: 'NETWORK_ERROR' })
  await act(async () => button(host, '创建').click())
  const firstKey = fixture.calls[0].requestKey

  fixture.receiptStatus = 'failed'
  await act(async () => button(host, '查询上次结果').click())
  await act(async () => { await Promise.resolve() })
  expect(host.textContent).toContain('可以放心重试')

  fixture.failWith = null
  await act(async () => button(host, '创建').click())
  expect(fixture.calls.at(-1)!.requestKey).not.toBe(firstKey)
  await act(async () => root.unmount())
})

it('★ 回执确认成功只报服务端事实：不得回显「当前表单」里已被改动的单号', async () => {
  // 结果未确认期间表单仍可编辑。用户在等结果时改了单号，再点「查询上次结果」——
  // 查到的回执对应的是**上一次实际提交**那一笔（单号取的是当时的载荷），
  // 不是现在屏幕上这个。把当前 state 的单号写进「已创建成功」提示，
  // 等于告诉用户「这个单号已经建好了」，而那个单号从未提交过。
  const { host, root } = await mount()
  await fillValid(host)
  fixture.failWith = Object.assign(new Error('Network Error'), { code: 'NETWORK_ERROR' })
  await act(async () => button(host, '创建').click())
  expect(host.textContent).toContain('提交结果未确认')

  // 用户改单号：这是「当前表单」，与上一次实际提交的内容不同
  await setField(field(host, '如 AP-20260926-0001'), 'AP-CHANGED-9999')

  fixture.receiptStatus = 'success'
  await act(async () => button(host, '查询上次结果').click())
  await act(async () => { await Promise.resolve() })

  const done = fixture.toasts.find(t => t.includes('已创建成功'))
  expect(done).toBeTruthy()
  // 不得把当前表单的（从未提交过的）单号说成已创建，也不得露出取不到值的占位
  expect(done).not.toContain('AP-CHANGED-9999')
  expect(done).not.toContain('undefined')
  await act(async () => root.unmount())
})

it('金额为空/为零时拦住提交', async () => {
  const { host, root } = await mount()
  await fillValid(host)
  await setField(field(host, '本次应付金额'), '')
  await act(async () => button(host, '创建').click())
  expect(fixture.calls).toHaveLength(0)
  expect(host.textContent).toContain('金额必须大于 0')
  await act(async () => root.unmount())
})

it('合法录入带上结算方式与供应商信息', async () => {
  const { host, root } = await mount()
  await fillValid(host)
  await act(async () => button(host, '创建').click())
  const call = fixture.calls.at(-1)!
  expect(call.payload).toMatchObject({
    type: 1, partyName: 'Smoke供应商', totalAmount: 120.5,
    settlementType: 1,
  })
  expect(fixture.toasts.at(-1)).toContain('已创建')
  expect(closeCount).toBe(1)
  await act(async () => root.unmount())
})

it('★ 请求键在重试时保持不变、重新打开才换新（连点/断网重试不落两条账款）', async () => {
  const { host, root } = await mount()
  await fillValid(host)
  // 第一次失败（如科目刚被停用）：键必须留下，重试要能被识别为同一笔
  fixture.failWith = '借方科目「销售费用」已停用，不能用于新应付'
  await act(async () => button(host, '创建').click())
  expect(host.textContent).toContain('已停用')            // 校验错误留在弹窗里，不是一闪而过的 toast
  expect(closeCount).toBe(0)                              // 失败不关窗，否则财务看不到原因
  fixture.failWith = null
  await act(async () => button(host, '创建').click())
  expect(fixture.calls).toHaveLength(2)
  expect(fixture.calls[1].requestKey).toBe(fixture.calls[0].requestKey)

  // 成功后重新打开是另一笔：必须换新键，否则会被后端当成上一笔的重放、直接返回旧结果
  const firstKey = fixture.calls[0].requestKey
  await act(async () => root.render(
    <QueryClientProvider client={qc}><CreateManualPayableDialog open={false} onClose={() => {}} /></QueryClientProvider>,
  ))
  await act(async () => root.render(
    <QueryClientProvider client={qc}><CreateManualPayableDialog open onClose={() => { closeCount++ }} /></QueryClientProvider>,
  ))
  await act(async () => { await Promise.resolve() })
  await fillValid(host)
  await act(async () => button(host, '创建').click())
  expect(fixture.calls.at(-1)!.requestKey).not.toBe(firstKey)
  await act(async () => root.unmount())
})

it('切换结算方式时到期日跟着走，改成月结即 30 天后（手工改过则不再覆盖）', async () => {
  const { host, root } = await mount()
  const due = () => host.querySelector<HTMLInputElement>('[data-testid="due-date"]')!.value
  const cashDue = due()
  await setField(selects(host)[0], '2')
  const monthlyDue = due()
  expect(monthlyDue).not.toBe(cashDue)
  // 只比两个 YYYY-MM-DD 的 UTC 日差，不碰宿主时区（组件内部走的是北京原语）
  expect((Date.parse(monthlyDue) - Date.parse(cashDue)) / 86400000).toBe(30)
  await setField(selects(host)[0], '1')
  expect(due()).toBe(cashDue)
  await act(async () => root.unmount())
})

it('应付总额按分提交，允许四位输入的末尾补零，不舍入非分金额', async () => {
  const { host, root } = await mount()
  const amountInput = field(host, '本次应付金额')
  expect(amountInput.getAttribute('step')).toBe('0.01')
  expect(amountInput.getAttribute('min')).toBe('0.01')
  await fillValid(host)
  await setField(amountInput, '8.3333')
  await act(async () => button(host, '创建').click())
  expect(fixture.calls).toHaveLength(0)
  expect(amountInput.value).toBe('8.3333')
  await setField(amountInput, '12.3400')
  await act(async () => button(host, '创建').click())
  expect(fixture.calls).toHaveLength(1)
  expect(fixture.calls[0].payload.totalAmount).toBe(12.34)
  await act(async () => root.unmount())
})

const lost = () => new ApiClientError({ message: '合成超时', code: 'REQUEST_TIMEOUT' })
const freight = (id: number): ManualPayableInitialValues => ({
  orderNo: 'FRT-SYN-' + id, partyName: '合成运费供应商' + id, totalAmount: String(1200.5 + id), remark: '合成运费说明' + id,
})
const submit = async (host: HTMLElement) => {
  await act(async () => {
    host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  })
}
const check = async (host: HTMLElement) => { await act(async () => button(host, '查询上次结果').click()) }
it.each(['8.3333', '1.005', '1.010000000000000001'])('绕过原生校验提交 %s 也不会丢失精度或发送请求', async value => {
  const { host, root } = await mount()
  await fillValid(host)
  await setField(field(host, '本次应付金额'), value)
  await submit(host)
  expect(fixture.calls).toHaveLength(0)
  expect(host.textContent).toContain('精确到分')
  expect(button(host, '查询上次结果')).toBeUndefined()
  await act(async () => root.unmount())
})

function waitForRelease() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  releases.add(release)
  return { promise, release }
}

it.each([400, 403, 409, 502])('手工应付 失联后重试 %i，关窗再开仍只认原稿与原键', async status => {
  const { host, draw, root } = await mount()
  await fillValid(host)
  fixture.failWith = lost()
  await submit(host)
  fixture.failWith = new ApiClientError({ message: '合成拒绝', status, code: 'VALIDATION_ERROR' })
  await submit(host)
  expect(fixture.calls[1]).toEqual(fixture.calls[0])
  expect(button(host, '查询上次结果')).toBeTruthy()
  await draw(false); await draw(true)
  expect(field(host, '输入供应商名称').value).toBe('Smoke供应商')
  fixture.failWith = null
  await submit(host)
  expect(fixture.calls[2]).toEqual(fixture.calls[0])
  await act(async () => root.unmount())
})

it('手工应付 失联后原键不能承载修改的金额、备注、单位或结算方式', async () => {
  const { host, root } = await mount()
  await fillValid(host)
  fixture.failWith = lost()
  await submit(host)
  await setField(field(host, '输入供应商名称'), '另一家')
  await setField(field(host, '本次应付金额'), '500')
  await setField(host.querySelector<HTMLInputElement>('[id$="-remark"]')!, '新备注')
  await setField(selects(host)[0], '2')
  await submit(host)
  expect(fixture.calls.every(call => JSON.stringify(call) === JSON.stringify(fixture.calls[0]))).toBe(true)
  expect(button(host, '查询上次结果')).toBeTruthy()
  await act(async () => root.unmount())
})

it('手工应付 收货页卸载后按原运费来源恢复，各来源独立，不明文保存原单与金额', async () => {
  fixture.failWith = lost()
  const first = await mount(true, freight(1))
  await submit(first.host)
  await act(async () => first.root.unmount())
  const saved = JSON.stringify(Object.entries(localStorage).filter(([k]) => k.includes('manual-payable')))
  expect(saved).toContain(fixture.calls[0].requestKey)
  for (const value of Object.values(freight(1))) expect(saved).not.toContain(value)
  const second = await mount(true, freight(2))
  expect(button(second.host, '查询上次结果')).toBeUndefined()
  await submit(second.host)
  expect(fixture.calls[1].payload.orderNo).toBe('FRT-SYN-2')
  expect(fixture.calls[1].requestKey).not.toBe(fixture.calls[0].requestKey)
  await second.draw(true, freight(1))
  expect(button(second.host, '查询上次结果')).toBeTruthy()
  fixture.failWith = null
  await submit(second.host)
  expect(fixture.calls[2]).toEqual(fixture.calls[0])
  await second.draw(true, freight(2))
  await submit(second.host)
  expect(fixture.calls[3]).toEqual(fixture.calls[1])
  await act(async () => second.root.unmount())
})

it('手工应付 首次明确校验被拒可以纠正；成功后新单不复用上次请求', async () => {
  const { host, draw, root } = await mount(true, freight(1))
  fixture.failWith = new ApiClientError({ message: '金额无效', status: 400, code: 'VALIDATION_ERROR' })
  await submit(host)
  expect(host.textContent).toContain('金额无效')
  expect(button(host, '查询上次结果')).toBeUndefined()
  await setField(field(host, '本次应付金额'), '12.34')
  fixture.failWith = null
  await submit(host)
  expect(fixture.calls[1].payload.totalAmount).toBe(12.34)
  await draw(false); await draw(true)
  await submit(host)
  expect(fixture.calls[2].requestKey).not.toBe(fixture.calls[1].requestKey)
  await act(async () => root.unmount())
})

it('手工应付 创建在途不接受双提交，旧来源迟到成功不得关掉新窗或丢失原核对', async () => {
  const paused = waitForRelease()
  fixture.writing = paused.promise
  const { host, draw, root } = await mount(true, freight(1))
  await submit(host)
  await submit(host)
  expect(fixture.calls).toHaveLength(1)
  await draw(true, freight(2))
  await act(async () => paused.release())
  expect(closeCount).toBe(0)
  expect(fixture.toasts).toEqual([])
  expect(field(host, '输入供应商名称').value).toBe(freight(2).partyName)
  await draw(true, freight(1))
  fixture.receiptStatus = 'success'
  await check(host)
  expect(fixture.checks).toEqual([[fixture.calls[0].requestKey, 'payment.record.create']])
  expect(closeCount).toBe(1)
  await act(async () => root.unmount())
})

it('手工应付 同一来源核对中禁止重试，pending 后仍保护原键和表单', async () => {
  const paused = waitForRelease()
  fixture.failWith = lost()
  const { host, root } = await mount(true, freight(1))
  await submit(host)
  fixture.checking = paused.promise
  await check(host)
  await submit(host)
  expect(fixture.calls).toHaveLength(1)
  await act(async () => paused.release())
  expect(host.textContent).toContain('仍在服务器处理中')
  await submit(host)
  expect(fixture.calls[1]).toEqual(fixture.calls[0])
  await act(async () => root.unmount())
})

it.each(['撤权', '切换服务', '切账套', '换人', '同人重新登录'])('手工应付 %s后旧结果不关新窗，不泄露原手填内容', async mode => {
  const { host, root } = await mount()
  await fillValid(host)
  fixture.failWith = lost()
  await submit(host)
  const paused = waitForRelease()
  fixture.checking = paused.promise
  fixture.receiptStatus = 'success'
  await check(host)
  await act(async () => {
    if (mode === '切账套') useCompanyStore.setState({ companyId: 2 })
    else if (mode === '切换服务') setApiClientBaseURL('http://second-fixture.test/api')
    else if (mode === '换人') login(42)
    else if (mode === '同人重新登录') login()
    else useAuthStore.getState().updateUser({ permissions: [] })
  })
  await act(async () => paused.release())
  expect(closeCount).toBe(0)
  expect(fixture.toasts).toEqual([])
  expect(field(host, '输入供应商名称')?.value).not.toBe('Smoke供应商')
  if (mode === '同人重新登录' || mode === '切账套') {
    expect(button(host, '查询上次结果')).toBeTruthy()
    await check(host)
    expect(closeCount).toBe(1)
  } else {
    expect(button(host, '查询上次结果')).toBeUndefined()
  }
  await act(async () => root.unmount())
})

it.each(['切账套', '撤权', '只读'])('手工应付 %s后关闭旧输入，恢复原范围时可在 not_found 后按原稿重试', async mode => {
  const { host, root } = await mount()
  await fillValid(host)
  fixture.failWith = lost()
  await submit(host)
  await act(async () => {
    if (mode === '切账套') useCompanyStore.setState({ companyId: 2 })
    else useAuthStore.getState().updateUser({ permissions: mode === '只读' ? ['payment.view'] : [] })
  })
  expect(field(host, '输入供应商名称')?.value).not.toBe('Smoke供应商')
  if (mode === '只读') {
    expect(host.querySelector('button[type=submit]')).toBeNull()
    fixture.receiptStatus = 'not_found'
    await check(host)
    expect(host.textContent).not.toContain('再次点击「创建」')
    expect(fixture.checks[0]).toEqual([fixture.calls[0].requestKey, 'payment.record.create'])
  }
  await submit(host)
  expect(fixture.calls).toHaveLength(1)
  await act(async () => {
    if (mode === '切账套') useCompanyStore.setState({ companyId: 1 })
    else useAuthStore.getState().updateUser({ permissions: ['payment.create'] })
  })
  expect(field(host, '输入供应商名称').value).toBe('Smoke供应商')
  fixture.receiptStatus = 'not_found'
  await check(host)
  fixture.failWith = null
  await submit(host)
  expect(fixture.calls[1]).toEqual(fixture.calls[0])
  expect(closeCount).toBe(1)
  await act(async () => root.unmount())
})

it('手工应付 同人新会话不回填原文，改一字拒绝发送，恢复原文后原键可重试', async () => {
  const { host, root } = await mount()
  await fillValid(host)
  fixture.failWith = lost()
  await submit(host)
  await act(async () => login())
  expect(field(host, '输入供应商名称').value).toBe('')
  await fillValid(host)
  await setField(host.querySelector<HTMLInputElement>('[id$="-order-no"]')!, String(fixture.calls[0].payload.orderNo))
  const remark = host.querySelector<HTMLInputElement>('[id$="-remark"]')!
  await setField(remark, '变')
  fixture.failWith = null
  await submit(host)
  expect(host.textContent).toContain('不一致')
  expect(fixture.calls).toHaveLength(1)
  await setField(remark, '')
  await submit(host)
  expect(fixture.calls[1]).toEqual(fixture.calls[0])
  await act(async () => root.unmount())
})

it('手工应付 离线时当次调用直接返回，换单联网不排队补发', async () => {
  const { host, draw, root } = await mount(true, freight(1))
  const online = onlineManager.isOnline()
  try {
    onlineManager.setOnline(false)
    fixture.failWith = lost()
    await submit(host)
    const sentWhileOffline = fixture.calls.length
    const notice = button(host, '查询上次结果')
    fixture.failWith = null
    await draw(true, freight(2))
    await act(async () => {
      onlineManager.setOnline(true)
      await qc.resumePausedMutations()
    })
    expect({ sentWhileOffline, sentAfterReconnect: fixture.calls.length }).toEqual({ sentWhileOffline: 1, sentAfterReconnect: 1 })
    expect(notice).toBeTruthy()
    expect(closeCount).toBe(0)
    expect(fixture.toasts).toEqual([])
    await draw(true, freight(1))
    await submit(host)
    expect(fixture.calls[1]).toEqual(fixture.calls[0])
  } finally {
    await act(async () => root.unmount())
    onlineManager.setOnline(online)
  }
})

it.each([-60_000, 7 * 86400000 - 120000])('手工应付 本地时差 %i ms 达不安全范围，允许查询但不补发', async age => {
  const { host, root } = await mount(true, freight(1))
  const start = Date.now()
  vi.spyOn(Date, 'now').mockReturnValue(start)
  fixture.failWith = lost()
  await submit(host)
  vi.mocked(Date.now).mockReturnValue(start + age)
  fixture.failWith = null
  await submit(host)
  expect(host.textContent).toContain('安全重试期限')
  expect(fixture.calls).toHaveLength(1)
  fixture.receiptStatus = 'not_found'
  await check(host)
  expect(host.textContent).toContain('安全重试期限')
  expect(host.textContent).not.toContain('再次点击「创建」')
  expect(host.querySelector<HTMLButtonElement>('button[type=submit]')!.disabled).toBe(true)
  fixture.receiptStatus = 'success'
  await check(host)
  expect(closeCount).toBe(1)
  await act(async () => root.unmount())
})

it('手工应付 存储写入失败时不发请求，可恢复后再试', async () => {
  const { host, root } = await mount(true, freight(1))
  vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new DOMException('synthetic quota') })
  await submit(host)
  expect(fixture.calls).toHaveLength(0)
  expect(host.textContent).toContain('记录不可用')
  await submit(host)
  expect(fixture.calls).toHaveLength(1)
  expect(closeCount).toBe(1)
  await act(async () => root.unmount())
})

it('手工应付 两个已打开的同来源窗口仅首次发送，迟到核对不应破坏同项保护', async () => {
  const first = await mount(true, freight(1))
  const other = await mount(true, freight(1))
  const paused = waitForRelease()
  fixture.writing = paused.promise
  fixture.failWith = lost()
  await submit(first.host)
  await submit(other.host)
  expect(fixture.calls).toHaveLength(1)
  await act(async () => paused.release())
  expect(button(other.host, '查询上次结果')).toBeTruthy()
  fixture.receiptStatus = 'success'
  await check(other.host)
  expect(fixture.checks).toEqual([[fixture.calls[0].requestKey, 'payment.record.create']])
  expect(button(first.host, '查询上次结果')).toBeUndefined()
  expect(closeCount).toBe(1)
  await submit(first.host)
  expect(fixture.calls).toHaveLength(1)
  expect(button(first.host, '创建').disabled).toBe(true)
  expect(first.host.textContent).toContain('核对原单')
  await act(async () => { first.root.unmount(); other.root.unmount() })
})

it('另一标签已处理同一来源，旧窗不能再用新键提交，其他来源不受影响', async () => {
  const left = await mount(true, freight(1))
  const right = await mount(true, freight(2))
  fixture.failWith = lost()
  await submit(left.host)
  const [key, oldValue] = Object.entries(localStorage).find(([k]) => k.includes('manual-payable'))!
  await act(async () => {
    localStorage.removeItem(key)
    window.dispatchEvent(new StorageEvent('storage', { key, oldValue, newValue: null, storageArea: localStorage }))
  })
  fixture.failWith = null
  await submit(left.host)
  expect(fixture.calls).toHaveLength(1)
  expect(button(left.host, '创建').disabled).toBe(true)
  expect(left.host.textContent).toContain('核对原单')
  await submit(right.host)
  expect(fixture.calls).toHaveLength(2)
  expect(fixture.calls[1].payload.orderNo).toBe(freight(2).orderNo)
  expect(closeCount).toBe(1)
  await act(async () => { left.root.unmount(); right.root.unmount() })
})

it('手工应付 旧窗口沿用的运费预填信息不传给另一名有创建权的员工', async () => {
  const { host, root } = await mount(true, freight(1))
  expect(field(host, '输入供应商名称').value).toBe(freight(1).partyName)
  await act(async () => login(42))
  expect(field(host, '输入供应商名称')?.value).not.toBe(freight(1).partyName)
  await submit(host)
  expect(fixture.calls).toHaveLength(0)
  await act(async () => root.unmount())
})

it.each([403, 503])('手工应付 回查 %i 不丢正文，继续查成功后只提示一次', async status => {
  const { host, root } = await mount(true, freight(1))
  fixture.failWith = lost()
  await submit(host)
  fixture.checkError = new ApiClientError({ message: '合成查询错误', status })
  await check(host)
  expect(host.textContent).toContain('查询上次结果失败')
  expect(field(host, '输入供应商名称').disabled).toBe(true)
  fixture.checkError = null
  fixture.receiptStatus = 'success'
  await check(host)
  expect(fixture.checks).toHaveLength(2)
  expect(fixture.checks[1]).toEqual(fixture.checks[0])
  expect(closeCount).toBe(1)
  expect(fixture.toasts).toHaveLength(1)
  await submit(host)
  expect(fixture.calls).toHaveLength(1)
  await act(async () => root.unmount())
})

it('手工应付 首次权限校验有明确业务拒绝才释放，未知结果即使 400 也保留', async () => {
  const { host, root } = await mount(true, freight(1))
  fixture.failWith = new ApiClientError({
    message: '无操作权限', status: 403, code: 'PERMISSION_DENIED', data: { permission: 'payment.create' },
  })
  await submit(host)
  expect(button(host, '查询上次结果')).toBeUndefined()
  expect(host.textContent).toContain('无操作权限')
  expect(field(host, '输入供应商名称').disabled).toBe(false)
  fixture.failWith = new ApiClientError({
    message: '结果待确认', status: 400, code: 'VALIDATION_ERROR', data: { uncertain: true },
  })
  await submit(host)
  expect(button(host, '查询上次结果')).toBeTruthy()
  expect(field(host, '输入供应商名称').disabled).toBe(true)
  await act(async () => root.unmount())
})

it.each(['损坏', '误放别单'])('手工应付 已有摘要%s时不能以他单回执确认、也不能新键覆盖', async mode => {
  const { host, draw, root } = await mount(true, freight(1))
  fixture.failWith = lost()
  await submit(host)
  await draw(true, freight(2))
  await submit(host)
  await draw(false)
  const items = Object.entries(localStorage).filter(([k]) => k.includes('manual-payable'))
  expect(items).toHaveLength(2)
  const second = items.find(([,v]) => v.includes(fixture.calls[1].requestKey))!
  const bad = mode === '损坏' ? '{' : items.find(([k]) => k !== second[0])![1]
  localStorage.setItem(second[0], bad)
  await draw(true, freight(2))
  expect(button(host, '查询上次结果')).toBeUndefined()
  expect(host.textContent).toContain('记录不可用')
  await submit(host)
  expect(fixture.calls).toHaveLength(2)
  expect(localStorage.getItem(second[0])).toBe(bad)
  await act(async () => root.unmount())
})
