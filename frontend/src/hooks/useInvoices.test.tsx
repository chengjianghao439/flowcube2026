// @vitest-environment jsdom
import { webcrypto } from 'node:crypto'
import { stubFinanceStorage } from '@/test/financeStorage'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { useAuthStore } from '@/store/authStore'
import { useCompanyStore } from '@/store/companyStore'
import { PERMISSIONS } from '@/lib/permission-codes'
import { ApiClientError } from '@/api/client'
import { apiClient, getApiClientBaseURL, setApiClientBaseURL } from '@/api/clientBase'
import { toast } from '@/lib/toast'
import { createInvoiceApi, changeInvoiceStatusApi } from '@/api/accounting'
import { getOperationRequestStatusApi, type OperationRequestStatus } from '@/api/operation-requests'
import { useCreateInvoice, useChangeInvoiceStatus } from './useInvoices'

vi.mock('@/api/accounting', () => ({ createInvoiceApi: vi.fn(), changeInvoiceStatusApi: vi.fn() }))
vi.mock('@/api/operation-requests', () => ({ getOperationRequestStatusApi: vi.fn() }))
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }))

const user = { id: 55, username: 'fixture', realName: '合成', roleId: 9, roleName: '销售', permissions: [PERMISSIONS.INVOICE_MANAGE, PERMISSIONS.INVOICE_VIEW] }
const body = { invoiceType: 2, partyName: '合成往来', amountNoTax: 100, taxAmount: 13, amountWithTax: 113, taxRate: .13, invoiceDate: '2026-02-01',
  allocations: [{ sourceId: 81, allocatedAmount: 50 }, { sourceId: 82, allocatedAmount: 63 }] }
const created = vi.mocked(createInvoiceApi)
const changed = vi.mocked(changeInvoiceStatusApi)
const statusApi = vi.mocked(getOperationRequestStatusApi)
const decline = new ApiClientError({ status: 400, code: 'INVOICE_OVER_QUOTA', message: '已超额' })
const receipt = (status: OperationRequestStatus['status'], data: unknown = null, resourceId = 41) =>
  ({ status, message: '', data, resourceId, resourceType: 'fin_invoice', invoiceRequestVersion: 1 })
let root: Root, client: QueryClient
let create: ReturnType<typeof useCreateInvoice>, change: ReturnType<typeof useChangeInvoiceStatus>
function Probe() {
  create = useCreateInvoice()
  change = useChangeInvoiceStatus()
  return null
}
async function render(key = 'first') {
  await act(async () => root.render(<QueryClientProvider client={client}><Probe key={key} /></QueryClientProvider>))
}
const run = async (fn: () => Promise<unknown>) => {
  let failure: unknown
  await act(async () => { try { await fn() } catch (e) { failure = e } })
  return failure
}
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.stubGlobal('crypto', webcrypto)
  localStorage.clear()
  vi.resetAllMocks()
  stubFinanceStorage()
  useAuthStore.setState({ user })
  useCompanyStore.setState({ companyId: 1 })
  root = createRoot(document.createElement('div'))
  client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
  created.mockResolvedValue({ id: 41 })
  changed.mockResolvedValue({ status: 2 })
  statusApi.mockResolvedValue(receipt('not_found'))
  await render()
})
afterEach(() => {
  act(() => root.unmount())
  client.clear()
  useAuthStore.setState({ user: null })
  useCompanyStore.setState({ companyId: 1 })
  localStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

test('缺少窗口协调能力时不登记、不变更状态，原生锁可用时仍能操作', async () => {
  vi.stubGlobal('navigator', {})
  stubFinanceStorage().options.abort = true
  expect(await run(() => create.mutateAsync(body))).toBeInstanceOf(Error)
  expect(await run(() => change.mutateAsync({ id: 41, action: 'redFlush', invoiceType: 2 }))).toBeInstanceOf(Error)
  expect(created).not.toHaveBeenCalled()
  expect(changed).not.toHaveBeenCalled()
  expect(create.pending).toBe(false)
  vi.stubGlobal('navigator', { locks: { request: (_n: string, _o: object, task: (lock: object) => unknown) => task({}) } })
  expect(await run(() => create.mutateAsync(body))).toBeUndefined()
  expect(created).toHaveBeenCalledOnce()
})

test('无原生锁时同一登记范围只能有一个持有者，迟到成功不能冲掉原记录', async () => {
  vi.stubGlobal('navigator', {})
  const db = stubFinanceStorage()
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  created.mockImplementationOnce(async () => {
    clock.mockReturnValue(now + 120001)
    return { id: 41 }
  })
  expect(await run(() => create.mutateAsync(body))).toBeInstanceOf(Error)
  const key = created.mock.calls[0][1]!
  expect(create.pending).toBe(true)
  expect(create.current?.requestKey).toBe(key)
  db.options.blocked = true
  expect(await run(() => create.check.mutateAsync(key))).toBeInstanceOf(Error)
  expect(statusApi).not.toHaveBeenCalled()
  expect(create.pending).toBe(true)
  db.options.blocked = false
  statusApi.mockResolvedValueOnce(receipt('success', { id: 41 }))
  expect(await run(() => create.check.mutateAsync(key))).toBeUndefined()
  expect(create.pending).toBe(false)
  expect(created).toHaveBeenCalledOnce()
})

test('确认后相同内容是新意图，首次明确超额可改正，均使用独立请求键', async () => {
  created.mockRejectedValueOnce(decline)
  expect(await run(() => create.mutateAsync(body))).toBeTruthy()
  for (let i = 0; i < 2; i++) expect(await run(() => create.mutateAsync(body))).toBeUndefined()
  expect(created).toHaveBeenCalledTimes(3)
  const keys = created.mock.calls.map(c => c[1])
  expect(keys.every(Boolean)).toBe(true)
  expect(new Set(keys).size).toBe(3)
  expect(statusApi).not.toHaveBeenCalled()
})

test('断线后重开先查，未查到只允许原分摊原键显式重试。旧服务、处理中、重试被拒均不换键', async () => {
  created.mockRejectedValueOnce(new Error('离线'))
  await run(() => create.mutateAsync(body))
  const key = created.mock.calls[0][1]
  expect(key).toBeTruthy()
  expect(JSON.stringify(localStorage)).not.toContain(body.partyName)
  await render('remounted')
  expect(await run(() => create.mutateAsync({ ...body, allocations: [...body.allocations].reverse() }))).toBeTruthy()
  statusApi.mockResolvedValueOnce({ status: 'not_found', message: '', data: null })
  expect(await run(() => create.mutateAsync(body))).toBeTruthy()
  statusApi.mockResolvedValueOnce(receipt('pending'))
  expect(await run(() => create.mutateAsync(body))).toBeTruthy()
  expect(created).toHaveBeenCalledTimes(1)
  created.mockRejectedValueOnce(decline)
  expect(await run(() => create.mutateAsync(body))).toBeTruthy()
  expect(created.mock.calls[1][1]).toBe(key)
  expect(await run(() => create.mutateAsync(body))).toBeUndefined()
  expect(created.mock.calls[2][1]).toBe(key)
  expect(statusApi).toHaveBeenCalledWith(key, 'invoice.create', expect.objectContaining({ _companyScopeId: 1 }))
})

test('原票成功回执按资源核对，冲突与身份不明不消除原键，核实之后不重发', async () => {
  created.mockRejectedValueOnce(new ApiClientError({ status: 409, code: 'REQUEST_IN_PROGRESS', message: '处理中' }))
  await run(() => create.mutateAsync(body))
  statusApi.mockResolvedValueOnce(receipt('success', { id: 42 }))
  expect(await run(() => create.mutateAsync(body))).toBeTruthy()
  statusApi.mockResolvedValueOnce(receipt('success', { id: 41 }))
  expect(await run(() => create.mutateAsync(body))).toBeUndefined()
  expect(created).toHaveBeenCalledTimes(1)
  expect(statusApi).toHaveBeenCalledTimes(2)
})

test('红冲按原票和目标状态查回执，撤销管理权、切换账套和其他用户均不沿用', async () => {
  const payload = { id: 41, action: 'redFlush' as const, invoiceType: 2 }
  changed.mockRejectedValueOnce(new Error('离线'))
  await run(() => change.mutateAsync(payload))
  const key = changed.mock.calls[0][2]
  expect(key).toBeTruthy()
  await act(async () => useCompanyStore.setState({ companyId: 2 }))
  expect(change.pending).toBe(false)
  await act(async () => { useCompanyStore.setState({ companyId: 1 }); useAuthStore.setState({ user: { ...user, id: 56 } }) })
  expect(change.pending).toBe(false)
  await act(async () => useAuthStore.setState({ user: { ...user, permissions: [PERMISSIONS.INVOICE_VIEW] } }))
  expect(await run(() => change.mutateAsync(payload))).toBeTruthy()
  expect(statusApi).not.toHaveBeenCalled()
  await act(async () => useAuthStore.setState({ user }))
  statusApi.mockResolvedValueOnce(receipt('success', { status: 4 }))
  expect(await run(() => change.mutateAsync(payload))).toBeTruthy()
  statusApi.mockResolvedValueOnce(receipt('success', { status: 2 }))
  expect(await run(() => change.mutateAsync(payload))).toBeUndefined()
  expect(statusApi).toHaveBeenCalledWith(key, 'invoice.status.41', expect.objectContaining({ _companyScopeId: 1 }))
  expect(changed).toHaveBeenCalledTimes(1)
})

test('一张票待核不阻断另一张票，原订单和红冲动作分别核对', async () => {
  created.mockRejectedValueOnce(new Error('离线'))
  await run(() => create.mutateAsync(body))
  const original = created.mock.calls[0][1]!
  await act(async () => create.dismiss())
  const second = { ...body, allocations: [{ sourceId: 89, allocatedAmount: 113 }] }
  expect(await run(() => create.mutateAsync(second))).toBeUndefined()
  expect(created.mock.calls[1][1]).not.toEqual(original)
  expect(create.pending).toBe(true)
  changed.mockRejectedValueOnce(new Error('离线'))
  await run(() => change.mutateAsync({ id: 41, action: 'redFlush', invoiceType: 2 }))
  expect(await run(() => change.mutateAsync({ id: 42, action: 'redFlush', invoiceType: 2 }))).toBeUndefined()
  expect(statusApi).not.toHaveBeenCalled()
  statusApi.mockResolvedValueOnce(receipt('success', { id: 41 }))
  await run(() => create.check.mutateAsync(original))
  expect(create.pending).toBe(false)
  expect(change.pending).toBe(true)
  expect(created).toHaveBeenCalledTimes(2)
  expect(changed).toHaveBeenCalledTimes(2)
})

test('存储写失败或浏览器锁被占用均反馈并停止发送，恢复后首笔可提交', async () => {
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw Error('QUOTA') })
  expect(await run(() => create.mutateAsync(body))).toBeTruthy()
  expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/存储|保存/))
  write.mockRestore()
  vi.stubGlobal('navigator', { locks: { request: (_name: string, _opts: unknown, run: (lock: unknown) => void) => run(null) } })
  expect(await run(() => create.mutateAsync(body))).toBeTruthy()
  expect(created).not.toHaveBeenCalled()
  vi.stubGlobal('navigator', {})
  expect(await run(() => create.mutateAsync(body))).toBeUndefined()
  expect(created).toHaveBeenCalledOnce()
})

test('重复点击只发送一次，旧会话的迟到成功不清本地记录，按原账套重登后可主动查询', async () => {
  let release!: (r: { id: number }) => void
  created.mockReturnValueOnce(new Promise(resolve => { release = resolve }))
  let sent!: Promise<unknown>
  await act(async () => { sent = create.mutateAsync(body).catch(e => e) })
  await vi.waitFor(() => expect(created).toHaveBeenCalledOnce())
  const [, key, config] = created.mock.calls[0]
  expect(config).toMatchObject({ _companyScopeId: 1, automaticReplay: false })
  expect(await run(() => create.mutateAsync(body))).toBeTruthy()
  await act(async () => useAuthStore.setState(s => ({ sessionGeneration: s.sessionGeneration + 1 })))
  await act(async () => { release({ id: 41 }); expect(await sent).toBeInstanceOf(Error) })
  expect(create.pending).toBe(true)
  statusApi.mockResolvedValueOnce(receipt('success', { id: 41 }))
  expect(await run(() => create.check.mutateAsync(key!))).toBeUndefined()
  expect(create.pending).toBe(false)
  expect(created).toHaveBeenCalledOnce()
})

test('缩仓拒绝、超时及过期回执不换键，确认失败后才允许按新内容提交', async () => {
  created.mockResolvedValueOnce({ id: 0 })
  expect(await run(() => create.mutateAsync(body))).toBeTruthy()
  const [, key] = created.mock.calls[0]
  statusApi.mockRejectedValueOnce(new ApiClientError({ status: 403, code: 'FORBIDDEN', message: '请核对仓库权限' }))
  expect(await run(() => create.check.mutateAsync(key!))).toBeTruthy()
  expect(create.pending).toBe(true)
  const stamp = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 7 * 86400000)
  expect(await run(() => create.mutateAsync(body))).toBeTruthy()
  expect(created).toHaveBeenCalledOnce()
  expect(create.pending).toBe(true)
  stamp.mockRestore()
  statusApi.mockResolvedValueOnce(receipt('failed'))
  expect(await run(() => create.check.mutateAsync(key!))).toBeTruthy()
  expect(create.pending).toBe(false)
  expect(await run(() => create.mutateAsync({ ...body, remark: '已修正' }))).toBeUndefined()
  expect(created.mock.calls[1][1]).not.toBe(key)
})

test('同账号同账套切换服务器后不展示或核实上个服务器的记录，切回后才能确认', async () => {
  const original = getApiClientBaseURL()
  try {
    created.mockRejectedValueOnce(Error('服务失联'))
    await run(() => create.mutateAsync(body))
    const key = created.mock.calls[0][1]!
    await act(async () => setApiClientBaseURL('/fixture-secondary/api'))
    expect(create.pending).toBe(false)
    expect(await run(() => create.check.mutateAsync(key))).toBeTruthy()
    expect(statusApi).not.toHaveBeenCalled()
    await act(async () => setApiClientBaseURL(original))
    expect(create.pending).toBe(true)
    statusApi.mockResolvedValueOnce(receipt('success', { id: 41 }))
    expect(await run(() => create.check.mutateAsync(key))).toBeUndefined()
    expect(created).toHaveBeenCalledOnce()
  } finally {
    await act(async () => setApiClientBaseURL(original))
  }
})

test('两张手工票分别失联，按键逐笔核查，原票仍未查明时另一笔不被误清', async () => {
  const first = { ...body, allocations: undefined, invoiceNo: 'SYN-1' }
  const second = { ...first, invoiceNo: 'SYN-2' }
  created.mockRejectedValueOnce(Error('离线')).mockRejectedValueOnce(Error('失联'))
  await run(() => create.mutateAsync(first))
  expect(await run(() => create.mutateAsync(second))).toBeTruthy()
  expect(created).toHaveBeenCalledOnce()
  await act(async () => create.dismiss())
  await run(() => create.mutateAsync(second))
  expect(created).toHaveBeenCalledTimes(2)
  const [one, two] = created.mock.calls.map(call => call[1]!)
  expect(create.records?.map(r => r.requestKey)).toEqual([one, two])
  expect(JSON.stringify(localStorage)).not.toContain(first.invoiceNo)
  statusApi.mockResolvedValueOnce(receipt('success', { id: 42 }, 42))
  await run(() => create.check.mutateAsync(two))
  expect(create.records?.map(r => r.requestKey)).toEqual([one])
  expect(await run(() => create.check.mutateAsync(one))).toBeTruthy()
  expect(created).toHaveBeenCalledTimes(2)
  expect(create.pending).toBe(true)
})

test('真实财务客户端携带请求键及账套，两种写入和回执查询均不自动重放', async () => {
  const real = await vi.importActual<typeof import('@/api/accounting')>('@/api/accounting')
  const lookup = await vi.importActual<typeof import('@/api/operation-requests')>('@/api/operation-requests')
  const adapter = apiClient.defaults.adapter
  const captured: unknown[] = []
  try {
    apiClient.defaults.adapter = async config => {
      captured.push([config.method, config.url, config.headers.get('X-Company-Id'),
        config.headers.get('X-Request-Key'), config.params?.action, config.automaticReplay])
      return { status: 200, statusText: 'OK', headers: {}, config, data: { success: true, data: { id: 1 } } }
    }
    const config = { _companyScopeId: 1, automaticReplay: false as const }
    await real.createInvoiceApi(body, 'synthetic-create', config)
    await real.changeInvoiceStatusApi(41, 'redFlush', 'synthetic-change', config)
    await lookup.getOperationRequestStatusApi('synthetic-change', 'invoice.status.41', config)
    expect(captured).toEqual([
      ['post', '/accounting/invoices', '1', 'synthetic-create', undefined, false],
      ['post', '/accounting/invoices/41/status', '1', 'synthetic-change', undefined, false],
      ['get', '/system/request-status/synthetic-change', '1', undefined, 'invoice.status.41', false],
    ])
  } finally { apiClient.defaults.adapter = adapter }
})
