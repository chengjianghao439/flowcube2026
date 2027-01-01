// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent } from '@testing-library/dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { payloadClient, ApiClientError } from '@/api/client'
import { getApiClientBaseURL, setApiClientBaseURL } from '@/api/clientBase'
import { useAuthStore } from '@/store/authStore'
import PermissionsPage from './index'

const notice = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('@/lib/toast', () => ({ toast: notice }))
const base = getApiClientBaseURL()
const roles = [{ id: 2, code: 'warehouse', name: '仓库主管', is_system: 0 }]
const login = () => useAuthStore.getState().login(crypto.randomUUID(), null, {
  id: 12, username: 'sample', roleName: '系统管理员', roleId: 1, realName: '合成管理员', permissions: [],
})
const version = 'a'.repeat(64)
const initial = { roleId: 2, reviewVersion: version, permissions: ['inventory.view'] }
let data: unknown, root: Root, host: HTMLDivElement, client: QueryClient
const save = () => vi.mocked(payloadClient.put)
const button = (name: string) => [...host.querySelectorAll('button')].find(b => b.textContent === name)!
const click = (name: string) => act(async () => { fireEvent.click(button(name)) })
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 15)) })
const waitForPage = async () => {
  await vi.waitFor(async () => {
    await settle()
    expect(host.querySelector('section')?.textContent).toBeTruthy()
  }, { timeout: 2500, interval: 10 })
}
const draw = async () => {
  await act(async () => root.render(<QueryClientProvider client={client}><PermissionsPage /></QueryClientProvider>))
  await waitForPage()
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  login()
  data = initial
  vi.spyOn(payloadClient, 'get').mockImplementation(async url => url === '/roles' ? roles : data)
  vi.spyOn(payloadClient, 'post').mockResolvedValue({ items: [] })
  vi.spyOn(payloadClient, 'put').mockResolvedValue(null)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 300_000 } } })
})
afterEach(async () => {
  await act(async () => root.unmount())
  client.clear()
  onlineManager.setOnline(true)
  host.remove()
  setApiClientBaseURL(base)
  useAuthStore.getState().logout()
  vi.restoreAllMocks()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

test('旧服务权限数组仅供查看，不让无版本的客户端整组写回', async () => {
  data = initial.permissions
  await draw()
  expect(host.textContent).toContain('查看库存')
  expect(button('编辑').disabled).toBe(true)
  expect(host.textContent).toContain('仅可查看')
  expect(payloadClient.post).not.toHaveBeenCalled()
  expect(save()).not.toHaveBeenCalled()
})

test.each([
  { ...initial, roleId: 3 }, { ...initial, reviewVersion: 'bad' },
  { ...initial, permissions: ['x', 'x'] }, { ...initial, permissions: [null] }, [' '],
])('不使用不完整的原权限版本 %#', async malformed => {
  data = malformed
  await draw()
  expect(button('编辑').disabled).toBe(true)
  expect(host.textContent).toContain('角色权限数据不完整')
  expect(payloadClient.post).not.toHaveBeenCalled()
  expect(save()).not.toHaveBeenCalled()
})

test('先保存者已变更权限时保留草稿，显示双方差异，取消后采用最新值', async () => {
  await draw()
  expect(payloadClient.get).toHaveBeenCalledWith('/roles/2/permissions', expect.objectContaining({ params: { review: 1 } }))
  await click('编辑')
  await click('查看账款')
  data = { ...initial, reviewVersion: 'b'.repeat(64), permissions: ['inventory.view', 'product.view'] }
  save().mockRejectedValueOnce(new ApiClientError({ status: 409, code: 'ROLE_PERMISSIONS_CHANGED', message: '角色权限已更新' }))
  await click('保存修改')
  await settle()
  expect(save()).toHaveBeenCalledTimes(1)
  expect(save()).toHaveBeenCalledWith('/roles/2/permissions',
    { permissions: ['inventory.view', 'payment.view'], reviewVersion: version },
    expect.objectContaining({ automaticReplay: false, skipGlobalError: true, _erpApiFallbackTried: true }))
  expect(button('保存修改').disabled).toBe(true)
  expect(button('查看账款').getAttribute('aria-pressed')).toBe('true')
  expect(button('查看商品').getAttribute('aria-pressed')).toBe('false')
  const alert = host.querySelector('[role=alert]')!
  expect(host.querySelector('[data-testid=xiaoman-permission-preview]')).toBeNull()
  expect(alert.textContent).toContain('查看商品')
  expect(alert.textContent).toContain('查看账款')
  expect(notice.success).not.toHaveBeenCalled()
  await click('取消编辑')
  expect(host.textContent).toContain('查看商品')
  expect(host.textContent).not.toContain('查看账款')
  await click('编辑')
  await click('查看客户')
  await click('保存修改')
  await settle()
  expect(save().mock.lastCall?.[1]).toEqual({ permissions: ['inventory.view', 'product.view', 'customer.view'], reviewVersion: 'b'.repeat(64) })
})

test.each(['重登', '切换服务器', '撤权再授权'])('%s 不保留上一份草稿或显示迟到的结果', async reason => {
  await draw()
  await click('编辑')
  await click('查看账款')
  let finish!: (value: null) => void
  save().mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  await click('保存修改')
  await act(async () => {
    if (reason === '重登') login()
    else if (reason === '切换服务器') { setApiClientBaseURL('/new/api'); setApiClientBaseURL(base) }
    else {
      const user = useAuthStore.getState().user!
      useAuthStore.setState({ user: { ...user, roleId: 9 } })
      useAuthStore.setState({ user })
    }
  })
  await waitForPage()
  await act(async () => finish(null))
  await settle()
  expect(notice.success).not.toHaveBeenCalled()
  expect(button('编辑').disabled).toBe(false)
  expect(host.textContent).not.toContain('查看账款')
  expect(save()).toHaveBeenCalledTimes(1)
})

test('回执丢失后只重读一次，标明相同结果，保留勾选并阻止重复提交', async () => {
  await draw()
  await click('编辑')
  await click('查看账款')
  const submit = button('保存修改')
  data = { ...initial, reviewVersion: 'c'.repeat(64), permissions: ['inventory.view', 'payment.view'] }
  save().mockRejectedValueOnce(Error('请求中断'))
  await act(async () => { fireEvent.click(submit); fireEvent.click(submit) })
  await settle()
  expect(save()).toHaveBeenCalledTimes(1)
  expect(vi.mocked(payloadClient.get).mock.calls.filter(([url]) => url.endsWith('/permissions'))).toHaveLength(2)
  expect(host.querySelector('[role=alert]')?.textContent).toContain('最新权限与本次提交一致')
  expect(notice.success).not.toHaveBeenCalled()
  expect(button('保存修改').disabled).toBe(true)
  await click('取消编辑')
  expect(host.textContent).toContain('查看账款')
})

test('离线不挂起写操作，恢复联网也不自动授权', async () => {
  await draw()
  await click('编辑')
  await click('查看账款')
  await act(async () => onlineManager.setOnline(false))
  await click('保存修改')
  await settle()
  expect(host.textContent).toContain('网络不可用')
  await act(async () => onlineManager.setOnline(true))
  await settle()
  expect(save()).not.toHaveBeenCalled()
  expect(button('查看账款').getAttribute('aria-pressed')).toBe('true')
})

test('保存期间继续勾选，第二次以实际已存版本提交后续修改', async () => {
  await draw()
  await click('编辑')
  await click('查看账款')
  let finish!: (value: null) => void
  save().mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  await click('保存修改')
  await click('查看商品')
  data = { ...initial, reviewVersion: 'e'.repeat(64), permissions: ['inventory.view', 'payment.view'] }
  await act(async () => finish(null))
  await settle()
  expect(host.querySelector('[role=alert]')).toBeNull()
  expect(button('查看商品').getAttribute('aria-pressed')).toBe('true')
  await click('保存修改')
  await settle()
  expect(save().mock.lastCall?.[1]).toEqual({
    permissions: ['inventory.view', 'payment.view', 'product.view'], reviewVersion: 'e'.repeat(64),
  })
})

test('管理员角色使用自动全权，普通查看人员无法编辑权限', async () => {
  login()
  data = { roleId: 1, permissions: [], reviewVersion: 'f'.repeat(64) }
  vi.mocked(payloadClient.get).mockImplementation(async url => url === '/roles'
    ? [{ id: 1, code: 'admin', name: '系统管理员', is_system: 1 }] : data)
  await draw()
  expect(host.textContent).toContain('系统管理员拥有全部权限')
  expect(host.textContent).not.toContain('尚未授予权限')
  expect(button('编辑').disabled).toBe(true)
  await act(async () => {
    const user = useAuthStore.getState().user!
    useAuthStore.setState({ user: { ...user, permissions: ['role.view'], roleId: 6 } })
  })
  await waitForPage()
  expect(button('编辑')).toBeUndefined()
  expect(save()).not.toHaveBeenCalled()
})

test.each(['重登', '切换服务器', '撤权再授权'])('%s 后重新核对相同权限，不沿用之前的小满预览', async reason => {
  data = { ...initial, permissions: ['assistant.use', 'inventory.view'] }
  const item = { name: 'inventory.inspect', label: '按仓核对', description: '查看本仓库存', missingPermissions: [] }
  const post = vi.mocked(payloadClient.post)
  post.mockResolvedValueOnce({ items: [{ ...item, allowed: true }] })
  post.mockResolvedValueOnce({ items: [{ ...item, allowed: false }] })
  await draw()
  await vi.waitFor(async () => { await settle(); expect(host.textContent).toContain('已开通 1/1') })
  await act(async () => {
    if (reason === '重登') login()
    else if (reason === '切换服务器') setApiClientBaseURL('/new/api')
    else {
      const user = useAuthStore.getState().user!
      useAuthStore.setState({ user: { ...user, roleId: 9 } })
      useAuthStore.setState({ user })
    }
  })
  await waitForPage()
  await settle()
  expect(post).toHaveBeenCalledTimes(2)
  expect(post).toHaveBeenLastCalledWith('/roles/assistant-preview',
    { permissions: ['assistant.use', 'inventory.view'], isSuper: false },
    expect.objectContaining({ baseURL: getApiClientBaseURL(), signal: expect.anything(), _erpApiFallbackTried: true }))
  expect(host.textContent).toContain('已开通 0/1')
  expect(host.textContent).not.toContain('已开通 1/1')
  expect(save()).not.toHaveBeenCalled()
})
