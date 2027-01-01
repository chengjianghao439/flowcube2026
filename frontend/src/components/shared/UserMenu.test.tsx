// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { screen, within } from '@testing-library/dom'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, useNavigate, type NavigateFunction } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import UserMenu from './UserMenu'
import { DirtyGuardDialog } from './DirtyGuardDialog'
import { useDirtyGuardStore } from '@/store/dirtyGuardStore'
import { useAuthStore } from '@/store/authStore'
import { getApiClientBaseURL, setApiClientBaseURL } from '@/api/clientBase'
import { payloadClient } from '@/api/client'
import * as authSession from '@/lib/authSession'
import * as usersApi from '@/api/users'

vi.mock('@/api/appUpdate', () => ({
  getAppUpdateLatestApi: vi.fn().mockResolvedValue({ version: '0.15.3', notes: '测试版本说明' }),
}))

let root: Root
let host: HTMLDivElement
let queryClient: QueryClient
let navigate: NavigateFunction

async function press(user: ReturnType<typeof userEvent.setup>, key: string) {
  await act(async () => user.keyboard(key))
  // Radix moves focus on the next task after roving or unmounting its focus scope.
  await act(async () => new Promise(resolve => setTimeout(resolve, 0)))
}

function Harness() {
  navigate = useNavigate()
  return <><UserMenu /><DirtyGuardDialog /></>
}

beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  queryClient = new QueryClient()
  await act(async () => root.render(<MemoryRouter><QueryClientProvider client={queryClient}><Harness /></QueryClientProvider></MemoryRouter>))
})

afterEach(async () => {
  await act(async () => root.unmount())
  queryClient.clear()
  host.remove()
  vi.useRealTimers()
  vi.restoreAllMocks()
  useAuthStore.setState(useAuthStore.getInitialState())
  useDirtyGuardStore.setState(useDirtyGuardStore.getInitialState())
})

test('键盘打开用户菜单、在操作间移动并用 Escape 回到触发器', async () => {
  const user = userEvent.setup()
  const trigger = screen.getByRole('button', { name: /用户菜单/ })
  trigger.focus()
  await press(user, '{ArrowDown}')
  const menu = screen.getByRole('menu')
  expect(trigger.getAttribute('aria-expanded')).toBe('true')
  expect(document.activeElement).toBe(within(menu).getByRole('menuitem', { name: '我的信息' }))
  await press(user, '{ArrowDown}')
  expect(document.activeElement).toBe(within(menu).getByRole('menuitem', { name: '修改密码' }))
  await press(user, '{Escape}')
  expect(screen.queryByRole('menu')).toBeNull()
  expect(document.activeElement).toBe(trigger)
})

test('从用户菜单打开密码弹窗后，关闭弹窗可以继续使用原入口', async () => {
  const user = userEvent.setup()
  const trigger = screen.getByRole('button', { name: /用户菜单/ })
  trigger.focus()
  await press(user, '{ArrowDown}')
  await press(user, '{ArrowDown}')
  await press(user, '{Enter}')
  const dialog = screen.getByRole('dialog', { name: '修改密码' })
  expect(screen.queryByRole('menu')).toBeNull()
  expect(within(dialog).getByLabelText(/当前密码/)).toBe(document.activeElement)
  await press(user, '{Escape}')
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(document.activeElement).toBe(trigger)
})

async function preparePasswordChange(entry: string) {
  const put = vi.spyOn(payloadClient, 'put').mockResolvedValue(null)
  const logout = vi.spyOn(authSession, 'performSessionLogout').mockImplementation(() => {})
  vi.spyOn(usersApi, 'getMyInfoApi').mockResolvedValue(null)
  vi.spyOn(usersApi, 'getMyWarehouseScopeApi').mockResolvedValue([])
  await act(async () => {
    useAuthStore.getState().login('synthetic-session', null, {
      id: 99, username: 'fixture', realName: '测试员', roleId: 2, roleName: '测试岗位',
    })
  })
  const user = userEvent.setup()
  await act(async () => user.click(screen.getByRole('button', { name: /用户菜单/ })))
  await act(async () => user.click(screen.getByRole('menuitem', { name: entry })))
  if (entry === '我的信息') {
    await act(async () => user.click(screen.getByRole('button', { name: '修改密码' })))
  }
  const dialog = within(screen.getByRole('dialog', { name: '修改密码' }))
  await act(async () => {
    await user.type(dialog.getByLabelText(/当前密码/), 'a'.repeat(8))
    await user.type(dialog.getByLabelText(/^新密码/), 'b'.repeat(8))
    await user.type(dialog.getByLabelText(/确认新密码/), 'b'.repeat(8))
  })
  vi.useFakeTimers()
  const submit = () => act(async () => dialog.getByRole('button', { name: '确认修改' }).click())
  return { put, logout, submit }
}

test.each(['修改密码', '我的信息'])('从「%s」改密前保护其他标签的未保存修改，取消不发请求，确认后才改密退出', async entry => {
  const guard = useDirtyGuardStore.getState()
  guard.setDirty('/sale/new', true)
  const { put, logout, submit } = await preparePasswordChange(entry)
  await submit()
  expect(put).not.toHaveBeenCalled()
  expect(screen.getByRole('dialog', { name: '离开确认' }).textContent).toContain('退出登录')
  await act(async () => screen.getByRole('button', { name: '继续编辑' }).click())
  await act(async () => vi.advanceTimersByTimeAsync(1200))
  expect(put).not.toHaveBeenCalled()
  expect(logout).not.toHaveBeenCalled()
  expect(guard.isTabDirty('/sale/new')).toBe(true)
  expect(useAuthStore.getState().isAuthenticated).toBe(true)
  await submit()
  await act(async () => screen.getByRole('button', { name: '放弃本次修改' }).click())
  expect(put).toHaveBeenCalledTimes(1)
  expect(put).toHaveBeenCalledWith('/auth/change-password', { oldPassword: 'a'.repeat(8), newPassword: 'b'.repeat(8) }, expect.objectContaining({
    _authSessionGeneration: useAuthStore.getState().sessionGeneration, _apiBaseRevision: expect.any(Number),
    _operatorAccessRevision: expect.any(Number), _erpApiFallbackTried: true, automaticReplay: false,
  }))
  await act(async () => vi.advanceTimersByTimeAsync(1200))
  expect(logout).toHaveBeenCalledTimes(1)
  expect(useDirtyGuardStore.getState().bypassNextBlock).toBe(false)
})

test('提交改密时单据已经保存，无需再确认离开', async () => {
  const guard = useDirtyGuardStore.getState()
  guard.setDirty('/sale/new', true)
  const { put, logout, submit } = await preparePasswordChange('修改密码')
  guard.setDirty('/sale/new', false)
  await submit()
  expect(useDirtyGuardStore.getState().pendingConfirm).toBeNull()
  expect(put).toHaveBeenCalledTimes(1)
  await act(async () => vi.advanceTimersByTimeAsync(1200))
  expect(logout).toHaveBeenCalledTimes(1)
})

test('改密成功后的延迟退出不能踢掉已重新登录的会话', async () => {
  const { logout, submit } = await preparePasswordChange('修改密码')
  await submit()
  await act(async () => {
    const account = useAuthStore.getState().user!
    useAuthStore.getState().login('next-synthetic-session', null, account)
    await vi.advanceTimersByTimeAsync(1200)
  })
  expect(logout).not.toHaveBeenCalled()
})

test('确认后改密失败仍保护原草稿，重试须重新确认，旧确认不能覆盖新增的草稿', async () => {
  const guard = useDirtyGuardStore.getState()
  guard.setDirty('/sale/new', true)
  const { put, logout, submit } = await preparePasswordChange('修改密码')
  put.mockRejectedValueOnce(new Error('修改失败'))
  await submit()
  await act(async () => screen.getByRole('button', { name: '放弃本次修改' }).click())
  await act(async () => vi.advanceTimersByTimeAsync(1200))
  expect(logout).not.toHaveBeenCalled()
  expect(guard.isTabDirty('/sale/new')).toBe(true)
  expect(useDirtyGuardStore.getState().bypassNextBlock).toBe(false)
  await submit()
  guard.setDirty('/purchase/new', true)
  await act(async () => screen.getByRole('button', { name: '放弃本次修改' }).click())
  expect(put).toHaveBeenCalledTimes(1)
})

test('鼠标重复点用户按钮可以收起，外部路由切换也会关闭菜单', async () => {
  const user = userEvent.setup()
  const trigger = screen.getByRole('button', { name: /用户菜单/ })
  await act(async () => user.click(trigger))
  expect(screen.getByRole('menu')).toBeTruthy()
  await act(async () => user.click(trigger))
  expect(screen.queryByRole('menu')).toBeNull()
  await act(async () => user.click(trigger))
  expect(screen.getByRole('menu')).toBeTruthy()
  await act(async () => navigate('/dashboard'))
  expect(screen.queryByRole('menu')).toBeNull()
})

test('打开个人资料弹窗可编辑姓名与联系方式并保存同步本地用户信息', async () => {
  await act(async () => {
    useAuthStore.setState({
      token: 'tok',
      user: {
        id: 7,
        username: 'zhangsan',
        realName: '张三',
        roleId: 2,
        roleName: '销售主管',
        permissions: [],
        hasAvatar: false,
        avatarUpdatedAt: null,
      },
    })
  })
  const detailSpy = vi.spyOn(usersApi, 'getMyInfoApi').mockResolvedValue({
    id: 7,
    username: 'zhangsan',
    realName: '张三',
    roleId: 2,
    roleName: '销售主管',
    isActive: true,
    departmentId: 1,
    departmentName: '华南销售部',
    phone: '13800138000',
    email: 'zs@example.com',
    jobTitle: '大区经理',
    bio: '负责华南客户',
    hasAvatar: false,
    avatarUpdatedAt: null,
    createdAt: '2026-01-10',
  })
  const scopeSpy = vi.spyOn(usersApi, 'getMyWarehouseScopeApi').mockResolvedValue([])
  const updateSpy = vi.spyOn(usersApi, 'updateMyProfileApi').mockResolvedValue({
    id: 7,
    username: 'zhangsan',
    realName: '张三丰',
    roleId: 2,
    roleName: '销售主管',
    isActive: true,
    departmentId: 1,
    departmentName: '华南销售部',
    phone: '13900139000',
    email: 'zs@example.com',
    jobTitle: '高级经理',
    bio: '负责华南客户',
    hasAvatar: false,
    avatarUpdatedAt: null,
    createdAt: '2026-01-10',
  })

  try {
    const user = userEvent.setup()
    await act(async () => user.click(screen.getByRole('button', { name: /用户菜单/ })))
    await act(async () => user.click(screen.getByRole('menuitem', { name: '我的信息' })))
    await act(async () => new Promise(resolve => setTimeout(resolve, 25)))

    const dialog = screen.getByRole('dialog', { name: '个人资料' })
    await act(async () => {
      await user.click(within(dialog).getByRole('button', { name: /编辑资料/ }))
    })
    const nameInput = within(dialog).getByLabelText(/真实姓名/)
    const jobInput = within(dialog).getByLabelText(/岗位 \/ 职务/)
    await act(async () => {
      await user.clear(nameInput)
      await user.type(nameInput, '张三丰')
      await user.clear(jobInput)
      await user.type(jobInput, '高级经理')
    })
    await act(async () => {
      await user.click(within(dialog).getByRole('button', { name: '保存修改' }))
    })
    await act(async () => new Promise(resolve => setTimeout(resolve, 25)))

    expect(updateSpy).toHaveBeenCalledWith({
      realName: '张三丰',
      phone: '13800138000',
      email: 'zs@example.com',
      jobTitle: '高级经理',
      bio: '负责华南客户',
    }, expect.objectContaining({
      _authSessionGeneration: useAuthStore.getState().sessionGeneration, _apiBaseRevision: expect.any(Number),
      _operatorAccessRevision: expect.any(Number), _erpApiFallbackTried: true,
    }))
    expect(useAuthStore.getState().user?.realName).toBe('张三丰')
  } finally {
    detailSpy.mockRestore()
    scopeSpy.mockRestore()
    updateSpy.mockRestore()
    await act(async () => {
      useAuthStore.setState({ token: null, user: null })
    })
  }
})

test('个人资料弹窗未保存时点击取消编辑会弹出放弃确认，移除头像也需二次确认', async () => {
  await act(async () => {
    useAuthStore.setState({
      token: 'tok',
      user: {
        id: 8,
        username: 'lisi',
        realName: '李四',
        roleId: 2,
        roleName: '库管',
        permissions: [],
        hasAvatar: true,
        avatarUpdatedAt: '2026-12-04 02:00:00',
      },
    })
  })
  const detailSpy = vi.spyOn(usersApi, 'getMyInfoApi').mockResolvedValue({
    id: 8,
    username: 'lisi',
    realName: '李四',
    roleId: 2,
    roleName: '库管',
    isActive: true,
    departmentId: 1,
    departmentName: '仓储部',
    phone: '',
    email: '',
    jobTitle: '主管',
    bio: '',
    hasAvatar: true,
    avatarUpdatedAt: '2026-12-04 02:00:00',
    createdAt: '2026-01-10',
  })
  const scopeSpy = vi.spyOn(usersApi, 'getMyWarehouseScopeApi').mockResolvedValue([])
  const removeSpy = vi.spyOn(usersApi, 'removeMyAvatarApi').mockResolvedValue({ hasAvatar: false, avatarUpdatedAt: null })

  try {
    const user = userEvent.setup()
    await act(async () => user.click(screen.getByRole('button', { name: /用户菜单/ })))
    await act(async () => user.click(screen.getByRole('menuitem', { name: '我的信息' })))
    await act(async () => new Promise(resolve => setTimeout(resolve, 25)))

    const dialog = screen.getByRole('dialog', { name: '个人资料' })
    await act(async () => user.click(within(dialog).getByRole('button', { name: /移除头像/ })))
    expect(removeSpy).not.toHaveBeenCalled()
    await act(async () => user.click(screen.getByRole('button', { name: '确认移除' })))
    await act(async () => new Promise(resolve => setTimeout(resolve, 25)))
    expect(removeSpy).toHaveBeenCalledTimes(1)

    await act(async () => user.click(within(dialog).getByRole('button', { name: /编辑资料/ })))
    await act(async () => user.type(within(dialog).getByLabelText(/岗位 \/ 职务/), '新抬头'))
    expect(dialog.textContent).toContain('未保存')
    await act(async () => user.click(within(dialog).getByRole('button', { name: '取消编辑' })))
    expect(screen.getByRole('dialog', { name: '放弃未保存的资料修改？' })).toBeTruthy()
    await act(async () => user.click(screen.getByRole('button', { name: '放弃修改' })))
    expect(within(dialog).queryByRole('button', { name: '保存修改' })).toBeNull()
  } finally {
    detailSpy.mockRestore()
    scopeSpy.mockRestore()
    removeSpy.mockRestore()
    await act(async () => {
      useAuthStore.setState({ token: null, user: null })
    })
  }
})

test('全员可通过用户菜单打开「版本与更新」弹窗查看当前版本与检查更新', async () => {
  const user = userEvent.setup()
  const trigger = screen.getByRole('button', { name: /用户菜单/ })
  await act(async () => user.click(trigger))
  const versionItem = within(screen.getByRole('menu')).getByRole('menuitem', { name: '版本与更新' })
  await act(async () => user.click(versionItem))
  const dialog = screen.getByRole('dialog', { name: '版本与更新' })
  expect(dialog.textContent).toContain('当前版本')
  expect(dialog.textContent).toContain('最新版本')
  await press(user, '{Escape}')
  expect(screen.queryByRole('dialog')).toBeNull()
})

const personal = {
  id: 61, username: 'sample', realName: '演示员', roleId: 2, roleName: '库管', isActive: true,
  departmentId: null, departmentName: null, phone: '', email: '', jobTitle: '', bio: '',
  hasAvatar: false, avatarUpdatedAt: null, createdAt: null,
}
const sampleWarehouses = [
  { warehouseId: 1, warehouseName: '五金一仓', isActive: true, deleted: false },
  { warehouseId: 2, warehouseName: '展厅仓', isActive: false, deleted: false },
  { warehouseId: 3, warehouseName: '已删除仓库（编号 3）', isActive: false, deleted: true },
]

async function openPersonal() {
  const u = userEvent.setup()
  await act(async () => u.click(screen.getByRole('button', { name: /用户菜单/ })))
  await act(async () => u.click(screen.getByRole('menuitem', { name: '我的信息' })))
  await act(async () => new Promise(resolve => setTimeout(resolve, 20)))
  return screen.getByRole('dialog', { name: '个人资料' })
}

function loginPersonal() {
  vi.spyOn(usersApi, 'getMyInfoApi').mockResolvedValue(personal)
  act(() => useAuthStore.getState().login('synthetic', null, personal))
}

test('本人仓库范围区分停用和已删除，保留原仓库编号提示', async () => {
  loginPersonal()
  const read = vi.spyOn(usersApi, 'getMyWarehouseScopeApi').mockResolvedValue(sampleWarehouses)
  const dialog = await openPersonal()
  expect(dialog.textContent).toContain('五金一仓')
  expect(dialog.textContent).toContain('展厅仓（已停用）')
  expect(dialog.textContent).toContain('已删除仓库（编号 3）')
  expect(dialog.textContent).not.toContain('不限仓库')
  expect(read).toHaveBeenCalledWith(61, expect.objectContaining({
    signal: expect.any(AbortSignal), _authSessionGeneration: useAuthStore.getState().sessionGeneration,
    _apiBaseRevision: expect.any(Number), _operatorAccessRevision: expect.any(Number), _erpApiFallbackTried: true,
  }))
})

test('已打开过的个人信息重新读取时不得沿用不限仓，失败可重试', async () => {
  loginPersonal()
  let reject!: (error: Error) => void
  const read = vi.spyOn(usersApi, 'getMyWarehouseScopeApi').mockResolvedValueOnce([])
    .mockImplementationOnce(() => new Promise((_, fail) => { reject = fail }))
    .mockResolvedValue(sampleWarehouses)
  const first = await openPersonal()
  expect(first.textContent).toContain('不限仓库')
  await press(userEvent.setup(), '{Escape}')
  expect(screen.queryByRole('dialog')).toBeNull()
  const current = await openPersonal()
  expect(read).toHaveBeenCalledTimes(2)
  expect(current.textContent).not.toContain('不限仓库')
  await act(async () => {
    reject(new Error('加载中断'))
    await new Promise(resolve => setTimeout(resolve, 20))
  })
  expect(current.textContent).toContain('仓库权限加载失败')
  await act(async () => within(current).getByRole('button', { name: /重试/ }).click())
  await act(async () => new Promise(resolve => setTimeout(resolve, 20)))
  expect(current.textContent).toContain('五金一仓')
  expect(current.textContent).not.toContain('不限仓库')
})

test('断网重查期间不沿用之前的不限仓', async () => {
  loginPersonal()
  vi.spyOn(usersApi, 'getMyWarehouseScopeApi').mockResolvedValueOnce([]).mockResolvedValue(sampleWarehouses)
  const dialog = await openPersonal()
  expect(dialog.textContent).toContain('不限仓库')
  try {
    await act(async () => {
      onlineManager.setOnline(false)
      void queryClient.invalidateQueries({ queryKey: ['my-warehouses'] })
      await new Promise(resolve => setTimeout(resolve, 20))
    })
    expect(dialog.textContent).not.toContain('不限仓库')
    expect(dialog.textContent).toContain('等待网络恢复')
  } finally {
    await act(async () => {
      onlineManager.setOnline(true)
      await new Promise(resolve => setTimeout(resolve, 20))
    })
  }
  expect(dialog.textContent).toContain('展厅仓')
})

async function editProfileDraft() {
  loginPersonal()
  vi.spyOn(usersApi, 'getMyWarehouseScopeApi').mockResolvedValue(sampleWarehouses)
  const dialog = await openPersonal()
  await act(async () => within(dialog).getByRole('button', { name: '编辑资料' }).click())
  const input = within(dialog).getByLabelText(/岗位 \/ 职务/)
  await act(async () => userEvent.setup().type(input, '新岗位'))
  return dialog
}

test.each(['再次登录', '切换账号', '权限变更', '服务器切换'])('个人资料草稿不跨越%s', async reason => {
  const origin = getApiClientBaseURL()
  try {
    const dialog = await editProfileDraft()
    expect(dialog.textContent).toContain('未保存')
    await act(async () => {
      const auth = useAuthStore.getState()
      if (reason === '服务器切换') {
        setApiClientBaseURL('/another/api')
        setApiClientBaseURL(origin)
      } else if (reason === '权限变更') {
        auth.updateUser({ permissions: ['inventory.view'] })
        auth.updateUser({ permissions: undefined })
      } else {
        auth.login('next-synthetic-session', null, reason === '切换账号' ? { ...personal, id: 81 } : personal)
      }
    })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByDisplayValue('新岗位')).toBeNull()
  } finally {
    act(() => setApiClientBaseURL(origin))
  }
})

test('旧会话迟到的保存回执不修改当前账号资料和缓存', async () => {
  let complete!: (value: usersApi.MyInfo) => void
  vi.spyOn(usersApi, 'updateMyProfileApi').mockImplementation(() => new Promise(resolve => { complete = resolve }))
  const dialog = await editProfileDraft()
  await act(async () => within(dialog).getByRole('button', { name: '保存修改' }).click())
  const next = { ...personal, realName: '新账号', id: 81 }
  await act(async () => useAuthStore.getState().login('synthetic-next', null, next))
  await act(async () => complete({ ...personal, realName: '上一账号的名字', jobTitle: '新岗位' }))
  expect(useAuthStore.getState().user?.realName).toBe('新账号')
  expect(queryClient.getQueriesData({ queryKey: ['my-info'] }).some(([, data]) =>
    (data as usersApi.MyInfo | undefined)?.realName === '上一账号的名字')).toBe(false)
})

test.each([
  null, { ...personal, id: 90 }, { ...personal, phone: undefined }, { ...personal, isActive: false },
])('没有读到完整的当前本人资料时，不得以默认空字段转入编辑 %#', async data => {
  loginPersonal()
  vi.spyOn(usersApi, 'getMyInfoApi').mockResolvedValue(data as usersApi.MyInfo | null)
  vi.spyOn(usersApi, 'getMyWarehouseScopeApi').mockResolvedValue(sampleWarehouses)
  const dialog = await openPersonal()
  expect(dialog.textContent).toContain('个人资料加载失败')
  expect((within(dialog).getByRole('button', { name: '编辑资料' }) as HTMLButtonElement).disabled).toBe(true)
  expect(dialog.textContent).toContain('展厅仓')
})

test('断网时不排队保存旧资料，重连不会自动提交', async () => {
  const save = vi.spyOn(usersApi, 'updateMyProfileApi').mockResolvedValue({ ...personal, jobTitle: '新岗位' })
  const dialog = await editProfileDraft()
  try {
    await act(async () => {
      onlineManager.setOnline(false)
      within(dialog).getByRole('button', { name: '保存修改' }).click()
    })
  } finally {
    await act(async () => {
      onlineManager.setOnline(true)
      await new Promise(resolve => setTimeout(resolve, 20))
    })
  }
  expect(save).not.toHaveBeenCalled()
  expect(dialog.textContent).toContain('未保存')
})

test.each(['重查时资料变化', '保存回执不一致'])('编辑期间%s，保留输入并停止覆盖', async reason => {
  const saved = { ...personal, phone: '12345' }
  const save = vi.spyOn(usersApi, 'updateMyProfileApi').mockResolvedValue(saved)
  const dialog = await editProfileDraft()
  if (reason === '重查时资料变化') {
    vi.mocked(usersApi.getMyInfoApi).mockResolvedValue(saved)
    await act(async () => { await queryClient.invalidateQueries({ queryKey: ['my-info'] }) })
  } else {
    await act(async () => within(dialog).getByRole('button', { name: '保存修改' }).click())
  }
  await act(async () => new Promise(resolve => setTimeout(resolve, 20)))
  expect(dialog.textContent).toContain('已保留输入')
  expect(within(dialog).getByDisplayValue('新岗位')).toBeTruthy()
  expect((within(dialog).getByRole('button', { name: '保存修改' }) as HTMLButtonElement).disabled).toBe(true)
  expect(save).toHaveBeenCalledTimes(reason === '重查时资料变化' ? 0 : 1)
})

test('资料保存完整匹配才结束编辑，回执不带入角色或权限', async () => {
  const saved = { ...personal, permissions: ['user.update'], jobTitle: '新岗位' }
  vi.spyOn(usersApi, 'updateMyProfileApi').mockResolvedValue(saved)
  const dialog = await editProfileDraft()
  await act(async () => within(dialog).getByRole('button', { name: '保存修改' }).click())
  await act(async () => new Promise(resolve => setTimeout(resolve, 20)))
  expect(dialog.textContent).not.toContain('未保存')
  expect(within(dialog).getByRole('button', { name: '编辑资料' })).toBeTruthy()
  expect(dialog.textContent).toContain('新岗位')
  expect(useAuthStore.getState().user?.permissions).toBeUndefined()
})

test('个人资料只展示一次身份、部门与岗位，保留完整账号信息和仓库授权', async () => {
  loginPersonal()
  vi.mocked(usersApi.getMyInfoApi).mockResolvedValue({
    ...personal, jobTitle: '收货班长', departmentName: '物流组', createdAt: '2026-06-01',
  })
  vi.spyOn(usersApi, 'getMyWarehouseScopeApi').mockResolvedValue(sampleWarehouses)
  const dialog = await openPersonal()
  for (const value of ['演示员', 'sample', '库管', '物流组', '收货班长', '2026-06-01', '展厅仓']) {
    expect(dialog.textContent!.split(value)).toHaveLength(2)
  }
})

test('资料尚未读全时，不将缺失字段标为未填写', async () => {
  loginPersonal()
  vi.mocked(usersApi.getMyInfoApi).mockResolvedValue(null)
  vi.spyOn(usersApi, 'getMyWarehouseScopeApi').mockResolvedValue(sampleWarehouses)
  const dialog = await openPersonal()
  expect(dialog.textContent).toContain('个人资料加载失败')
  expect(dialog.textContent).not.toContain('未填写')
  expect(dialog.textContent).toContain('五金一仓')
})
