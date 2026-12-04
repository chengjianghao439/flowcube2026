// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { screen, within } from '@testing-library/dom'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, useNavigate, type NavigateFunction } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import UserMenu from './UserMenu'
import { useAuthStore } from '@/store/authStore'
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
  return <UserMenu />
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
    })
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
