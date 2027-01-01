// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { getByRole } from '@testing-library/dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { DashboardLayout } from '@/types/dashboard'
import { PERMISSIONS } from '@/lib/permission-codes'
import { BoardSalesActions } from '@/components/dashboard/widgets/OperationalWidgets'
import DashboardPage from './index'
import userEvent from '@testing-library/user-event'
import { TabPathContext } from '@/components/layout/TabPathContext'
import { useDirtyGuardStore } from '@/store/dirtyGuardStore'

const state = vi.hoisted(() => ({ saved: { widgets: [] } as DashboardLayout, save: vi.fn(), permissions: null as Set<string> | null }))
const stock = vi.hoisted(() => ({ value: {} as Record<string, unknown> }))
vi.mock('@/hooks/useDashboard', () => ({
  useDashboardLayout: () => ({ data: state.saved, isLoading: false }),
  useSaveDashboardLayout: () => ({ mutateAsync: state.save, isPending: false }),
  useLowStock: () => stock.value,
  useDashboardSummary: () => ({ data: { pendingPurchaseOrders: 3 }, isLoading: false }),
}))
vi.mock('@/hooks/usePermission', () => ({ usePermission: () => ({ roleId: state.permissions === null ? 1 : 5, can: (permission: string | readonly string[]) => {
  const { permissions } = state
  return permissions === null || (typeof permission === 'string' ? permissions.has(permission) : permission.some(p => permissions.has(p)))
} }) }))
vi.mock('@/components/dashboard/registry', async importOriginal => {
  const original = await importOriginal<typeof import('@/components/dashboard/registry')>()
  return { ...original, WIDGET_MAP: Object.fromEntries(Object.entries(original.WIDGET_MAP).map(([id, def]) => [id, { ...def, Component: () => <span>{def.title}</span> }])) }
})

let host: HTMLDivElement, root: Root
const ids = () => [...host.querySelectorAll('[data-widget-id]')].map(el => el.getAttribute('data-widget-id'))
async function click(text: string) {
  const button = [...host.querySelectorAll('button')].find(el => el.textContent?.trim() === text)!
  expect(button).toBeTruthy()
  await act(async () => button.click())
}
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  state.save.mockReset().mockImplementation(async (layout: DashboardLayout) => { state.saved = structuredClone(layout); return state.saved })
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
})
afterEach(() => { act(() => root.unmount()); host.remove(); state.permissions = null; stock.value = {}; vi.unstubAllGlobals() })

test('采购权限能查看待处理采购，销售卡片仅对有销售查看权限的岗位显示', async () => {
  state.saved = { widgets: ['kpi-pending-sale', 'kpi-pending-purchase'].map(id => ({ id, visible: true, w: 1 })) }
  state.permissions = new Set([PERMISSIONS.DASHBOARD_VIEW, PERMISSIONS.PURCHASE_ORDER_VIEW])
  const draw = () => act(async () => root.render(<MemoryRouter><DashboardPage /></MemoryRouter>))
  await draw()
  expect(ids()).toEqual(['kpi-pending-purchase'])
  state.permissions.add(PERMISSIONS.SALE_ORDER_VIEW)
  await draw()
  expect(ids()).toEqual(['kpi-pending-sale', 'kpi-pending-purchase'])
})

test('仅可查看采购的账号打开业务待办即可看到采购内容', async () => {
  state.permissions = new Set([PERMISSIONS.DASHBOARD_VIEW, PERMISSIONS.PURCHASE_ORDER_VIEW])
  await act(async () => root.render(<MemoryRouter><BoardSalesActions /></MemoryRouter>))
  expect(getByRole(host, 'heading', { name: '今天要推进的业务', level: 2 })).toBeTruthy()
  expect(host.textContent).toContain('待处理采购')
  expect(host.textContent).not.toContain('销售查看权限')
  expect(host.textContent).not.toContain('状态总览')
})

test('保存的跨分区顺序及指标/业务卡交错顺序在展示页原样生效', async () => {
  const order = ['system-version', 'board-workbench', 'kpi-pending-sale', 'fun-year', 'chart-sale-trend']
  state.saved = { widgets: order.map(id => ({ id, visible: true, w: id === 'system-version' ? 4 : 2 })) }
  await act(async () => root.render(<MemoryRouter initialEntries={['/dashboard']}><DashboardPage /></MemoryRouter>))
  expect(ids()).toEqual(order)
  expect(host.querySelector('[data-widget-id="system-version"]')?.className).toContain('lg:col-span-4')
})

test('已有旧卡仍可调整，组件库只提供合并版，取消不会覆盖之前的自定义或空布局', async () => {
  state.permissions = new Set([PERMISSIONS.DASHBOARD_VIEW, PERMISSIONS.PAYMENT_VIEW])
  state.saved = { widgets: [{ id: 'kpi-receivable', visible: true, w: 3 }] }
  await drawDashboard()
  await click('编辑仪表盘')
  const library = [...host.querySelectorAll('button')].find(el => el.textContent?.includes('组件库'))!
  await act(async () => library.click())
  expect(host.textContent).not.toContain('电子木鱼')
  expect(host.textContent).not.toContain('今日运势')
  const combined = [...host.querySelectorAll('button')].find(el => el.textContent?.startsWith('应收跟进'))!
  await act(async () => combined.click())
  expect(ids()).toEqual(['chart-receivable-due'])
  expect(host.querySelector('[data-widget-id]')?.className).toContain('lg:col-span-3')
  await click('取消')
  expect(ids()).toEqual(['kpi-receivable'])
  await click('编辑仪表盘')
  await click('载入推荐')
  expect(ids()).toEqual(['chart-receivable-due', 'list-pay-top'])
  await click('取消')
  expect(ids()).toEqual(['kpi-receivable'])
  expect(state.save).not.toHaveBeenCalled()
})

test('按可见卡片实际高度收放，切换编辑后重新测量，不改保存顺序和宽度', async () => {
  const watch = vi.fn()
  const stop = vi.fn()
  let measure!: (target: Element, height: number) => void
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: ResizeObserverCallback) {
      measure = (target, blockSize) => callback([{ target, borderBoxSize: [{ blockSize }] } as unknown as ResizeObserverEntry], this)
    }
    observe = watch
    unobserve = vi.fn()
    disconnect = stop
  })
  try {
    const order = ['fun-todo', 'chart-sale-trend', 'kpi-total-value', 'board-alerts']
    state.saved = { widgets: order.map(id => ({ id, visible: true, w: 2 })) }
    await drawDashboard()
    const cards = Array.from(host.querySelectorAll<HTMLElement>('[data-widget-id]'))
    expect(cards.map(c => c.style.height)).toEqual(['', '', '', ''])
    expect(watch.mock.calls.map(([c]) => c)).toEqual(cards)
    const span = (card: HTMLElement) => Number(card.style.getPropertyValue('--dashboard-span'))
    measure(cards[0], 125.5)
    measure(cards[1], 300)
    expect(span(cards[0])).toBeGreaterThan(0)
    expect(span(cards[0])).toBeLessThan(span(cards[1]))
    measure(cards[0], 360)
    expect(span(cards[0])).toBeGreaterThan(span(cards[1]))
    measure(cards[0], 80)
    expect(span(cards[0])).toBeLessThan(span(cards[1]))
    expect(ids()).toEqual(order)
    await click('编辑仪表盘')
    expect(stop).toHaveBeenCalled()
    const editor = host.querySelector<HTMLElement>('.desktop-widget-editor')!
    expect(editor.dataset.widgetWidth).toBe('2')
    measure(editor, 160)
    expect(span(editor)).toBeGreaterThan(0)
    expect(isDirty()).toBe(false)
    expect(state.save).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllGlobals()
  }
})

test('编辑时按名称和用途筛选可添加的小组件，不改动布局，退出后重置搜索', async () => {
  state.saved = { widgets: [] }
  state.permissions = new Set([PERMISSIONS.DASHBOARD_VIEW, PERMISSIONS.PURCHASE_ORDER_VIEW])
  await drawDashboard()
  const user = userEvent.setup()
  const showLibrary = async () => {
    await click('编辑仪表盘')
    await act(async () => getByRole(host, 'button', { name: /组件库/ }).click())
    return getByRole(host, 'searchbox', { name: '搜索小组件' }) as HTMLInputElement
  }
  const search = await showLibrary()
  await act(async () => user.type(search, '预计日期'))
  expect(host.textContent).toContain('到货看板')
  expect(host.textContent).not.toContain('待办便签')
  await act(async () => user.clear(search))
  await act(async () => user.type(search, '到货看板'))
  expect(host.textContent).toContain('到货看板')
  await act(async () => user.clear(search))
  await act(async () => user.type(search, '月度销售趋势'))
  expect(host.textContent).not.toContain('月度销售趋势')
  expect(host.textContent).toContain('没有匹配的小组件')
  expect(isDirty()).toBe(false)
  await click('取消')
  expect((await showLibrary()).value).toBe('')
  expect(host.textContent).toContain('待办便签')
  expect(state.save).not.toHaveBeenCalled()
})

test('系统版本从末尾拖到开头，保存及重新挂载后均保持第一张', async () => {
  state.saved = { widgets: ['kpi-pending-sale', 'board-workbench', 'system-version'].map(id => ({ id, visible: true, w: 2 })) }
  await act(async () => root.render(<MemoryRouter initialEntries={['/dashboard']}><DashboardPage /></MemoryRouter>))
  await click('编辑仪表盘')
  act(() => host.querySelector('[data-widget-id="system-version"]')!.dispatchEvent(new Event('dragstart', { bubbles: true })))
  act(() => host.querySelector('[data-widget-id="kpi-pending-sale"]')!.dispatchEvent(new Event('dragenter', { bubbles: true })))
  act(() => host.querySelector('[data-widget-id="system-version"]')!.dispatchEvent(new Event('dragend', { bubbles: true })))
  expect(ids()[0]).toBe('system-version')
  await click('保存')
  expect(state.save).toHaveBeenCalledTimes(1)
  expect(state.saved.widgets[0].id).toBe('system-version')
  expect(ids()[0]).toBe('system-version')
  await act(async () => root.render(<MemoryRouter initialEntries={['/dashboard']}><DashboardPage key="reopened" /></MemoryRouter>))
  expect(ids()[0]).toBe('system-version')
})

test('用户空布局保持空；主动载入推荐只是预览，原保存才写', async () => {
  state.saved = { widgets: [] }
  await act(async () => root.render(<MemoryRouter><DashboardPage /></MemoryRouter>))
  expect(ids()).toEqual([]); expect(state.save).not.toHaveBeenCalled()
  await click('编辑仪表盘'); await click('载入推荐')
  expect(ids()[0]).toBe('board-workbench'); expect(state.save).not.toHaveBeenCalled()
  await click('保存'); expect(state.save).toHaveBeenCalledOnce()
})
function drawDashboard() {
  return act(async () => root.render(<MemoryRouter><TabPathContext.Provider value="/dashboard"><DashboardPage /></TabPathContext.Provider></MemoryRouter>))
}
const isDirty = () => useDirtyGuardStore.getState().isTabDirty('/dashboard')

test('预览仅展示有权限的卡片，可以返回原布局，查看本身没有草稿', async () => {
  state.saved = { widgets: [{ id: 'system-version', visible: true, w: 2 }] }
  state.permissions = new Set([PERMISSIONS.DASHBOARD_VIEW])
  await drawDashboard()
  expect(ids()).toEqual(['system-version'])
  await click('预览全部卡片')
  expect(host.textContent).toContain('布局预览')
  expect(host.querySelector('[draggable="true"]')).toBeNull()
  expect(isDirty()).toBe(false)
  expect(ids()).not.toContain('kpi-pending-sale')
  expect(ids().length).toBeGreaterThan(1)
  await click('返回原布局')
  expect(ids()).toEqual(['system-version'])
  expect(state.save).not.toHaveBeenCalled()
  expect(isDirty()).toBe(false)
})

test('可以从卡片预览明确进入编辑，取消恢复原布局', async () => {
  state.saved = { widgets: [{ id: 'system-version', visible: true, w: 2 }] }
  await drawDashboard()
  await click('预览全部卡片')
  const previewIds = ids()
  await click('编辑此布局')
  expect(ids()).toEqual(previewIds)
  expect(isDirty()).toBe(true)
  expect(host.querySelector('[draggable="true"]')).not.toBeNull()
  await click('取消')
  expect(ids()).toEqual(['system-version'])
  expect(isDirty()).toBe(false)
  expect(state.save).not.toHaveBeenCalled()
})

test('键盘可将卡片上移，焦点与排序播报仍对应该卡片并可保存顺序', async () => {
  state.saved = { widgets: ['kpi-pending-sale', 'board-workbench', 'system-version'].map(id => ({ id, visible: true, w: 2 })) }
  await drawDashboard()
  await click('编辑仪表盘')
  expect(isDirty()).toBe(false)
  const user = userEvent.setup()
  const move = () => host.querySelector<HTMLButtonElement>('[aria-label="上移系统版本"]')!
  expect(move()).toBeTruthy()
  move().focus()
  await act(async () => { await user.keyboard('{Enter}') })
  expect(ids()).toEqual(['kpi-pending-sale', 'system-version', 'board-workbench'])
  expect(document.activeElement).toBe(move())
  expect(host.querySelector('[role="status"].sr-only')?.textContent).toContain('系统版本已移到第 2 位')
  expect(isDirty()).toBe(true)
  await act(async () => { await user.keyboard('{Enter}') })
  expect(ids()[0]).toBe('system-version')
  expect(move().disabled).toBe(true)
  expect(document.activeElement).toBe(host.querySelector('[aria-label="下移系统版本"]'))
  await click('保存')
  expect(state.saved.widgets.filter(widget => widget.visible).map(widget => widget.id)).toEqual(ids())
  expect(isDirty()).toBe(false)
})

function installNotices(authorization: NotificationPermission, permission?: () => Promise<NotificationPermission>) {
  const messages: string[] = []
  class FakeNotice {
    static permission = authorization
    static requestPermission = permission
    constructor(_title: string, options: NotificationOptions) { messages.push(options.body ?? '') }
  }
  vi.stubGlobal('Notification', FakeNotice)
  return messages
}

const riskPage = {
  list: Array.from({ length: 20 }, (_, i) => ({ id: 1, warehouseId: i + 1 })),
  pagination: { page: 1, pageSize: 20, total: 25 },
}

test('低库存通知按商品和仓库计项，使用完整数量，仅在可见有效数据上通知一次', async () => {
  const messages = installNotices('granted')
  const render = () => act(async () => root.render(<MemoryRouter initialEntries={['/dashboard']}><DashboardPage /></MemoryRouter>))
  for (const flag of ['isFetching', 'isPaused', 'error']) {
    stock.value = { data: riskPage, [flag]: true }
    await render()
    expect(messages).toEqual([])
  }
  stock.value = { data: riskPage }
  await render()
  await render()
  expect(messages).toHaveLength(1)
  expect(messages[0]).toContain('25 项')
  expect(messages[0]).toContain('仓库')
  expect(messages[0]).not.toContain('种商品')
})

test('切换账号或离开仪表盘后，刚完成授权也不弹出上一个范围的数量', async () => {
  const { useAuthStore } = await import('@/store/authStore')
  const generation = useAuthStore.getState().sessionGeneration
  const requests: Array<(value: NotificationPermission) => void> = []
  const messages = installNotices('default', () => new Promise(resolve => requests.push(resolve)))
  stock.value = { data: riskPage }
  try {
    const draw = (key: string) => act(async () => root.render(<MemoryRouter key={key} initialEntries={['/dashboard']}><DashboardPage /></MemoryRouter>))
    await draw('first')
    expect(requests).toHaveLength(1)
    await act(async () => {
      useAuthStore.setState({ sessionGeneration: generation + 1 })
      requests[0]('granted')
    })
    expect(messages).toEqual([])
    await draw('second')
    expect(requests).toHaveLength(2)
    await act(async () => root.render(null))
    await act(async () => requests[1]('granted'))
    expect(messages).toEqual([])
  } finally {
    useAuthStore.setState({ sessionGeneration: generation })
  }
})
