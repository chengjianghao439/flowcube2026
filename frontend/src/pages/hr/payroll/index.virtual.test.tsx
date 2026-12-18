// @vitest-environment jsdom
// 使用真实页面、虚拟器和弹窗。请求仅返回合成的收集器结果，滚动几何由测试提供。
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import HrPayrollPage from './index'
import { SectionVisibilityContext } from '@/components/layout/SectionVisibilityContext'
import { useAuthStore } from '@/store/authStore'
import { useCompanyStore } from '@/store/companyStore'
import { PERMISSIONS as P } from '@/lib/permission-codes'
import * as api from '@/api/hr'

vi.mock('@/api/finance', () => ({ getActiveAccountsApi: vi.fn() }))
vi.mock('@/api/hr', () => ({
  getHrEmployeesApi: vi.fn(), getHrPayrollsApi: vi.fn(), getHrPayrollDetailApi: vi.fn(),
  getHrSocialRatesApi: vi.fn(), createHrEmployeeApi: vi.fn(), updateHrEmployeeApi: vi.fn(),
  upsertHrSocialRateApi: vi.fn(), createHrPayrollApi: vi.fn(), updateHrPayrollLineApi: vi.fn(),
  batchUpdateHrPayrollLinesApi: vi.fn(), calculateHrPayrollApi: vi.fn(), accrueHrPayrollApi: vi.fn(), payHrPayrollApi: vi.fn(),
}))
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() } }))

let host: HTMLDivElement, root: Root, cache: QueryClient
let count: number, lineCount: number
const name = (id: number) => id === 1 ? '合成长姓名'.repeat(12) : '合成员工' + id
const employee = (id: number): api.HrEmployee => ({
  id, empNo: 'E' + id, name: name(id), idCardNo: null, departmentId: 1, departmentName: '合成仓储部',
  hireDate: null, status: 1, isActive: true,
})
const payroll = (id: number): api.HrPayroll => ({
  id, period: String(2000 + Math.floor((id - 1) / 12)) + String((id - 1) % 12 + 1).padStart(2, '0'),
  payrollNo: 'PAY-' + id, status: 1, empCount: lineCount, totalGross: 0, totalSocialCompany: 0,
  totalTax: 0, totalNet: 0, createdAt: '2026-11-01',
})
function collected<T>(factory: (id: number) => T, filtered: boolean) {
  const total = filtered ? 1 : count
  const list = Array.from({ length: Math.min(total, 5000) }, (_, i) => factory(filtered ? count : i + 1))
  return { list, pagination: { page: 1, pageSize: list.length, total }, truncated: total > list.length }
}

const oldScrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo')
const oldScrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
let extraHeight = 0
const rights = [P.HR_PAYROLL_VIEW, P.HR_PAYROLL_MANAGE]
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.clearAllMocks()
  extraHeight = 0
  count = 150
  lineCount = 301
  useAuthStore.getState().login('test', null, {
    id: 11, username: 'fixture', roleId: 5, roleName: '财务', realName: '合成人员', permissions: rights,
  })
  useCompanyStore.setState({ companyId: 1 })
  vi.mocked(api.getHrEmployeesApi).mockImplementation(async p => collected(employee, !!p?.keyword))
  vi.mocked(api.getHrPayrollsApi).mockImplementation(async p => collected(payroll, !!p?.period))
  vi.mocked(api.getHrPayrollDetailApi).mockImplementation(async id => ({
    ...payroll(id),
    lines: Array.from({ length: lineCount }, (_, i) => ({
      id: 10001 + i, employeeId: i + 1, empNo: 'E' + (i + 1), employeeName: name(i + 1),
      grossEntered: i > 0, gross: i > 0 ? 900 : null, socialCompany: 10, socialPersonal: 5, tax: 1, net: 894,
    })),
  }))
  cache = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)

  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value(this: HTMLElement, arg: ScrollToOptions) {
    if (arg.top == null || arg.top === this.scrollTop) return
    this.scrollTop = arg.top
    queueMicrotask(() => this.dispatchEvent(new Event('scroll')))
  } })
  const height = (el: HTMLElement) => el.matches('[data-workspace-scroll]') ? 480
    : el.matches('[role="list"]') ? 288
    : el.matches('[role="listitem"]') ? (el.dataset.index === '0' ? 124 : 56 + extraHeight)
    : el.tagName === 'TR' ? 48 + extraHeight : 0
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(850)
  for (const property of ['offsetHeight', 'clientHeight'] as const) {
    vi.spyOn(HTMLElement.prototype, property, 'get').mockImplementation(function (this: HTMLElement) { return height(this) })
  }
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.matches('[data-workspace-scroll]') ? lineCount * 48 : parseFloat((this.firstElementChild as HTMLElement)?.style.height) || 0
  })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const workspace = this.closest<HTMLElement>('[data-workspace-scroll]')
    const top = this === workspace ? 0 : -(workspace?.scrollTop || 0)
    return new DOMRect(0, top, 850, height(this))
  })
})

afterEach(async () => {
  await act(async () => root.unmount())
  cache.clear(); host.remove()
  useAuthStore.getState().logout()
  if (oldScrollTo) Object.defineProperty(HTMLElement.prototype, 'scrollTo', oldScrollTo)
  else Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo')
  if (oldScrollIntoView) Object.defineProperty(Element.prototype, 'scrollIntoView', oldScrollIntoView)
  else Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  vi.restoreAllMocks(); vi.unstubAllGlobals()
})

async function until(assertion: () => void) {
  for (let n = 0; n < 60; n++) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
    try { assertion(); return } catch (error) { if (n === 59) throw error }
  }
}
async function draw(active = true) {
  await act(async () => root.render(<QueryClientProvider client={cache}>
    <SectionVisibilityContext.Provider value={active}>
      <div data-workspace-scroll><HrPayrollPage /></div>
    </SectionVisibilityContext.Provider>
  </QueryClientProvider>))
  if (active) await until(() => expect(host.textContent).toContain('月度工资单（' + count + '）'))
}
const list = (label: string) => host.querySelector<HTMLElement>('[role="list"][aria-label="' + label + '"]')!
const group = (label: string, id: number) => list(label).querySelector<HTMLElement>('[aria-posinset="' + id + '"]')!
const button = (text: string) => [...host.querySelectorAll('button')].find(node => node.textContent?.trim() === text)!
const gross = (id: number) => host.querySelector<HTMLInputElement>('input[aria-label="' + name(id) + '应发工资"]')!
const scrollRoot = () => host.querySelector<HTMLElement>('[data-workspace-scroll]')!
async function scroll(element: HTMLElement, top: number) {
  await act(async () => { element.scrollTop = top; element.dispatchEvent(new Event('scroll')) })
}
async function fill(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
async function key(target: HTMLElement, key: string, options: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options })
  await act(async () => { target.focus(); target.dispatchEvent(event) })
  return event.defaultPrevented
}
async function openLines() {
  await draw()
  const first = host.querySelector<HTMLButtonElement>('button[aria-pressed]')!
  await act(async () => first.click())
  await until(() => expect(gross(1)).toBeTruthy())
}

test('大列表 5001 名员工和 5001 个期间仅挂载视口，取数总数及原查询上限不变', async () => {
  count = 5001
  await draw()
  expect(host.querySelectorAll('*').length).toBeLessThan(1200)
  expect(host.querySelectorAll('button').length).toBeLessThan(150)
  expect(host.textContent).toContain('员工档案（5001）')
  expect(host.textContent).toContain('月度工资单（5001）')
  expect(host.textContent).toContain('仅显示前 5000 名')
  expect(host.textContent).toContain('仅显示前 5000 张')
  expect(host.textContent).toContain(name(1))
  for (const label of ['员工档案', '月度工资单']) {
    expect(list(label).querySelectorAll('[role="listitem"]').length).toBeLessThan(40)
    expect(group(label, 1).getAttribute('aria-setsize')).toBe('5000')
    expect(group(label, 5000)).toBeNull()
  }
  expect(api.getHrEmployeesApi).toHaveBeenCalledTimes(1)
  expect(api.getHrPayrollsApi).toHaveBeenCalledTimes(1)
  await fill(host.querySelector('[aria-label="筛选员工姓名或工号"]')!, 'E5001')
  await act(async () => button('查询员工').click())
  await until(() => expect(host.textContent).toContain(name(5001)))
  expect(list('员工档案')).toBeNull()
  expect(host.textContent).toContain('员工档案（1）')
  expect(api.getHrEmployeesApi).toHaveBeenLastCalledWith({ page: 1, pageSize: 100, keyword: 'E5001' })
  expect(api.getHrPayrollsApi).toHaveBeenCalledTimes(1)
}, 20000)

test('大列表 工资明细只挂载可见行，屏幕阅读器获知完整表格行数及所在位置', async () => {
  lineCount = 5001
  await openLines()
  expect(host.querySelectorAll('tbody input').length).toBeLessThan(50)
  expect(host.querySelector('table[aria-rowcount="5002"]')).toBeTruthy()
  expect(gross(1).closest('tr')?.getAttribute('aria-rowindex')).toBe('2')
  expect(gross(5001)).toBeNull()
  await scroll(scrollRoot(), lineCount * 48 - 480)
  await until(() => expect(gross(5001)).toBeTruthy())
  expect(gross(5001).closest('tr')?.getAttribute('aria-rowindex')).toBe('5002')
  expect(api.getHrPayrollDetailApi).toHaveBeenCalledTimes(1)
}, 20000)

test('大列表 跨区滚动时新挂载行高与预估不同时，测量不能在提交阶段强制同步渲染', async () => {
  const consoleErrors = vi.spyOn(console, 'error')
  await openLines()
  extraHeight = 5
  for (const label of ['员工档案', '月度工资单']) {
    expect(await key(group(label, 1).querySelector('button')!, 'End')).toBe(true)
    await until(() => expect(document.activeElement).toBe(group(label, count)?.querySelector('button')))
  }
  expect(await key(gross(1), 'End', { ctrlKey: true })).toBe(true)
  await until(() => expect(document.activeElement).toBe(gross(lineCount)))
  await until(() => {
    const calls = vi.mocked(Element.prototype.scrollIntoView).mock.contexts
    expect(calls.filter(control => control === gross(lineCount)).length).toBeGreaterThanOrEqual(2)
  })
  expect(consoleErrors.mock.calls.filter(([message]) => String(message).includes('flushSync'))).toHaveLength(0)
})

test('大列表 月份的首尾与方向键只移动焦点，选中末笔请求正确原单', async () => {
  await draw()
  expect(list('月度工资单')).toBeTruthy()
  const buttonAt = (id: number) => group('月度工资单', id)?.querySelector('button')
  const first = buttonAt(1)!
  expect(await key(first, 'End')).toBe(true)
  await until(() => expect(document.activeElement).toBe(buttonAt(count)))
  expect(list('月度工资单').scrollTop).toBeGreaterThan(0)
  expect(api.getHrPayrollDetailApi).not.toHaveBeenCalled()
  const last = buttonAt(count)!
  expect(await key(last, 'Tab')).toBe(false)
  await act(async () => last.click())
  await until(() => expect(api.getHrPayrollDetailApi).toHaveBeenCalledWith(count))
  expect(last.getAttribute('aria-pressed')).toBe('true')
  expect(await key(last, 'ArrowUp')).toBe(true)
  await until(() => expect(document.activeElement).toBe(buttonAt(count - 1)))
  expect(await key(buttonAt(count - 1)!, 'Home')).toBe(true)
  await until(() => expect(document.activeElement).toBe(buttonAt(1)))
  expect(await key(buttonAt(1)!, 'Tab', { shiftKey: true })).toBe(false)
  expect(api.getHrPayrollDetailApi).toHaveBeenCalledTimes(1)
})

test('大列表 员工保留操作列，关闭编辑弹窗回焦原行，首尾不困住 Tab', async () => {
  await draw()
  expect(list('员工档案')).toBeTruthy()
  const action = (id: number, column = 0) => group('员工档案', id).querySelectorAll('button')[column]
  expect(group('员工档案', 2).style.transform).toContain('124px')
  expect(await key(action(1), 'ArrowRight')).toBe(true)
  expect(document.activeElement).toBe(action(1, 1))
  await key(action(1, 1), 'End')
  await until(() => expect(document.activeElement).toBe(action(count, 1)))
  expect(await key(action(count, 1), 'Tab')).toBe(false)
  await key(action(count, 1), 'ArrowLeft')
  await until(() => expect(document.activeElement).toBe(action(count)))
  const edit = action(count)
  await act(async () => edit.click())
  await until(() => expect(document.querySelector<HTMLInputElement>('#hr-emp-name')?.value).toBe(name(count)))
  await scroll(list('员工档案'), 0)
  expect(edit.isConnected).toBe(true)
  const cancel = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(n => n.textContent === '取消')!
  await act(async () => cancel.click())
  await until(() => expect(document.activeElement).toBe(edit))
  await until(() => expect(list('员工档案').scrollTop).toBeGreaterThan(0))
  expect(await key(edit, 'Tab', { shiftKey: true })).toBe(true)
  await until(() => expect(document.activeElement).toBe(action(count - 1, 1)))
  expect(api.updateHrEmployeeApi).not.toHaveBeenCalled()
})

test('大列表 只读人员可翻至末名，未挂管理入口，隐藏后不接管焦点', async () => {
  useAuthStore.getState().updateUser({ permissions: [P.HR_PAYROLL_VIEW] })
  await draw()
  expect(list('员工档案')).toBeTruthy()
  const first = group('员工档案', 1)
  expect(first.tabIndex).toBe(0)
  expect(first.querySelector('button')).toBeNull()
  await key(first, 'End')
  await until(() => expect(document.activeElement).toBe(group('员工档案', count)))
  expect(list('员工档案').querySelector('button')).toBeNull()
  await draw(false)
  expect(await key(group('员工档案', count), 'Home')).toBe(false)
  expect(api.updateHrEmployeeApi).not.toHaveBeenCalled()
})

test('大列表 只读工资明细可用键盘跨到末名，无编辑或保存操作', async () => {
  useAuthStore.getState().updateUser({ permissions: [P.HR_PAYROLL_VIEW] })
  await draw()
  await act(async () => group('月度工资单', 1).querySelector('button')!.click())
  const line = (n: number) => host.querySelector<HTMLElement>('tbody tr[aria-rowindex="' + (n + 1) + '"]')!
  await until(() => expect(line(1)).toBeTruthy())
  expect(line(1).tabIndex).toBe(0)
  expect(await key(line(1), 'End')).toBe(true)
  await until(() => expect(document.activeElement).toBe(line(lineCount)))
  expect(line(lineCount).textContent).toContain(name(lineCount))
  expect(host.querySelector('tbody button,tbody input')).toBeNull()
  expect(await key(line(lineCount), 'Tab')).toBe(false)
  expect(api.updateHrPayrollLineApi).not.toHaveBeenCalled()
})

test('大列表 明细保留编辑焦点和草稿，Tab 跨越已卸载区并跳过无效行保存，原生金额与 IME 按键不被拦截', async () => {
  await openLines()
  const first = gross(1)
  for (const keyName of ['ArrowUp', 'ArrowDown', 'Home', 'End']) expect(await key(first, keyName)).toBe(false)
  expect(await key(first, 'Tab', { isComposing: true })).toBe(false)
  expect(await key(first, 'Tab', { keyCode: 229 })).toBe(false)
  await act(async () => { first.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })) })
  expect(await key(first, 'Tab')).toBe(false)
  await act(async () => { first.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })) })
  await scroll(scrollRoot(), lineCount * 48 - 480)
  expect(first.isConnected).toBe(true)
  expect(document.activeElement).toBe(first)
  expect(gross(2)).toBeNull()
  expect(await key(first, 'Tab')).toBe(true)
  await until(() => expect(document.activeElement).toBe(gross(2)))
  expect(await key(gross(2), 'Tab', { shiftKey: true })).toBe(true)
  await until(() => expect(document.activeElement).toBe(gross(1)))
  await fill(gross(1), '10.25')
  expect(await key(gross(1), 'Tab')).toBe(false)
  const save = gross(1).closest('tr')!.querySelector('button')!
  await act(async () => save.focus())
  await scroll(scrollRoot(), lineCount * 48 - 480)
  await key(save, 'Tab')
  await until(() => expect(document.activeElement).toBe(gross(2)))
  await key(gross(2), 'End', { ctrlKey: true })
  await until(() => expect(document.activeElement).toBe(gross(lineCount)))
  expect(gross(1)).toBeNull()
  await fill(gross(lineCount), '30.18')
  await key(gross(lineCount), 'Home', { ctrlKey: true })
  await until(() => expect(document.activeElement).toBe(gross(1)))
  expect(gross(1).value).toBe('10.25')
  expect(button('核算个税').disabled).toBe(true)
  vi.mocked(api.batchUpdateHrPayrollLinesApi).mockResolvedValue({ payrollId: 1, updated: 2 })
  await act(async () => button('批量保存').click())
  await until(() => expect(api.batchUpdateHrPayrollLinesApi).toHaveBeenCalledTimes(1))
  expect(vi.mocked(api.batchUpdateHrPayrollLinesApi).mock.calls[0].slice(0, 2))
    .toEqual([1, [{ lineId: 10001, gross: 10.25 }, { lineId: 10000 + lineCount, gross: 30.18 }]])
})

test('小列表 79 行与 199 个工资明细保留普通渲染和原生键盘操作', async () => {
  count = 79; lineCount = 199
  await openLines()
  expect(list('员工档案')).toBeNull()
  expect(list('月度工资单')).toBeNull()
  expect(host.querySelector('tbody[data-virtual-body]')).toBeNull()
  expect(host.querySelectorAll('tbody input')).toHaveLength(199)
  expect(await key(gross(1), 'Tab')).toBe(false)
  expect(await key(gross(1), 'End', { ctrlKey: true })).toBe(false)
})

test('大列表 管理操作通过关联行内容向读屏软件提供员工名及工号', async () => {
  count = 80; lineCount = 200
  await openLines()
  const actions = [...group('员工档案', 2).querySelectorAll('button'), gross(2).closest('tr')!.querySelector('button')!]
  expect(actions).toHaveLength(3)
  for (const control of actions) {
    const description = document.getElementById(control.getAttribute('aria-describedby') ?? '')
    expect(description).not.toBeNull()
    expect(description?.textContent).toContain(name(2))
    expect(description?.textContent).toContain('E2')
  }
  expect(host.querySelector('tbody[data-virtual-body]')).toBeTruthy()
})

test('大列表 聚焦的工资行在输入法会话中切走，恢复后 Tab 不被旧组字状态困住', async () => {
  await openLines()
  const input = gross(1)
  await act(async () => {
    input.focus()
    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
  })
  await draw(false)
  await draw()
  expect(await key(gross(1), 'Tab')).toBe(true)
  await until(() => expect(document.activeElement).toBe(gross(2)))
})

test.each(['撤管理权', '切账套', '隐藏'])('大列表 %s后取消未完成的行定位，迟到回调不接管焦点或提交', async action => {
  await openLines()
  const workspace = scrollRoot()
  await fill(gross(1), '516.3')
  // 模拟浏览器延迟派发滚动，目标行暂未挂载。
  Object.defineProperty(workspace, 'scrollTo', { configurable: true, value: vi.fn() })
  expect(await key(gross(1), 'End', { ctrlKey: true })).toBe(true)
  if (action === '隐藏') await draw(false)
  else if (action === '撤管理权') await act(async () => useAuthStore.getState().updateUser({ permissions: [P.HR_PAYROLL_VIEW] }))
  else await act(async () => useCompanyStore.setState({ companyId: 2 }))
  const outside = document.createElement('button')
  document.body.append(outside)
  try {
    await act(async () => outside.focus())
    await scroll(workspace, lineCount * 48 - 480)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 36)) })
    expect(document.activeElement).toBe(outside)
    if (action === '隐藏') {
      await draw()
      await scroll(workspace, 0)
      await until(() => expect(gross(1)?.value).toBe('516.3'))
    } else {
      expect(button('批量保存')).toBeUndefined()
      expect(host.querySelector('tbody input')).toBeNull()
    }
    expect(api.batchUpdateHrPayrollLinesApi).not.toHaveBeenCalled()
    expect(api.updateHrPayrollLineApi).not.toHaveBeenCalled()
  } finally { outside.remove() }
})

test('大列表 首尾批量录入部分回执或被拒保留草稿，屏外无效值继续阻止计算和批量提交', async () => {
  await openLines()
  await fill(gross(1), '1.234')
  await key(gross(1), 'End', { ctrlKey: true })
  await until(() => expect(document.activeElement).toBe(gross(lineCount)))
  await fill(gross(lineCount), '5')
  expect(button('核算个税').disabled).toBe(true)
  expect(button('批量保存').disabled).toBe(true)
  await key(gross(lineCount), 'Home', { ctrlKey: true })
  await until(() => expect(gross(1)?.value).toBe('1.234'))
  await fill(gross(1), '0')
  vi.mocked(api.batchUpdateHrPayrollLinesApi).mockResolvedValueOnce({ payrollId: 1, updated: 1 }).mockRejectedValueOnce(new Error('合成拒绝'))
  for (const attempt of [1, 2]) {
    await act(async () => button('批量保存').click())
    await until(() => expect(api.batchUpdateHrPayrollLinesApi).toHaveBeenCalledTimes(attempt))
    await until(() => expect(button('批量保存').disabled).toBe(false))
    expect(gross(1).value).toBe('0')
    expect(vi.mocked(api.batchUpdateHrPayrollLinesApi).mock.calls[attempt - 1][1]).toEqual([
      { lineId: 10001, gross: 0 }, { lineId: 10000 + lineCount, gross: 5 },
    ])
  }
})
