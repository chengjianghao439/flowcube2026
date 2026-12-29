// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useAuthStore } from '@/store/authStore'
import { PERMISSIONS } from '@/lib/permission-codes'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ApiClientError } from '@/api/client'
import RefundDetailDialog from './RefundDetailDialog'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const fixture = vi.hoisted(() => ({
  statusCalls: [] as Array<{ key: string; action: string }>,
  version: 'a'.repeat(64),
  execCalls: [] as Array<{ id: number; requestKey: string; version?: string }>,
  receiptStatus: 'success' as 'pending' | 'success' | 'failed' | 'not_found',
  receiptVersion: undefined as number | undefined,
  receiptId: null as number | null,
  delay: null as Promise<void> | null,
  failWith: null as unknown,
  toasts: [] as string[],
}))

vi.mock('@/components/shared/OrderDetailSections', () => ({ OrderDetailSections: ({ children }: { children?: React.ReactNode }) => <div>{children}</div> }))
vi.mock('@/components/shared/StatusBadge', () => ({ SoftStatusLabel: ({ label }: { label: string }) => <span>{label}</span> }))
vi.mock('@/components/shared/payments/BackfillRequestDialog', () => ({ BackfillRequestDialog: () => null }))
vi.mock('@/lib/toast', () => ({ toast: { success: (m: string) => fixture.toasts.push(m), error: vi.fn(), warning: vi.fn() } }))
vi.mock('@/api/refund', () => ({
  getRefundListApi: async () => ({ list: [] }),
  getRefundDetailApi: async (id: number) => ({
    id, refundNo: `RF-${id}`, saleOrderNo: 'SL-1', customerName: '验收客户',
    amount: 1, status: 2, statusName: '已确认', refundDate: '2026-09-29',
    saleOrderId: 71, paymentRecordId: 91, accountId: 5, accountName: '合成结算账户',
    trace: { confirmationVersion: fixture.version, fundState: 'ready', effectiveDate: '2026-09-29', fundConflict: false, outgoing: [], fundTransactions: [] },
  }),
  createRefundApi: async () => ({}), submitRefundApi: async () => ({}),
  cancelRefundApi: async () => ({}),
  executeRefundApi: async (id: number, requestKey: string, _config: unknown, version?: string) => {
    fixture.execCalls.push({ id, requestKey, version })
    if (fixture.failWith) throw fixture.failWith
    return { id, refundNo: `RF-${id}`, amount: 1 }
  },
}))
vi.mock('@/api/operation-requests', () => ({
  getOperationRequestStatusApi: async (key: string, action: string) => {
    fixture.statusCalls.push({ key, action })
    if (fixture.delay) await fixture.delay
    const id = fixture.receiptId ?? Number(action.split('.').at(-1))
    return { status: fixture.receiptStatus, data: { id, refundNo: `RF-${id}`, amount: 1 }, resourceType: 'refund_order', resourceId: id,
      refundRequestVersion: fixture.receiptVersion, message: '' }
  },
}))

const hosts: HTMLDivElement[] = []
const roots: Array<ReturnType<typeof createRoot>> = []
const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
let closeCount = 0

async function renderInto(root: ReturnType<typeof createRoot>, id: number) {
  await act(async () => root.render(
    <QueryClientProvider client={qc}>
      <RefundDetailDialog open onClose={() => { closeCount++ }} id={id} />
    </QueryClientProvider>,
  ))
  await act(async () => { await Promise.resolve() })
  await act(async () => { await new Promise(r => setTimeout(r, 0)) })
}

async function mount(id: number) {
  const host = document.createElement('div'); document.body.append(host); hosts.push(host)
  const root = createRoot(host); roots.push(root)
  await renderInto(root, id)
  return { host, root, rerender: (n: number) => renderInto(root, n) }
}

// Radix Dialog 渲染在 Portal（body）里，查询要用 document 而不是渲染容器
const button = (text: string) =>
  Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes(text))!

const permissions = [PERMISSIONS.REFUND_ORDER_VIEW, PERMISSIONS.REFUND_ORDER_CREATE, PERMISSIONS.REFUND_ORDER_EXECUTE]
beforeEach(() => {
  // 切换退款单时只等待本单回执。模拟原生锁即时授予，备用锁时序由窗口锁测试覆盖。
  const request = async (_slot: string, _opts: object, work: (lock: object) => unknown) => work({})
  vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { locks: { request } }))
  useAuthStore.getState().login('test', null, { id: 54, username: 'fixture', realName: '合成', roleId: 5, roleName: '财务', permissions })
})

afterEach(() => {
  // Radix Portal 会往 body 追加节点；失败时也要卸载，避免污染下一例
  act(() => { roots.splice(0).forEach(r => r.unmount()) })
  vi.unstubAllGlobals()
  hosts.splice(0).forEach(h => h.remove())
  qc.clear()
  useAuthStore.getState().logout()
  localStorage.clear()
  fixture.version = 'a'.repeat(64)
  fixture.statusCalls.length = 0; fixture.execCalls.length = 0; fixture.toasts.length = 0
  fixture.receiptStatus = 'success'; fixture.failWith = null; closeCount = 0
  fixture.receiptVersion = undefined; fixture.receiptId = null; fixture.delay = null
})

it('★ 退款「查询上次结果」要按本次退款单 ID 定位；切到另一张后查询上一张成功不得关掉当前详情', async () => {
  // 前端在详情里**已知 refund.id**，查询若仍传 base action，服务端前缀解析在同键多条时不唯一
  // ⇒ 返回 not_found（两笔其实都已成功）；同键只有一条时又把**上一张**的回执当成「本次成功」并关窗。
  const { root, rerender } = await mount(7)
  fixture.failWith = Object.assign(new Error('Network Error'), { code: 'NETWORK_ERROR' })
  await act(async () => button('执行退款').click())
  await act(async () => button('确认执行退款').click())
  expect(document.body.textContent).toContain('没有收到')
  expect(fixture.execCalls).toHaveLength(1)

  await rerender(8)                                  // 切到另一张（未提交）
  const before = closeCount
  await act(async () => button('查询上次结果').click())
  await act(async () => { await Promise.resolve() })

  // 查询必须带本次单 ID（否则同键多条查不到）
  expect(fixture.statusCalls.at(-1)!.action).toBe('refund.execute.7')
  // 当前看的是 8：不得关详情
  expect(closeCount).toBe(before)
  expect(document.body.textContent).toContain('RF-8')
  // 成功提示必须点出被确认的是哪一张（原 A = 7），否则在 8 的界面上只报「已成功」会被误读
  expect(fixture.toasts.some(t => t.includes('RF-7'))).toBe(true)
  await act(async () => root.unmount())
})

it('★ 同键先 A 后 B 都未确认，再查最后一张 B：action/label/toast 必须定位 B，且 B 正常收尾', async () => {
  const { root, rerender } = await mount(7)
  fixture.failWith = Object.assign(new Error('Network Error'), { code: 'NETWORK_ERROR' })
  await act(async () => button('执行退款').click())
  await act(async () => button('确认执行退款').click())
  expect(fixture.execCalls).toHaveLength(1)

  await rerender(8)                                  // 未确认期间切到 B 并提交（同键，不换键）
  await act(async () => button('执行退款').click())
  await act(async () => button('确认执行退款').click())
  expect(fixture.execCalls).toHaveLength(2)
  expect(fixture.execCalls[1].requestKey).toBe(fixture.execCalls[0].requestKey)

  await act(async () => button('查询上次结果').click())
  await act(async () => { await Promise.resolve() })

  // 最后一次提交是 B(8)：查询按 8 定位，提示点名 B，且当前就是 B ⇒ 正常关详情
  expect(fixture.statusCalls.at(-1)!.action).toBe('refund.execute.8')
  expect(fixture.toasts.some(t => t.includes('RF-8'))).toBe(true)
  expect(closeCount).toBe(1)
  await rerender(7)
  expect(document.body.textContent).toContain('查询上次结果')
  await act(async () => button('查询上次结果').click())
  expect(fixture.statusCalls.at(-1)).toEqual({ action: 'refund.execute.7', key: fixture.execCalls[0].requestKey })
  expect(closeCount).toBe(2)
  await act(async () => root.unmount())
})

it.each([false, true])('撤回执行权限后旧确认失效，立即恢复权限 %s 也必须重新确认', async restored => {
  const { root } = await mount(7)
  await act(async () => button('执行退款').click())
  const old = button('确认执行退款')
  expect(old).toBeTruthy()
  await act(async () => {
    useAuthStore.getState().updateUser({ permissions: [PERMISSIONS.REFUND_ORDER_VIEW] })
    if (restored) useAuthStore.getState().updateUser({ permissions })
  })
  expect(button('确认执行退款')).toBeUndefined()
  await act(async () => old.click())
  expect(fixture.execCalls).toHaveLength(0)
  await act(async () => root.unmount())
})

it('执行断线后关闭并重开，旧服务查无记录也不能换键或直接重提', async () => {
  fixture.failWith = Object.assign(new Error('合成断线'), { code: 'NETWORK_ERROR' })
  const first = await mount(7)
  await act(async () => button('执行退款').click())
  await act(async () => button('确认执行退款').click())
  await act(async () => first.root.unmount())
  const recovered = await mount(7)
  expect(button('查询上次结果')).toBeTruthy()
  fixture.receiptStatus = 'not_found'
  await act(async () => button('查询上次结果').click())
  expect(fixture.statusCalls.at(-1)).toEqual({ action: 'refund.execute.7', key: fixture.execCalls[0].requestKey })
  expect(button('查询上次结果')).toBeTruthy()
  expect(button('执行退款')?.disabled ?? true).toBe(true)
  expect(fixture.execCalls).toHaveLength(1)
  await act(async () => recovered.root.unmount())
})

it.each(['原单', '切单', '切换后返回', '撤权后重授'])('原键执行重试中等待回执时，%s 仅允许仍在原确认上下文的请求出账', async mode => {
  const { root, rerender } = await mount(7)
  fixture.failWith = Object.assign(new Error('合成断线'), { code: 'NETWORK_ERROR' })
  await act(async () => button('执行退款').click())
  await act(async () => button('确认执行退款').click())
  fixture.receiptVersion = 1
  fixture.receiptStatus = 'not_found'
  await act(async () => button('查询上次结果').click())
  await vi.waitFor(async () => {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)) })
    expect(button('按原请求重试')?.disabled).toBe(false)
  })
  await act(async () => button('按原请求重试').click())
  let finish!: () => void
  fixture.delay = new Promise(resolve => { finish = resolve })
  fixture.failWith = null
  await act(async () => button('确认执行退款').click())
  expect(fixture.statusCalls).toHaveLength(2)
  if (mode.startsWith('切')) {
    await rerender(8)
    if (mode === '切换后返回') await rerender(7)
  }
  if (mode === '撤权后重授') await act(async () => {
    useAuthStore.getState().updateUser({ permissions: [PERMISSIONS.REFUND_ORDER_VIEW] })
    useAuthStore.getState().updateUser({ permissions })
  })
  await act(async () => finish())
  if (mode === '原单') {
    expect(fixture.execCalls).toEqual([fixture.execCalls[0], fixture.execCalls[0]])
    expect(closeCount).toBe(1)
  } else {
    expect(fixture.execCalls).toHaveLength(1)
    expect(closeCount).toBe(0)
    await rerender(7)
    expect(button('查询上次结果')).toBeTruthy()
  }
  await act(async () => root.unmount())
})

it('回执指向另一张退款单时不报告当前单成功，也不丢核对入口', async () => {
  const { root } = await mount(7)
  fixture.failWith = Object.assign(new Error('合成断线'), { code: 'NETWORK_ERROR' })
  await act(async () => button('执行退款').click())
  await act(async () => button('确认执行退款').click())
  fixture.receiptId = 8
  fixture.receiptVersion = 1
  await act(async () => button('查询上次结果').click())
  expect(closeCount).toBe(0)
  expect(button('查询上次结果')).toBeTruthy()
  expect(fixture.toasts).toHaveLength(0)
  await act(async () => root.unmount())
})

it('首次收到明确的确认版本冲突，保留详情并要求重新核对后才能再次发起', async () => {
  const { root } = await mount(7)
  fixture.failWith = new ApiClientError({ message: '退款内容已变化', status: 409, code: 'REFUND_CONFIRMATION_CHANGED' })
  await act(async () => button('执行退款').click())
  await act(async () => button('确认执行退款').click())
  expect(fixture.execCalls[0].version).toBe('a'.repeat(64))
  expect(button('查询上次结果')).toBeUndefined()
  expect(button('执行退款')).toBeUndefined()
  expect(button('取消退款单')).toBeUndefined()
  expect(document.body.textContent).toContain('退款内容已变化')
  fixture.failWith = null
  fixture.version = 'b'.repeat(64)
  await act(async () => button('刷新核对').click())
  await renderInto(root, 7)
  expect(button('确认执行退款')).toBeUndefined()
  await act(async () => button('执行退款').click())
  await act(async () => button('确认执行退款').click())
  expect(fixture.execCalls[1].version).toBe(fixture.version)
  expect(fixture.execCalls[1].requestKey).not.toBe(fixture.execCalls[0].requestKey)
  expect(closeCount).toBe(1)
})

it('断线后内容已变，原单可查历史结果，但查无记录也不能按旧确认出账', async () => {
  const { root } = await mount(7)
  fixture.failWith = new Error('合成断线')
  await act(async () => button('执行退款').click())
  await act(async () => button('确认执行退款').click())
  fixture.version = 'b'.repeat(64)
  fixture.receiptVersion = 1
  fixture.receiptStatus = 'not_found'
  await act(async () => { await qc.refetchQueries({ queryKey: ['refund-orders', 7] }) })
  await renderInto(root, 7)
  await act(async () => button('查询上次结果').click())
  await renderInto(root, 7)
  expect(button('按原请求重试')).toBeUndefined()
  expect(button('执行退款')).toBeUndefined()
  expect(button('取消退款单')).toBeUndefined()
  expect(fixture.execCalls).toHaveLength(1)
  fixture.receiptStatus = 'success'
  await act(async () => button('查询上次结果').click())
  expect(fixture.statusCalls.at(-1)).toEqual({ action: 'refund.execute.7', key: fixture.execCalls[0].requestKey })
  expect(closeCount).toBe(1)
})

it('旧版断线记录仅有单据号，仍能核对成功回执，查无记录时不能沿用新版本', async () => {
  fixture.failWith = new Error('首次断线')
  const original = await mount(7)
  await act(async () => button('执行退款').click())
  await act(async () => button('确认执行退款').click())
  await act(async () => original.root.unmount())
  const slot = Object.keys(localStorage).find(k => k.startsWith('flowcube-refund-v1:'))!
  const rows = JSON.parse(localStorage.getItem(slot)!)
  rows[0].fingerprint = rows[0].target
  localStorage.setItem(slot, JSON.stringify(rows))
  const { root } = await mount(7)
  fixture.receiptVersion = 1
  fixture.receiptStatus = 'not_found'
  await act(async () => button('查询上次结果').click())
  await renderInto(root, 7)
  expect(button('执行退款')).toBeUndefined()
  expect(button('按原请求重试')).toBeUndefined()
  expect(fixture.execCalls).toHaveLength(1)
  fixture.receiptStatus = 'success'
  await act(async () => button('查询上次结果').click())
  expect(closeCount).toBe(1)
  expect(localStorage.getItem(slot)).toBeNull()
})

it.each(['uncertain', 'key-conflict', 'retry-rejection'])('退款 %s 保留原请求，禁止另起原单重复出账', async mode => {
  const { root } = await mount(7)
  const conflict = new ApiClientError({ status: 409, message: '需要核对',
    code: mode === 'key-conflict' ? 'REQUEST_BODY_CONFLICT' : 'REFUND_CONFIRMATION_CHANGED',
    data: { uncertain: mode === 'uncertain' } })
  fixture.failWith = mode === 'retry-rejection' ? new Error('断线') : conflict
  await act(async () => button('执行退款').click())
  await act(async () => button('确认执行退款').click())
  if (mode === 'retry-rejection') {
    fixture.receiptVersion = 1
    fixture.receiptStatus = 'not_found'
    await act(async () => button('查询上次结果').click())
    await renderInto(root, 7)
    fixture.failWith = conflict
    await act(async () => button('按原请求重试').click())
    await act(async () => button('确认执行退款').click())
    expect(fixture.execCalls[1]).toEqual(fixture.execCalls[0])
  }
  expect(button('查询上次结果')).toBeTruthy()
  expect(button('执行退款')).toBeUndefined()
  fixture.receiptStatus = 'success'
  await act(async () => button('查询上次结果').click())
  expect(fixture.statusCalls.at(-1)?.key).toBe(fixture.execCalls[0].requestKey)
  expect(closeCount).toBe(1)
})
