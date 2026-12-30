// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query'
import { fireEvent, getByRole } from '@testing-library/dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { payloadClient, ApiClientError } from '@/api/client'
import { getApiClientBaseURL, setApiClientBaseURL } from '@/api/clientBase'
import { useAuthStore } from '@/store/authStore'
import WarehouseScopeDialog from './WarehouseScopeDialog'

const events = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), close: vi.fn() }))
vi.mock('@/lib/toast', () => ({ toast: events }))
const base = getApiClientBaseURL()
const version = '2'.repeat(64)
const row = (id: number) => ({ id, code: 'WH' + id, name: '库房' + id, isActive: id !== 2 })
const assigned = (id: number) => ({ warehouseId: id, warehouseName: row(id).name, deleted: false, isActive: row(id).isActive })
const original = { userId: 42, warehouses: [assigned(1)], unrestricted: false, canGrantAll: true, isAdmin: false, reviewVersion: version }
let review: unknown, warehouses: unknown, root: Root, host: HTMLDivElement, client: QueryClient
const save = () => vi.mocked(payloadClient.put)
const button = (name: string) => getByRole(document.body, 'button', { name }) as HTMLButtonElement
const checkbox = (name: RegExp) => getByRole(document.body, 'checkbox', { name }) as HTMLInputElement
const radio = (name: RegExp) => getByRole(document.body, 'radio', { name }) as HTMLInputElement
const click = (item: HTMLElement) => act(async () => { fireEvent.click(item) })
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 15)) })
const show = async () => {
  await act(async () => root.render(<QueryClientProvider client={client}>
    <WarehouseScopeDialog open onClose={events.close} userId={42} userName="合成班长" />
  </QueryClientProvider>))
  await settle()
}
const login = () => useAuthStore.getState().login(crypto.randomUUID(), null, {
  id: 7, username: 'fixture', realName: '合成管理员', roleName: '系统管理员', roleId: 1, permissions: [],
})
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  login()
  review = original
  warehouses = { list: [row(1), row(2), row(3)], pagination: { total: 3 } }
  vi.spyOn(payloadClient, 'get').mockImplementation(async (url, options) => url === '/warehouses' ? warehouses
    : options?.params?.review ? review : original.warehouses)
  vi.spyOn(payloadClient, 'put').mockResolvedValue({ userId: 42, warehouseIds: [] })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 300_000 } } })
})
afterEach(async () => {
  await act(async () => root.unmount())
  client.clear()
  host.remove()
  onlineManager.setOnline(true)
  setApiClientBaseURL(base)
  useAuthStore.getState().logout()
  vi.restoreAllMocks()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

test('取消最后一个仓库不会误开不限仓，主动放开需单独确认且使用原范围版本', async () => {
  await show()
  await click(checkbox(/库房1/))
  expect(button('保存').disabled).toBe(true)
  expect(document.body.textContent).toContain('至少选择一个仓库')
  await click(radio(/不限仓/))
  expect(button('确认不限仓').disabled).toBe(true)
  await click(checkbox(/确认.*全部仓库/))
  const submit = button('确认不限仓')
  await act(async () => { fireEvent.click(submit); fireEvent.click(submit) })
  await settle()
  expect(save()).toHaveBeenCalledTimes(1)
  expect(save()).toHaveBeenCalledWith('/users/42/warehouse-scope', {
    warehouseIds: [], unrestricted: true, reviewVersion: version,
  }, expect.objectContaining({ automaticReplay: false, skipGlobalError: true }))
  expect(events.close).toHaveBeenCalledTimes(1)
})

test('限定账号不能开放全部仓库，改选与重读冲突时保留原草稿并显示最新值', async () => {
  review = { ...original, canGrantAll: false }
  await show()
  expect(radio(/不限仓/).disabled).toBe(true)
  await click(checkbox(/库房2/))
  expect(document.body.textContent).toContain('已停用')
  review = { ...original, canGrantAll: false, warehouses: [assigned(3)], reviewVersion: '3'.repeat(64) }
  save().mockRejectedValueOnce(new ApiClientError({ status: 409, code: 'USER_SCOPE_CHANGED', message: '仓库范围已更新' }))
  await click(button('保存'))
  await settle()
  expect(save()).toHaveBeenCalledTimes(1)
  expect(button('保存').disabled).toBe(true)
  expect(checkbox(/库房1/).checked).toBe(true)
  expect(checkbox(/库房2/).checked).toBe(true)
  expect(checkbox(/库房3/).checked).toBe(false)
  expect(getByRole(document.body, 'alert').textContent).toContain('库房3')
  await click(button('使用最新范围'))
  expect(checkbox(/库房3/).checked).toBe(true)
  expect(checkbox(/库房1/).checked).toBe(false)
  expect(events.close).not.toHaveBeenCalled()
})

test('仅剩已删除仓库仍是限仓，须显式移除失效项并选择新仓', async () => {
  review = { ...original, warehouses: [{ ...assigned(9), deleted: true, isActive: false, warehouseName: '已删除仓库（编号 9）' }] }
  await show()
  expect(radio(/限定仓库/).checked).toBe(true)
  expect(document.body.textContent).toContain('已删除仓库')
  await click(checkbox(/库房3/))
  expect(button('保存').disabled).toBe(true)
  await click(button('移除失效项'))
  save().mockResolvedValueOnce({ userId: 42, warehouseIds: [3] })
  await click(button('保存'))
  await settle()
  expect(save().mock.calls[0][1]).toEqual({ warehouseIds: [3], unrestricted: false, reviewVersion: version })
  expect(events.close).toHaveBeenCalledTimes(1)
})

test.each([
  original.warehouses, null, { ...original, userId: 43 }, { ...original, unrestricted: true },
  { ...original, reviewVersion: 'bad' }, { ...original, warehouses: [] },
  { ...original, warehouses: [assigned(1), assigned(1)] },
])('旧服务或错误的原范围禁止提交 %#', async data => {
  review = data
  await show()
  expect(button('保存').disabled).toBe(true)
  expect(save()).not.toHaveBeenCalled()
})

test.each(['重登', '服务器切换', '收回权限'])('%s 立即关闭旧范围，迟到的结果不会提示新操作员', async reason => {
  await show()
  await click(checkbox(/库房3/))
  let finish!: (value: unknown) => void
  save().mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  await click(button('保存'))
  await act(async () => {
    if (reason === '重登') login()
    else if (reason === '服务器切换') { setApiClientBaseURL('/alternate/api'); setApiClientBaseURL(base) }
    else {
      const user = useAuthStore.getState().user!
      useAuthStore.setState({ user: { ...user, roleId: 6 } })
      useAuthStore.setState({ user })
    }
  })
  await settle()
  expect(document.querySelector('[role=dialog]')).toBeNull()
  await act(async () => finish({ userId: 42, warehouseIds: [1, 3] }))
  await settle()
  expect(events.close).toHaveBeenCalledTimes(1)
  expect(events.success).not.toHaveBeenCalled()
})

test.each([
  { list: [row(1)], pagination: { total: 5 } },
  { list: [row(1)], pagination: { total: 1 }, truncated: true },
  { list: [row(1), row(1)], pagination: { total: 2 } },
  { list: [row(2)], pagination: { total: 1 } },
])('权限与仓库资料不一致时禁止保存 %#', async value => {
  warehouses = value
  await show()
  expect(button('保存').disabled).toBe(true)
  expect(save()).not.toHaveBeenCalled()
  expect(document.body.textContent).toMatch(/仓库列表不完整|仓库资料有变化/)
})

test('不信任其他账号的成功回执，重查后避免重复写入', async () => {
  await show()
  await click(checkbox(/库房3/))
  review = { ...original, warehouses: [assigned(1), assigned(3)], reviewVersion: 'a'.repeat(64) }
  save().mockResolvedValueOnce({ userId: 41, warehouseIds: [1, 3] })
  await click(button('保存'))
  await settle()
  expect(save()).toHaveBeenCalledTimes(1)
  expect(button('保存').disabled).toBe(true)
  expect(getByRole(document.body, 'alert').textContent).toContain('最新范围与本次选择一致')
  expect(events.success).not.toHaveBeenCalled()
  expect(events.close).not.toHaveBeenCalled()
})

test('搜索时标出隐藏的已选仓库，清空搜索不丢勾选', async () => {
  warehouses = { list: Array.from({ length: 8 }, (_, i) => row(i + 1)), pagination: { total: 8 } }
  await show()
  const input = getByRole(document.body, 'textbox', { name: '搜索仓库名称或编码' })
  await act(async () => { fireEvent.change(input, { target: { value: 'WH8' } }) })
  await click(checkbox(/库房8/))
  expect(document.body.textContent).toContain('另有 1 个已选仓库未显示')
  await click(button('清空搜索'))
  expect(checkbox(/库房1/).checked).toBe(true)
  expect(checkbox(/库房8/).checked).toBe(true)
  expect(document.body.textContent).not.toContain('未显示')
  expect(save()).not.toHaveBeenCalled()
})

test('离线点击不会排队，联网后不能自动改仓', async () => {
  await show()
  await click(checkbox(/库房3/))
  await act(async () => onlineManager.setOnline(false))
  await click(button('保存'))
  await settle()
  expect(button('取消').disabled).toBe(false)
  await act(async () => onlineManager.setOnline(true))
  await settle()
  expect(save()).not.toHaveBeenCalled()
  expect(checkbox(/库房3/).checked).toBe(true)
})
