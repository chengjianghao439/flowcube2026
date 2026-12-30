// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { within } from '@testing-library/dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { webcrypto } from 'node:crypto'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import StockCheckPage from './index'
import { chooseSelectOption } from '@/test/chooseSelectOption'
import { useAuthStore } from '@/store/authStore'
import type { PendingCheck } from '@/lib/stockcheckCreate'

const f = vi.hoisted(() => ({
  post: vi.fn(), receipt: vi.fn(), candidates: vi.fn(), invalidate: vi.fn(), success: vi.fn(), error: vi.fn(), warning: vi.fn(),
  locations: vi.fn(), manage: true, view: true, compute: vi.fn(), results: vi.fn(), basis: vi.fn(),
}))
vi.mock('@/hooks/useStockCheck', async original => ({
  ...await original<typeof import('@/hooks/useStockCheck')>(),
  useCheckList: () => ({ data: { list: [], pagination: { total: 0 } } }),
}))
vi.mock('@/hooks/useWarehouses', () => ({ useWarehousesActive: () => ({ data: [{ id: 8, name: '合成仓' }, { id: 9, name: '另一仓' }] }) }))
vi.mock('@/api/stockcheck', async original => ({
  ...await original<typeof import('@/api/stockcheck')>(),
  createCheckApi: f.post, getCycleCandidatesApi: f.candidates, recomputeAbcApi: f.compute, getAbcListApi: f.results, getAbcBasisApi: f.basis,
}))
vi.mock('@/api/locations', () => ({ getLocationsApi: f.locations }))
vi.mock('@/api/operation-requests', () => ({ getOperationRequestStatusApi: f.receipt }))
vi.mock('@/hooks/useInvalidate', () => ({ useInvalidate: () => f.invalidate }))
vi.mock('@/lib/toast', () => ({ toast: { success: f.success, error: f.error, warning: f.warning } }))
vi.mock('./components/CheckDetailDialog', () => ({ default: () => null }))
vi.mock('@/hooks/usePermission', async () => {
  const { PERMISSIONS: p } = await import('@/lib/permission-codes')
  return { usePermission: () => ({ can: (code: string) => code === p.STOCKCHECK_ABC_MANAGE ? f.manage : code === p.STOCKCHECK_ABC_VIEW ? f.view : true }) }
})

const page = () => within(document.body)
const dialog = () => within(page().getByRole('dialog'))
let host: HTMLDivElement, root: Root, client: QueryClient
async function mount() {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => root.render(<QueryClientProvider client={client}><StockCheckPage /></QueryClientProvider>))
}
async function unmount() { await act(async () => root.unmount()); host.remove() }
async function click(name: string, area = page()) {
  await act(async () => area.getByRole('button', { name }).click())
}
async function open() {
  await click('新建盘点')
  const warehouse = dialog().getByRole('combobox', { name: '选择仓库' })
  await chooseSelectOption(warehouse, '合成仓')
  if (warehouse.isConnected) await vi.waitFor(() => expect(document.activeElement).toBe(warehouse))
}
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('crypto', webcrypto)
  Object.defineProperty(navigator, 'locks', { value: { request: async (_name: string, options: unknown, fn?: (lock: object) => unknown) => (typeof options === 'function' ? options : fn!)({}) }, configurable: true })
  localStorage.clear()
  vi.resetAllMocks()
  f.manage = f.view = true
  f.basis.mockResolvedValue({ warehouseId: 8, metricType: 'stock_value', windowDays: null, mixed: false, version: '8:20:350' })
  useAuthStore.getState().login('synthetic', null, { id: 1, username: 'synthetic', realName: '合成', roleName: '合成', roleId: 1, permissions: [] })
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  await mount()
})
afterEach(async () => { await unmount(); client.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals(); useAuthStore.getState().logout() })
// WebCrypto 在 React 事件之外完成。先等真实 POST 或成功回调，再断言页面状态。
const sent = () => act(async () => { await vi.waitFor(() => expect(f.post).toHaveBeenCalledTimes(1), { interval: 10 }) })
const confirmed = () => act(async () => { await vi.waitFor(() => expect(f.invalidate).toHaveBeenCalledTimes(1), { interval: 10 }) })
const pending = (): PendingCheck => JSON.parse(localStorage.getItem(Object.keys(localStorage).find(k => k.includes('stockcheck-create-v1:request:'))!)!)
const proof = () => ({ id: 81, warehouseId: 8, checkNo: 'PD-81', status: 1, requestFingerprint: pending().fingerprint })

test('下发超时后不再显示可修改的表单，关闭后仍能在原仓查询，刷新认领不补发', async () => {
  f.post.mockRejectedValueOnce(Error('连接中断'))
  await open()
  await click('下发任务')
  await sent()
  expect(dialog().queryByRole('textbox', { name: '备注' })).toBeNull()
  expect(dialog().getByText('下发结果待确认')).toBeTruthy()
  expect(dialog().queryByRole('button', { name: '按原内容重试' })).toBeNull()
  await click('稍后核对', dialog())
  expect(page().queryByRole('dialog')).toBeNull()
  expect(page().getByRole('button', { name: '查询下发结果' })).toBeTruthy()
  await unmount()
  await mount()
  expect(f.receipt).not.toHaveBeenCalled()
  await open()
  expect(dialog().queryByRole('button', { name: '下发任务' })).toBeNull()
  await click('稍后核对', dialog())
  f.receipt.mockResolvedValueOnce({ status: 'success', data: proof(), resourceType: 'stockcheck', resourceId: 81 })
  await click('查询下发结果')
  await confirmed()
  const receipt = page().getByRole('button', { name: '查看盘点单 PD-81' })
  expect(receipt.closest('[role="status"]')?.textContent).toContain('已确认下发')
  expect(f.success).not.toHaveBeenCalled()
  expect(page().getByRole('button', { name: '新建盘点' }).matches(':disabled')).toBe(false)
  expect(page().queryByRole('button', { name: '查询下发结果' })).toBeNull()
  expect(f.post).toHaveBeenCalledTimes(1)
})

test('候选响应等待期间不可修改或再次提交；原键重试时不重取候选', async () => {
  let resolve!: (value: { productIds: number[]; scopeType: string; scopeValue: string; enabled: boolean }) => void
  f.candidates.mockReturnValueOnce(new Promise(done => { resolve = done }))
  f.post.mockRejectedValueOnce(Error('合成超时'))
  await open()
  await chooseSelectOption(dialog().getByRole('combobox', { name: '盘点方式' }), /分批盘点/)
  await click('下发任务')
  expect(dialog().getByRole('combobox', { name: '选择仓库' }).matches(':disabled')).toBe(true)
  expect(dialog().getByRole('textbox', { name: '备注' }).matches(':disabled')).toBe(true)
  expect(dialog().getByRole('button', { name: '取消' }).matches(':disabled')).toBe(true)
  await act(async () => { resolve({ productIds: [22, 19], scopeType: 'abc', scopeValue: 'A', enabled: true }) })
  await sent()
  f.receipt.mockResolvedValue({ status: 'not_found', data: null, stockcheckCreateVersion: 2 })
  await click('查询下发结果', dialog())
  await act(async () => { await vi.waitFor(() => expect(f.receipt).toHaveBeenCalledTimes(1), { interval: 10 }) })
  expect(f.post).toHaveBeenCalledTimes(1)
  expect(dialog().getByText(/2 个商品/)).toBeTruthy()
  f.post.mockResolvedValueOnce(proof())
  await click('按原内容重试', dialog())
  await confirmed()
  expect(f.post.mock.calls[1]).toEqual(f.post.mock.calls[0])
  expect(f.candidates).toHaveBeenCalledTimes(1)
  expect(page().queryByRole('dialog')).toBeNull()
})

test('本仓记录受损时不允许直接再下发，不影响另一仓', async () => {
  f.post.mockRejectedValueOnce(Error('连接中断'))
  await open()
  await click('下发任务')
  await sent()
  const key = Object.keys(localStorage).find(k => k.includes('stockcheck-create-v1:request:'))!
  localStorage.setItem(key, '{')
  await unmount()
  await mount()
  await open()
  expect(dialog().getByText(/下发记录无法读取/)).toBeTruthy()
  expect(dialog().queryByRole('button', { name: '下发任务' })?.matches(':disabled') ?? true).toBe(true)
  await chooseSelectOption(dialog().getByRole('combobox', { name: '选择仓库' }), '另一仓')
  expect(dialog().getByRole('button', { name: '下发任务' }).matches(':disabled')).toBe(false)
  expect(f.post).toHaveBeenCalledTimes(1)
})

test('其他窗口移除待确认记录时，关闭旧表单并刷新列表，不假定成功', async () => {
  f.post.mockRejectedValueOnce(Error('模拟中断'))
  await open()
  await click('下发任务')
  await sent()
  expect(dialog().getByText('下发结果待确认')).toBeTruthy()
  const key = Object.keys(localStorage).find(k => k.includes('stockcheck-create-v1:request:'))!
  const raw = localStorage.getItem(key)
  await act(async () => {
    localStorage.removeItem(key)
    window.dispatchEvent(new StorageEvent('storage', { key, oldValue: raw, newValue: null }))
  })
  expect(page().queryByRole('dialog')).toBeNull()
  expect(f.post).toHaveBeenCalledTimes(1)
  expect(f.success).not.toHaveBeenCalled()
  expect(f.invalidate).toHaveBeenCalledWith('stockcheck_action')
})

test('切换会话不得继承原仓、原备注与已选的盘点范围', async () => {
  await open()
  const input = dialog().getByRole('textbox', { name: '备注' })
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '合成未下发的内容')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => {
    useAuthStore.getState().login('second-synthetic', null, { id: 2, username: 'other', realName: '合成', roleName: '合成', roleId: 1, permissions: [] })
  })
  expect(dialog().getByRole<HTMLInputElement>('textbox', { name: '备注' }).value).toBe('')
  expect(dialog().getByRole('combobox', { name: '选择仓库' }).textContent).not.toContain('合成仓')
  expect(f.post).not.toHaveBeenCalled()
})

async function batchForm() {
  await open()
  await chooseSelectOption(dialog().getByRole('combobox', { name: '盘点方式' }), /分批盘点/)
}
test('下发中的重算只打开全仓确认，沿用已存口径，不冒泡触发下发', async () => {
  f.compute.mockResolvedValue({ warehouseId: 8, metricType: 'stock_value', windowDays: 90, classified: 18 })
  await batchForm()
  expect(f.basis).not.toHaveBeenCalled()
  await click('重算本仓分档')
  expect(f.compute).not.toHaveBeenCalled()
  const modal = within(page().getByRole('dialog', { name: '重算本仓分档' }))
  const method = await modal.findByRole('combobox', { name: '分档统计口径' })
  expect(method.textContent).toContain('库存占用金额')
  expect(modal.queryByRole('textbox')).toBeNull()
  expect(modal.getByText(/合成仓/)).toBeTruthy()
  expect(modal.getByText(/自动排程/)).toBeTruthy()
  expect(f.results).not.toHaveBeenCalled()
  await click('确认重算', modal)
  expect(f.compute).toHaveBeenCalledExactlyOnceWith({ warehouseId: 8, metricType: 'stock_value', expectedVersion: '8:20:350' },
    expect.objectContaining({ automaticReplay: false, skipGlobalError: true }))
  expect(await page().findByText(/已重算 18 个商品/)).toBeTruthy()
  expect(dialog().getByRole('combobox', { name: '选择仓库' }).textContent).toContain('合成仓')
  expect(f.candidates).not.toHaveBeenCalled()
  expect(f.post).not.toHaveBeenCalled()
})

test('可查看但不能管理分档时只可选档，不提供重算入口', async () => {
  f.manage = false
  await batchForm()
  expect(dialog().getByRole('combobox', { name: '档位' })).toBeTruthy()
  expect(dialog().queryByRole('button', { name: '重算本仓分档' })).toBeNull()
  expect(dialog().getByText(/每批商品数/).textContent).not.toContain('重算本仓')
  expect(f.basis).not.toHaveBeenCalled()
})
test('没有查看分档权限时仍可全盘、按库位盘点，不显示无权使用的分批入口', async () => {
  f.view = false
  await open()
  const method = dialog().getByRole('combobox', { name: '盘点方式' })
  await act(async () => {
    method.focus()
    method.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown' }))
  })
  expect(page().getByRole('option', { name: /全盘/ })).toBeTruthy()
  expect(page().getByRole('option', { name: /按库位/ })).toBeTruthy()
  expect(page().queryByRole('option', { name: /分批盘点/ })).toBeNull()
  expect(f.candidates).not.toHaveBeenCalled()
})
test.each([
  [{ enabled: false, productIds: [], scopeType: 'abc', scopeValue: 'A' }, /已停用/],
  [{ enabled: true, productIds: [], scopeType: 'abc', scopeValue: 'A' }, /没有到期/],
  [{ enabled: true, productIds: [1], scopeType: 'abc', scopeValue: 'B' }, /不符/],
  [{ enabled: true, productIds: [1], scopeType: 'zone', scopeValue: 'A' }, /不符/],
] as const)('停用、空候选与错档区分提示，不建议扩大成全仓 %#', async (response, text) => {
  f.candidates.mockResolvedValueOnce(response)
  await batchForm()
  await click('下发任务')
  const alert = dialog().getByRole('alert')
  expect(alert.textContent).toMatch(text)
  expect(alert.textContent).not.toMatch(/全盘|重算/)
  expect(f.post).not.toHaveBeenCalled()
  expect(f.compute).not.toHaveBeenCalled()
})
