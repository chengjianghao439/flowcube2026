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
import { SettlementConfirmDialog } from './SettlementConfirmDialog'
import { toast } from '@/lib/toast'

vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))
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
    const id = Number(config.url?.split('/')[2])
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
      data = config.url === '/payments/batch-confirm' ? { requested: 2, confirmed: 1 } : { id, confirmStatus: 1 }
    } else if (config.url?.endsWith('/settlement-detail')) {
      data = { record: id === 101 ? record : row(id, after), lines: [], returns: [] }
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

const close = vi.fn()
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')
const submit = () => [...document.querySelectorAll('button')].find(b => b.textContent === '确认结算金额')
async function render(id = 101, active = true) {
  await act(async () => root.render(<MemoryRouter><QueryClientProvider client={qc}>
    <SectionVisibilityContext.Provider value={active}>
      <SettlementConfirmDialog open={!!id} onClose={close} record={{ id, orderNo: '单据-' + id, totalAmount: 30 }} />
    </SectionVisibilityContext.Provider>
  </QueryClientProvider></MemoryRouter>))
  await settle()
}
async function click() {
  expect(submit()?.disabled).toBe(false)
  await act(async () => submit()!.click())
  await settle()
}

test('实时合计与明细同源，四位历史金额、版本和原登录绑定提交', async () => {
  const expected = { ...after, totalAmount: '70.0031' }
  record = row(101, expected)
  await render()
  expect(dialog()?.textContent).toContain('¥70.0031')
  expect(dialog()?.textContent).not.toContain('¥30.00')
  await click()
  expect(posts()).toHaveLength(1)
  expect(posts()[0]).toMatchObject({ url: '/payments/101/confirm', automaticReplay: false })
  expect(JSON.parse(posts()[0].data)).toEqual({ expectedConfirmation: expected })
  expect(close).toHaveBeenCalledOnce()
})

test.each(['legacy', 'different', 'confirmed', 'invalid', 'amountMismatch'] as const)('%s 明细不能退回无金额确认', async kind => {
  if (kind === 'legacy') record = row(101, null)
  if (kind === 'different') record = row(999, after)
  if (kind === 'confirmed') record.confirmStatus = 1
  if (kind === 'invalid') record = row(101, { ...after, version: '' })
  if (kind === 'amountMismatch') record.totalAmount = 72
  await render()
  expect(dialog()).toBeTruthy()
  expect(submit()?.disabled ?? true).toBe(true)
  expect(dialog()?.textContent).toMatch(/重新|刷新|已确认/)
  if (kind === 'different') expect(dialog()?.textContent).not.toContain('¥70.00')
  expect(posts()).toHaveLength(0)
})

test('冲突后刷新同一单，未再次点击前不自动续办', async () => {
  conflict = true
  await render()
  await click()
  expect(close).not.toHaveBeenCalled()
  expect(dialog()?.textContent).toContain('¥70.00')
  expect(toast.error).toHaveBeenCalled()
  expect(posts()).toHaveLength(1)
  expect(JSON.parse(posts()[0].data)).toEqual({ expectedConfirmation: before })
  conflict = false
  await click()
  expect(JSON.parse(posts()[1].data)).toEqual({ expectedConfirmation: after })
  expect(close).toHaveBeenCalledOnce()
})

test('断网期间发起的确认不排队到复联后执行', async () => {
  await render()
  await act(async () => onlineManager.setOnline(false))
  await click()
  const dispatched = posts().length
  await render(102)
  await act(async () => onlineManager.setOnline(true))
  await settle()
  expect(posts()).toHaveLength(dispatched)
  expect(posts().every(p => p.url === '/payments/101/confirm')).toBe(true)
})

test.each(['otherRow', 'closed', 'hidden', 'role', 'session', 'server', 'company', 'warehouse'] as const)('旧单成功晚到不关闭当前弹窗或越权展示 %s', async kind => {
  let finish!: () => void
  gate = new Promise(resolve => { finish = resolve })
  await render()
  await click()
  expect(posts()).toHaveLength(1)
  if (kind === 'otherRow') await render(102)
  if (kind === 'closed') { await render(0); await render() }
  if (kind === 'hidden') await render(101, false)
  if (kind === 'role') await act(async () => useAuthStore.getState().updateUser({ permissions: [P.PAYMENT_VIEW] }))
  if (kind === 'session') await act(async () => login())
  if (kind === 'server') await act(async () => setApiClientBaseURL('https://other-fixture.invalid/api'))
  if (kind === 'company') await act(async () => useCompanyStore.setState({ companyId: 2 }))
  if (kind === 'warehouse') await act(async () => { await clearDeviceSession({ choice: { options: [], message: '另选仓库' } }) })
  if (['role', 'hidden', 'session', 'server', 'company', 'warehouse'].includes(kind)) expect(dialog()).toBeNull()
  const previous = close.mock.calls.length
  await act(async () => finish())
  await settle()
  expect(close).toHaveBeenCalledTimes(previous)
  expect(toast.success).not.toHaveBeenCalled()
  if (kind === 'otherRow') expect(dialog()?.textContent).toContain('单据-102')
})

test('撤销账款查看权后没有原单或请求，恢复原人权限重新读金额，不自动提交', async () => {
  await render()
  expect(dialog()?.textContent).toContain('¥30.00')
  await act(async () => useAuthStore.getState().updateUser({ permissions: [P.PAYMENT_CONFIRM] }))
  const count = calls.length
  record = row(101, after)
  await act(async () => { await qc.invalidateQueries({ queryKey: ['payment-settlement'] }) })
  expect(calls).toHaveLength(count)
  expect(dialog()).toBeNull()
  await act(async () => useAuthStore.getState().updateUser({ permissions: grants }))
  await settle()
  expect(dialog()?.textContent).toContain('¥70.00')
  expect(posts()).toHaveLength(0)
  await click()
  expect(JSON.parse(posts()[0].data)).toEqual({ expectedConfirmation: after })
})
