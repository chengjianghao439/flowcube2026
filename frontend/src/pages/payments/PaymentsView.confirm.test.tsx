// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { AxiosError, type InternalAxiosRequestConfig } from 'axios'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import api, { getApiClientBaseURL, setApiClientBaseURL } from '@/api/client'
import { SectionVisibilityContext } from '@/components/layout/SectionVisibilityContext'
import { useAuthStore } from '@/store/authStore'
import { useCompanyStore } from '@/store/companyStore'
import { clearDeviceSession } from '@/lib/pdaDeviceBinding'
import { PERMISSIONS as P } from '@/lib/permission-codes'
import PaymentsView from './PaymentsView'
import { toast } from '@/lib/toast'

vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))
vi.mock('@/components/shared/usePaymentActions', () => ({ usePaymentActions: () => ({ renderActions: () => null, dialogs: null }) }))
const originalAdapter = api.defaults.adapter, originalServer = getApiClientBaseURL()
const grants = [P.PAYMENT_VIEW, P.PAYMENT_CONFIRM]
let root: Root, host: HTMLDivElement, qc: QueryClient
let calls: InternalAxiosRequestConfig[]
let conflict: boolean, gate: Promise<void> | undefined
const login = (id = 7) => useAuthStore.getState().login('offline', null, {
  id, username: 'offline', realName: '测试', roleId: 5, roleName: '结算', permissions: grants,
})
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 15)) })
const posts = () => calls.filter(r => r.method === 'post')
const before = { totalAmount: '30.0000', version: 'a'.repeat(64) }
const after = { totalAmount: '70.0000', version: 'b'.repeat(64) }
const row = (id: number, preview: typeof before | null) => ({
  id, orderNo: '单据-' + id, type: 1, totalAmount: Number(preview?.totalAmount ?? 30), paidAmount: 0, balance: 30, partyName: '合成单位',
  status: 1, statusName: '未付', confirmStatus: 0, ...(preview ? { confirmationPreview: preview } : {}),
})
let record: ReturnType<typeof row>
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.clearAllMocks()
  login()
  onlineManager.setOnline(true)
  record = row(101, before)
  conflict = false
  gate = undefined
  calls = []
  qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: 2 } } })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  api.defaults.adapter = async config => {
    calls.push(config)
    let data: unknown
    if (config.method === 'post') {
      await gate
      if (conflict) {
        record = row(101, after)
        throw new AxiosError('conflict', 'ERR_BAD_REQUEST', config, undefined, {
          config, status: 409, statusText: 'Conflict', headers: {},
          data: { code: 'PAYMENT_CONFIRMATION_CHANGED', message: '结算明细已变化，请重新核对' },
        })
      }
      data = { requested: 2, confirmed: 1 }
    } else if (config.url === '/payments') {
      const list = config.params.settlementTypes === '2' ? [] : [record, row(102, after)]
      data = { list, pagination: { page: 1, pageSize: 200, total: list.length }, summary: { balance: 100 } }
    } else throw Error('unexpected transport')
    return { config, status: 200, statusText: 'OK', headers: {}, data: { success: true, data } }
  }
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  qc.clear()
  onlineManager.setOnline(true)
  api.defaults.adapter = originalAdapter
  setApiClientBaseURL(originalServer)
  await clearDeviceSession()
  useCompanyStore.setState({ companyId: 1 })
  useAuthStore.getState().logout()
})

const scope = () => calls.find(r => r.url === '/payments' && r.params.settlementTypes === '1')?.params
const submit = () => [...host.querySelectorAll('button')].find(b => b.textContent === '一键确认本页应付')
async function render(active = true) {
  await act(async () => root.render(<MemoryRouter initialEntries={['/payments/payable']}><QueryClientProvider client={qc}>
    <SectionVisibilityContext.Provider value={active}><PaymentsView type={1} /></SectionVisibilityContext.Provider>
  </QueryClientProvider></MemoryRouter>))
  await settle()
}
async function click() {
  expect(submit()?.disabled, host.textContent || '无内容').toBe(false)
  await act(async () => submit()!.click())
  await settle()
}

test('仅本页待确认记录逐笔绑定，跳过结果可知，金额不舍入', async () => {
  const expected = { ...before, totalAmount: '30.0051' }
  record = row(101, expected)
  await render()
  expect(String(scope()?.includeConfirmation)).toBe('1')
  expect(host.textContent).toContain('¥30.0051')
  await click()
  expect(posts()).toHaveLength(1)
  expect(posts()[0]).toMatchObject({ url: '/payments/batch-confirm', automaticReplay: false })
  expect(JSON.parse(posts()[0].data)).toEqual({
    ids: [101, 102], expectedConfirmations: [{ id: 101, ...expected }, { id: 102, ...after }],
  })
  expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/确认.*1.*跳过.*1/))
  expect(calls.some(r => r.url?.endsWith('/settlement-detail'))).toBe(false)
})

test.each(['legacy', 'malformed', 'different'] as const)('本页包含%s预览不能仅交ID或静默跳过', async kind => {
  if (kind === 'legacy') record = row(101, null)
  if (kind === 'malformed') record = row(101, { ...before, version: 'invalid' })
  if (kind === 'different') record.totalAmount = 40
  await render()
  expect(submit()?.disabled ?? true).toBe(true)
  expect(host.textContent).toMatch(/刷新|重新核对/)
  expect(posts()).toHaveLength(0)
})

test('冲突整批刷新，第二次明确点击才发送新总额', async () => {
  conflict = true
  await render()
  await click()
  expect(posts()).toHaveLength(1)
  expect(JSON.parse(posts()[0].data).expectedConfirmations[0]).toEqual({ id: 101, ...before })
  expect(toast.error).toHaveBeenCalled()
  conflict = false
  await click()
  expect(JSON.parse(posts()[1].data).expectedConfirmations[0]).toEqual({ id: 101, ...after })
})

test('断线不在复联后补发原页确认', async () => {
  await render()
  await act(async () => onlineManager.setOnline(false))
  await click()
  const dispatched = posts().length
  await render(false)
  await act(async () => onlineManager.setOnline(true))
  await settle()
  expect(posts()).toHaveLength(dispatched)
})

test.each(['hidden', 'role', 'view', 'session', 'server', 'company', 'warehouse'] as const)('迟到成功不能改变当前页 %s', async kind => {
  let finish!: () => void
  gate = new Promise(resolve => { finish = resolve })
  await render()
  await click()
  expect(posts()).toHaveLength(1)
  if (kind === 'hidden') await render(false)
  if (kind === 'role' || kind === 'view') {
    await act(async () => useAuthStore.getState().updateUser({ permissions: [kind === 'role' ? P.PAYMENT_VIEW : P.PAYMENT_CONFIRM] }))
    expect(submit()).toBeUndefined()
  }
  if (kind === 'session') await act(async () => login())
  if (kind === 'server') await act(async () => setApiClientBaseURL('https://other-fixture.invalid/api'))
  if (kind === 'company') await act(async () => useCompanyStore.setState({ companyId: 2 }))
  if (kind === 'warehouse') await act(async () => { await clearDeviceSession({ choice: { options: [], message: '另选仓库' } }) })
  await act(async () => finish())
  await settle()
  expect(toast.success).not.toHaveBeenCalled()
})

test('仅查看账款正常查列表，不请求审批预览或显示批量按钮', async () => {
  useAuthStore.getState().updateUser({ permissions: [P.PAYMENT_VIEW] })
  await render()
  expect(scope()).toBeDefined()
  expect(scope()?.includeConfirmation).toBeUndefined()
  expect(host.textContent).toContain('单据-101')
  expect(submit()).toBeUndefined()
  expect(posts()).toHaveLength(0)
})
