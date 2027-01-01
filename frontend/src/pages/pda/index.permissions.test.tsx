// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import PdaWorkbench from './index'

const state = vi.hoisted(() => ({
  user: { id: 9, username: 'worker', realName: '小李', roleId: 37, roleName: '仓库作业员', permissions: ['pda.warehouse.execute', 'warehouse.task.pick'] },
  todoCounts: {} as Record<string, number>,
  todoError: false, retryCounts: vi.fn(),
}))

vi.mock('@/store/authStore', () => ({ useAuthStore: (select: (value: { user: typeof state.user }) => unknown) => select(state) }))
vi.mock('@/hooks/usePdaTodoCounts', () => ({ usePdaTodoCounts: () => ({ data: state.todoCounts, isError: state.todoError, refetch: state.retryCounts }) }))
vi.mock('@/hooks/usePdaSplitRecovery', () => ({ usePdaSplitRecovery: () => ({ records: [] }) }))
vi.mock('@/lib/pdaSplitRecovery', () => ({ splitEndpoint: () => '/api' }))
vi.mock('@/lib/pdaDeviceBinding', () => ({
  getDeviceCredential: () => ({ deviceCode: 'PDA-TEST' }),
  getDeviceBindingGeneration: () => 0,
  getDeviceSession: () => ({ token: 'test', warehouseId: 1, warehouseName: '预览主仓' }),
}))
vi.mock('@/lib/authSession', () => ({ performSessionLogout: vi.fn() }))
vi.mock('@/components/shared/SystemBrand', () => ({ default: () => <span>极序 Flow</span> }))

let host: HTMLDivElement
let root: ReturnType<typeof createRoot>
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  window.localStorage.clear()
  state.todoCounts = {}
  state.todoError = false
  state.retryCounts.mockReset()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
})

test('工作台只显示路由真正允许进入的作业，并展示当前岗位名称', async () => {
  await act(async () => root.render(<MemoryRouter><PdaWorkbench /></MemoryRouter>))
  expect(host.textContent).not.toContain('扫码拣货')
  expect(host.textContent).toContain('仓库作业员')
  expect(host.textContent).not.toContain('拣货员')
})

test.each([
  ['preset_warehouse_operator', '扫码拣货', '分拣入格', '装箱进度', '打包装箱'],
  ['preset_warehouse_reviewer', '拣货进度', '复核确认', '打包装箱', '扫码拣货'],
])('工作台根据 %s 实际岗位区分作业与只读进度', async (roleCode, picking, sorting, packing, forbidden) => {
  const prev = state.user
  const user = {
    ...prev, roleCode,
    permissions: ['pda.warehouse.execute', 'warehouse.task.view', 'sorting.bin.view', 'warehouse.task.pick',
      'warehouse.task.check', 'warehouse.task.pack', ...(roleCode === 'preset_warehouse_operator' ? ['warehouse.task.sort'] : [])],
  }
  state.user = user
  try {
    await act(async () => root.render(<MemoryRouter><PdaWorkbench /></MemoryRouter>))
    const outbound = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes('出库作业'))
    await act(async () => outbound!.click())
    for (const label of [picking, sorting, packing]) expect(host.textContent).toContain(label)
    expect(host.textContent).not.toContain(forbidden)
  } finally {
    state.user = prev
  }
})

test('系统设置收纳在「特殊与系统」分类中，工作台外部不再重复展示明暗切换、检查更新、换班退出与已绑定设备条', async () => {
  await act(async () => root.render(<MemoryRouter><PdaWorkbench /></MemoryRouter>))
  const headerBar = host.querySelector('.border-b.border-border.bg-card')
  expect(headerBar?.textContent).not.toContain('设置')
  expect(headerBar?.textContent).not.toContain('换班/退出')
  expect(headerBar?.textContent).not.toContain('检查更新')
  expect(host.textContent).not.toContain('设备绑定：PDA-TEST')
  expect(headerBar?.textContent).toContain('预览主仓')
  expect(host.querySelector('button[aria-label*="深色模式"], button[aria-label*="浅色模式"]')).toBeNull()

  const specialBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes('特殊与系统'))
  expect(specialBtn).toBeTruthy()
  await act(async () => { specialBtn?.click() })
  expect(host.textContent).toContain('系统设置')
})

test('系统管理员（roleId=1）在 PDA 拥有最大权限，默认展示常用作业与 4 大业务类；非库房岗位仍被拦截', async () => {
  const prev = state.user
  state.user = { id: 1, username: 'admin', realName: '系统管理员', roleId: 1, roleName: '系统管理员', permissions: [] }
  state.todoCounts = { inbound: 2, putaway: 3, stockcheck: 4, pendingConfirm: 1 }
  try {
    await act(async () => root.render(<MemoryRouter><PdaWorkbench /></MemoryRouter>))
    expect(host.textContent).not.toContain('未授予库房现场作业资格')
    const pinnedSection = host.querySelector('section[aria-label="常用作业"]')!
    // 已绑定且有待办时，常用作业显示角标，顶部不再重复提供作业入口。
    expect(host.textContent).not.toContain('待办任务')
    expect(host.textContent).toContain('查看待确认条码')
    expect(host.textContent).not.toContain('立即打印')
    const receiveButtons = Array.from(host.querySelectorAll('button:not([aria-expanded])'))
      .filter(button => button.textContent?.includes('采购收货'))
    expect(receiveButtons).toHaveLength(1)
    expect(pinnedSection.contains(receiveButtons[0])).toBe(true)
    expect(receiveButtons[0].textContent).toContain('2')
    expect(pinnedSection.textContent).toContain('扫码拣货')
    expect(pinnedSection.textContent).toContain('出库确认')
    expect(pinnedSection.textContent).not.toContain('期初核实')

    const groupSection = host.querySelector('section[aria-label="按业务分类"]')!
    expect(groupSection.textContent).toContain('入库作业')
    expect(groupSection.textContent).toContain('出库作业')
    expect(groupSection.textContent).toContain('库内作业')
    expect(groupSection.textContent).toContain('特殊与系统')
    // 入库作业汇总待办角标 = 2 + 3 = 5
    const inboundFolder = Array.from(groupSection.querySelectorAll('button')).find(b => b.textContent?.includes('入库作业'))!
    expect(inboundFolder.textContent).toContain('5')
  } finally {
    state.user = prev
  }

  state.user = { id: 12, username: 'sales', realName: '销售员', roleId: 6, roleName: '销售员', permissions: ['sale.order.view'] }
  try {
    await act(async () => root.render(<MemoryRouter><PdaWorkbench /></MemoryRouter>))
    expect(Array.from(host.querySelectorAll('p'), p => p.textContent)).toContain('未授予库房现场作业资格')
    expect(host.textContent).toContain('联系管理员授权')
    expect(host.textContent).not.toContain('采购收货')
    expect(host.textContent).not.toContain('扫码拣货')
    expect(host.textContent).not.toContain('出库确认')
  } finally {
    state.user = prev
  }
})

test('支持自定义移入/移出常用作业，按当前账号持久化并支持恢复默认', async () => {
  const prev = state.user
  state.user = { id: 1, username: 'admin', realName: '系统管理员', roleId: 1, roleName: '系统管理员', permissions: [] }
  try {
    await act(async () => root.render(<MemoryRouter><PdaWorkbench /></MemoryRouter>))
    const pinnedSection = () => host.querySelector('section[aria-label="常用作业"]')!
    expect(pinnedSection().textContent).not.toContain('库内移库')

    // 进入编辑常用 → 自动展开 4 大类，移入「库内移库」、移出「采购收货」
    const editBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent === '编辑常用')!
    await act(async () => { editBtn.click() })
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="移入常用 库内移库"]')!.click() })
    await act(async () => { pinnedSection().querySelector<HTMLButtonElement>('button[aria-label="从常用移出 采购收货"]')!.click() })
    const doneBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent === '完成')!
    await act(async () => { doneBtn.click() })

    expect(pinnedSection().textContent).toContain('库内移库')
    expect(pinnedSection().textContent).not.toContain('采购收货')

    // 重载工作台仍保留该账号自定义常用
    await act(async () => root.unmount())
    root = createRoot(host)
    await act(async () => root.render(<MemoryRouter><PdaWorkbench /></MemoryRouter>))
    expect(pinnedSection().textContent).toContain('库内移库')
    expect(pinnedSection().textContent).not.toContain('采购收货')

    // 换另一账号登录互不干扰，仍看默认常用
    state.user = { id: 2, username: 'admin2', realName: '晚班主管', roleId: 1, roleName: '系统管理员', permissions: [] }
    await act(async () => root.render(<MemoryRouter><PdaWorkbench /></MemoryRouter>))
    expect(pinnedSection().textContent).toContain('采购收货')
    expect(pinnedSection().textContent).not.toContain('库内移库')

    // 切回原账号点「恢复默认」→ 还原为默认 6 项
    state.user = { id: 1, username: 'admin', realName: '系统管理员', roleId: 1, roleName: '系统管理员', permissions: [] }
    await act(async () => root.render(<MemoryRouter><PdaWorkbench /></MemoryRouter>))
    await act(async () => { Array.from(host.querySelectorAll('button')).find(b => b.textContent === '编辑常用')!.click() })
    await act(async () => { Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes('恢复默认'))!.click() })
    await act(async () => { Array.from(host.querySelectorAll('button')).find(b => b.textContent === '完成')!.click() })
    expect(pinnedSection().textContent).toContain('采购收货')
    expect(pinnedSection().textContent).not.toContain('库内移库')
  } finally {
    state.user = prev
  }
})

test('查验员工作台的常用和分类入口都标明查看进度，实际获得授权时恢复对应作业名称', async () => {
  const prev = state.user
  const permissions = ['pda.warehouse.execute', 'inbound.order.view', 'warehouse.task.view', 'stockcheck.view',
    'stock.init.approve', 'return.order.view', 'transfer.order.view', 'warehouse.task.cancel_return.view',
    'warehouse.task.adjust.view']
  const render = () => act(async () => root.render(<MemoryRouter><PdaWorkbench /></MemoryRouter>))
  try {
    state.user = { ...prev, permissions }
    await render()
    const pinned = host.querySelector('section[aria-label="常用作业"]')!
    for (const title of ['收货进度', '上架进度', '拣货进度', '分拣复核进度', '装箱进度', '出库进度']) {
      expect(pinned.textContent).toContain(title)
    }
    const folders = Array.from(host.querySelectorAll<HTMLButtonElement>('button[aria-expanded="false"]'))
    const inbound = folders.find(item => item.textContent?.includes('入库作业'))!
    expect(inbound.textContent).not.toMatch(/收货进度|上架进度|销退进度|撤回进度/)
    await act(async () => { for (const button of folders) button.click() })
    expect(inbound.getAttribute('aria-expanded')).toBe('true')
    const actions = inbound.nextElementSibling!.querySelectorAll('button')
    expect(Array.from(actions, item => item.querySelector('p')?.textContent)).toEqual(['收货进度', '上架进度', '销退进度', '撤回进度'])
    for (const title of ['撤回进度', '退回进度', '改单进度', '盘点进度', '期初进度', '调拨进度', '销退进度', '采退进度']) {
      expect(host.textContent).toContain(title)
    }
    expect(host.textContent).not.toMatch(/扫码上架|出库确认|扫码盘点|期初核实/)
    state.user = { ...prev, permissions: [...permissions, 'inbound.putaway.execute', 'stockcheck.approve'] }
    await render()
    expect(pinned.textContent).toContain('扫码上架')
    expect(pinned.textContent).toContain('收货进度')
    expect(host.textContent).toContain('盘点审批')
  } finally { state.user = prev }
})

test('库存专员的工作台只开放盘点审批入口，不能用现场作业按钮', async () => {
  const prev = state.user
  state.user = { ...prev, roleName: '库存专员', permissions: ['stockcheck.view', 'stockcheck.approve', 'stockcheck.update', 'warehouse.task.view'] }
  try {
    await act(async () => root.render(<MemoryRouter><PdaWorkbench /></MemoryRouter>))
    expect(host.textContent).toContain('盘点审批')
    expect(host.textContent).not.toMatch(/扫码盘点|扫码拣货|采购收货|未授予库房现场作业资格/)
    state.user.permissions = ['stockcheck.view']
    await act(async () => root.render(<MemoryRouter><PdaWorkbench /></MemoryRouter>))
    expect(host.textContent).not.toContain('盘点审批')
  } finally { state.user = prev }
})

test('工作台计数刷新失败不展示上次的待办数，仍可进入作业并单独重试', async () => {
  const prev = state.user
  state.user = { ...prev, roleId: 1 }
  try {
    state.todoCounts = { picking: 71 }
    state.retryCounts.mockResolvedValue({ isSuccess: true })
    const pinned = () => host.querySelector('section[aria-label="常用作业"]')!.textContent
    const render = () => act(async () => root.render(<MemoryRouter><PdaWorkbench /></MemoryRouter>))
    await render()
    expect(pinned()).toContain('71')
    state.todoError = true
    await render()
    expect(pinned()).not.toContain('71')
    expect(host.textContent).toContain('常用作业')
    const retry = host.querySelector<HTMLButtonElement>('button[aria-label="重试读取待办数量"]')!
    await act(async () => retry.click())
    expect(state.retryCounts).toHaveBeenCalledTimes(1)
    state.todoError = false
    state.todoCounts = { picking: 25 }
    await render()
    expect(pinned()).toContain('25')
    expect(host.querySelector('button[aria-label="重试读取待办数量"]')).toBeNull()
  } finally { state.user = prev }
})
