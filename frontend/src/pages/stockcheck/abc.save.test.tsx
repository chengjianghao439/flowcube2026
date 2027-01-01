// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, within } from '@testing-library/dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { chooseSelectOption } from '@/test/chooseSelectOption'
import type { CycleRulesResult } from '@/types/stockcheck'
import AbcClassPage from './abc'

const api = vi.hoisted(() => ({
  rules: vi.fn(), save: vi.fn(), coverage: vi.fn(), guard: vi.fn(), confirm: vi.fn(), global: true,
}))
vi.mock('@/hooks/useActiveWorkspaceTab', () => ({ useActiveWorkspaceTab: () => true }))
vi.mock('@/hooks/useWarehouses', () => ({ useWarehousesActive: () => ({ data: [{ id: 7, name: '测试仓' }, { id: 8, name: '二号仓' }] }) }))
vi.mock('@/hooks/usePermission', () => ({ usePermission: () => ({ can: () => true }) }))
vi.mock('@/hooks/useGlobalPolicyWriteCapability', () => ({ useGlobalPolicyWriteCapability: () => ({ allowed: api.global, isAllowed: () => api.global }) }))
vi.mock('@/hooks/useDirtyGuard', () => ({ useDirtyGuard: api.guard }))
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/confirm', () => ({ confirmAction: api.confirm }))
vi.mock('@/lib/exportDownload', () => ({ downloadExport: vi.fn() }))
vi.mock('@/api/stockcheck', () => ({
  getAbcListApi: async () => [], recomputeAbcApi: vi.fn(),
  getCycleRulesApi: api.rules, saveCycleRulesApi: api.save, getCoverageApi: api.coverage,
}))

function data(version: string, warehouseId = 7, days = 30, limit = 60): CycleRulesResult {
  return { version, warehouseId, rules: [
    { abcClass: 'A', intervalDays: days, batchLimit: limit, enabled: true, isOverride: false },
    { abcClass: 'B', intervalDays: 90, batchLimit: 100, enabled: false, isOverride: warehouseId > 0 },
    { abcClass: 'C', intervalDays: 365, batchLimit: 160, enabled: true, isOverride: false },
  ] }
}
let host: HTMLDivElement
let root: Root
let qc: QueryClient
let latest: CycleRulesResult
const view = () => within(host)
const button = (name: string) => view().getByRole('button', { name }) as HTMLButtonElement
const field = (name = 'A 类盘点周期（天）') => view().getByLabelText(name) as HTMLInputElement
async function click(node: HTMLElement) { await act(async () => { fireEvent.click(node) }) }
async function fill(value: string, name?: string) {
  await act(async () => { fireEvent.change(field(name), { target: { value } }) })
}
async function tab(name: string) { await click(view().getByRole('tab', { name })) }
async function choose(name = '测试仓') {
  await chooseSelectOption(view().getByRole('combobox', { name: '当前仓库' }), name)
}
async function edit(local = true) {
  if (local) await choose()
  await tab('分批盘点规则')
  await vi.waitFor(() => expect(button('编辑规则').disabled).toBe(false))
  await click(button('编辑规则'))
}
async function refresh() {
  await act(async () => { await qc.refetchQueries({ queryKey: ['cycle-rules'] }) })
}
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  latest = data('v1')
  api.global = true
  api.rules.mockReset().mockImplementation(async (id = 0) => id === 7 ? latest : data('other', id))
  api.coverage.mockReset().mockResolvedValue([])
  api.save.mockReset().mockImplementation(async () => latest)
  api.confirm.mockReset()
  api.guard.mockClear()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await act(async () => { root.render(<QueryClientProvider client={qc}><AbcClassPage /></QueryClientProvider>) })
})
afterEach(() => { act(() => root.unmount()); qc.clear(); host.remove() })

it('只保存修改的档位，带入编辑起点版本，使用服务端回执的继承状态', async () => {
  await edit()
  expect(button('保存修改').disabled).toBe(true)
  await fill('38')
  expect(api.guard.mock.lastCall?.[1]).toBe(true)
  latest = data('v2', 7, 38)
  latest.rules[0].isOverride = true
  await click(button('保存修改'))
  expect(api.save).toHaveBeenCalledWith({
    warehouseId: 7, expectedVersion: 'v1', rules: [{ abcClass: 'A', intervalDays: 38, batchLimit: 60, enabled: true }],
  }, expect.objectContaining({ automaticReplay: false, skipGlobalError: true }))
  await view().findByRole('button', { name: '编辑规则' })
  expect(view().getAllByText('本仓覆盖')).toHaveLength(2)
  expect(view().getAllByText('继承默认')).toHaveLength(1)
  expect(api.guard.mock.lastCall?.[1]).toBe(false)
})

it('保存冲突保留草稿，人工核对后只保留手改字段，其余使用同事最新值', async () => {
  await edit()
  await fill('38')
  api.save.mockRejectedValueOnce(Object.assign(new Error('规则已更新'), { code: 'CYCLE_RULES_CHANGED' }))
  latest = data('v2', 7, 26, 88)
  latest.rules[2].enabled = false
  await click(button('保存修改'))
  await view().findByText('盘点规则已更新')
  expect(button('保存修改').disabled).toBe(true)
  expect(field().value).toBe('38')
  expect(host.textContent).toContain('26 天')
  expect(host.textContent).toContain('88 个')
  expect(api.guard.mock.lastCall?.[1]).toBe(true)
  await click(button('保留我的修改'))
  expect(field().value).toBe('38')
  expect(field('A 类单次上限（SKU）').value).toBe('88')
  expect(field('C 类启用').checked).toBe(false)
  expect(api.save).toHaveBeenCalledTimes(1)
  await click(button('保存修改'))
  expect(api.save).toHaveBeenLastCalledWith({
    warehouseId: 7, expectedVersion: 'v2', rules: [{ abcClass: 'A', intervalDays: 38, batchLimit: 88, enabled: true }],
  }, expect.anything())
})

it('后台刷新发现规则从继承变成本仓覆盖，即使数值相同也须先核对', async () => {
  await edit()
  await fill('38')
  latest = data('v2')
  latest.rules[0].isOverride = true
  await refresh()
  await view().findByText('盘点规则已更新')
  expect(field().value).toBe('38')
  await click(button('载入最新规则'))
  expect(view().queryByText('盘点规则已更新')).toBeNull()
  expect(view().queryByLabelText('A 类盘点周期（天）')).toBeNull()
  expect(api.save).not.toHaveBeenCalled()
  expect(api.guard.mock.lastCall?.[1]).toBe(false)
})

it('保存期间继续改动，回执只推进已保存基线，不改变余下输入', async () => {
  await edit()
  let done!: (value: CycleRulesResult) => void
  api.save.mockImplementationOnce(() => new Promise(resolve => { done = resolve }))
  await fill('38')
  await click(button('保存修改'))
  await fill('41')
  latest = data('v2', 7, 38)
  latest.rules[0].isOverride = true
  await act(async () => { done(latest) })
  await vi.waitFor(() => expect(button('保存修改').disabled).toBe(false))
  expect(field().value).toBe('41')
  expect(api.guard.mock.lastCall?.[1]).toBe(true)
  await click(button('保存修改'))
  expect(api.save.mock.lastCall?.[0]).toMatchObject({ expectedVersion: 'v2', rules: [{ abcClass: 'A', intervalDays: 41 }] })
})

it('空输入不跳回零，负数、小数、越界值和错误读取均禁止覆盖', async () => {
  await edit()
  for (const value of ['', '-1', '0', '0.5', '4294967296']) {
    await fill(value)
    expect(field().value).toBe(value)
    expect(field().getAttribute('aria-invalid')).toBe('true')
    expect(button('保存修改').disabled).toBe(true)
  }
  await fill('21')
  api.rules.mockRejectedValueOnce(new Error('刷新失败'))
  await refresh()
  await view().findByText(/分批盘点规则刷新失败/)
  expect(field().value).toBe('21')
  expect(button('保存修改').disabled).toBe(true)
  expect(api.save).not.toHaveBeenCalled()
})

it('切换仓库需确认丢弃，切换后不沿用旧仓编辑态', async () => {
  await edit()
  await fill('23')
  await tab('按期盘点率')
  await choose('二号仓')
  expect(api.confirm).toHaveBeenCalledOnce()
  expect(api.guard.mock.lastCall?.[1]).toBe(true)
  await act(async () => { api.confirm.mock.lastCall?.[0].onConfirm() })
  await tab('分批盘点规则')
  await view().findByRole('button', { name: '编辑规则' })
  expect(view().queryByLabelText('A 类盘点周期（天）')).toBeNull()
  expect(api.guard.mock.lastCall?.[1]).toBe(false)
})

it('全局规则没有错误的继承标签，点击时再次核实全局写权限', async () => {
  await edit(false)
  expect(host.textContent).not.toContain('继承默认')
  await fill('23')
  api.global = false
  await click(button('保存修改'))
  expect(api.save).not.toHaveBeenCalled()
})

it('按所选仓库只读该仓盘点率，停用档不被显示成 100% 已完成', async () => {
  const disabled = { warehouseId: 7, warehouseName: '测试仓', abcClass: 'B', rowKey: '7-B', intervalDays: 90, totalItems: 30, dueItems: 0, coverageRate: 100, enabled: false }
  api.coverage.mockResolvedValue([disabled, { ...disabled, abcClass: 'C', rowKey: '7-C', intervalDays: 365, enabled: true, dueItems: 6, coverageRate: 80 }])
  await choose()
  await tab('按期盘点率')
  const meter = await view().findByLabelText('测试仓 C 类按期盘点率')
  expect(meter.getAttribute('aria-valuetext')).toBe('80%')
  expect(api.coverage).toHaveBeenCalledWith({ warehouseId: 7 })
  expect(host.textContent).not.toContain('100%')
  expect(host.textContent).toContain('停用')
  expect(host.textContent).toContain('365 天')
  expect(view().queryByRole('columnheader', { name: '仓库' })).toBeNull()
  await choose('全部仓库')
  await vi.waitFor(() => expect(api.coverage).toHaveBeenLastCalledWith({}))
  expect(view().getByRole('columnheader', { name: '仓库' })).toBeDefined()
  expect(view().queryByRole('button', { name: '导出 Excel' })).toBeNull()
})

it.each(['漏档', '重复档位', '未应用修改', '未确认本仓覆盖', '旧版本没有更新'])('%s 的保存回执不应消除本机输入', async problem => {
  await edit()
  await fill('38')
  const ack = data(problem === '旧版本没有更新' ? 'v1' : 'v2', 7, problem === '未应用修改' ? 30 : 38)
  ack.rules[0].isOverride = problem !== '未确认本仓覆盖'
  if (problem === '漏档') ack.rules.pop()
  if (problem === '重复档位') ack.rules[2] = { ...ack.rules[1] }
  api.save.mockResolvedValueOnce(ack)
  await click(button('保存修改'))
  await vi.waitFor(() => expect(api.rules.mock.calls.length).toBeGreaterThan(1))
  expect(field().value).toBe('38')
  expect(api.guard.mock.lastCall?.[1]).toBe(true)
  expect(api.save).toHaveBeenCalledTimes(1)
})

it('版本化规则缺少档位时不开放编辑，避免合并时丢字段', async () => {
  latest.rules.pop()
  await choose()
  await tab('分批盘点规则')
  await view().findByText('分批盘点规则加载失败')
  expect(view().queryByRole('button', { name: '编辑规则' })).toBeNull()
})

it('更改全局默认后刷新其他仓继承规则与覆盖率', async () => {
  const other = ['cycle-rules', 8]
  const coverage = ['cycle-coverage', 8]
  qc.setQueryData(other, data('other', 8))
  qc.setQueryData(coverage, [])
  await edit(false)
  await fill('44')
  api.save.mockResolvedValueOnce(data('global-2', 0, 44))
  await click(button('保存修改'))
  await view().findByRole('button', { name: '编辑规则' })
  expect(qc.getQueryState(other)?.isInvalidated).toBe(true)
  expect(qc.getQueryState(coverage)?.isInvalidated).toBe(true)
})
