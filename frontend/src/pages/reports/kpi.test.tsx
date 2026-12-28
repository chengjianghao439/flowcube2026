// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import KpiPage from './kpi'
import { getKpiApi } from '@/api/reports'
import { ApiClientError } from '@/api/client'
import { PERMISSIONS } from '@/lib/permission-codes'
import { useAuthStore } from '@/store/authStore'
import { useWorkspaceStore } from '@/store/workspaceStore'
import { SectionVisibilityContext } from '@/components/layout/SectionVisibilityContext'
vi.mock('@/api/reports', () => ({ getKpiApi: vi.fn() }))
// Chart dimensions are a browser concern; these tests cover query state and actual table cells.
vi.mock('recharts', async original => ({ ...await original<object>(), ResponsiveContainer: () => null }))
const report = {
  period: '2026-09', prevPeriod: '2026-08',
  metrics: [{ key: 'gmv', label: '销售净额', current: 100, previous: 80, changePct: 25 }],
  trend: [{ month: '2026-09', gmv: 100, grossProfit: 30, orderCount: 2, received: 50, avgOrderValue: 50 }],
  byWarehouse: [
    { warehouseId: 1, warehouseName: 'KPI-A仓', gmv: 60, grossProfit: -10, orderCount: 1, avgOrderValue: 60 },
    { warehouseId: 2, warehouseName: 'KPI-B仓', gmv: 40, grossProfit: 40, orderCount: 1, avgOrderValue: 40 },
  ],
}
let host: HTMLDivElement, root: Root, client: QueryClient
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.clearAllMocks()
  vi.mocked(getKpiApi).mockReset()
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
})
afterEach(() => {
  act(() => root.unmount())
  client.clear()
  host.remove()
  if (useAuthStore.getState().user) useAuthStore.getState().logout()
  localStorage.clear()
  vi.restoreAllMocks()
})
async function settle() { await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) }) }
async function render(active = true) {
  await act(async () => root.render(<MemoryRouter><QueryClientProvider client={client}><SectionVisibilityContext.Provider value={active}><KpiPage /></SectionVisibilityContext.Provider></QueryClientProvider></MemoryRouter>))
  await settle()
}
async function refresh() {
  await act(async () => [...host.querySelectorAll('button')].find(b => b.textContent === '立即刷新')!.click())
  await settle()
}
it('分仓占比按全部仓库销售净额计算，负毛利不显示成功色', async () => {
  vi.mocked(getKpiApi).mockResolvedValue(report)
  await render()
  expect(host.querySelector('.desktop-page-description')?.textContent).toContain('受限仓库账号仅统计可归属且有权查看的销售单回款')
  expect(host.textContent?.match(/分仓以订单头仓库归属/g)).toHaveLength(1)
  expect(host.textContent).toContain('60.0%')
  expect(host.textContent).toContain('40.0%')
  expect(host.textContent).not.toContain('100.0%')
  expect([...host.querySelectorAll('.text-destructive-ink')].some(el => el.textContent?.includes('-10'))).toBe(true)
})
it('刷新失败保留趋势和分仓明细并警示，恢复后警示消失', async () => {
  vi.mocked(getKpiApi).mockResolvedValueOnce(report).mockRejectedValue(new Error('KPI 刷新失败'))
  await render(); await refresh()
  expect(host.textContent).toContain('刷新失败，当前显示上次成功的数据')
  expect(host.textContent).toContain('近 12 个月经营趋势')
  expect(host.textContent).toContain('KPI-A仓')
  vi.mocked(getKpiApi).mockResolvedValue(report)
  await refresh()
  expect(host.textContent).not.toContain('刷新失败，当前显示上次成功的数据')
})
it('首次失败显示重试，不显示暂无分仓或零值占位', async () => {
  vi.mocked(getKpiApi).mockRejectedValue(new Error('KPI 加载失败'))
  await render()
  expect(host.textContent).toContain('经营 KPI加载失败')
  expect(host.textContent).not.toContain('该月暂无分仓数据')
  expect(host.textContent).not.toContain('¥0.00')
})
it('隐藏的经营页不发起或被失效通知触发查询，打开后才读取', async () => {
  vi.mocked(getKpiApi).mockResolvedValue(report)
  await render(false)
  await act(async () => client.invalidateQueries({ queryKey: ['reports-kpi'] }))
  expect(getKpiApi).not.toHaveBeenCalled()
  await render(true)
  expect(getKpiApi).toHaveBeenCalledTimes(1)
})
it('零销售净额时分仓占比为零，不产生NaN', async () => {
  vi.mocked(getKpiApi).mockResolvedValue({ ...report, byWarehouse: report.byWarehouse.map(r => ({ ...r, gmv: 0 })) })
  await render()
  expect(host.textContent).toContain('0.0%')
  expect(host.textContent).not.toContain('NaN')
})

it.each([401, 403])('刷新返回 %s 后移除旧金额和仓库，随后 503 不恢复它们', async status => {
  vi.mocked(getKpiApi).mockResolvedValueOnce(report)
    .mockRejectedValueOnce(new ApiClientError({ status, message: '权限变化' }))
    .mockRejectedValueOnce(new ApiClientError({ status: 503, message: '请稍后再试' }))
    .mockResolvedValue(report)
  await render()
  expect(host.textContent).toContain('KPI-A仓')
  for (const next of [status, 503]) {
    await refresh()
    expect(host.textContent, String(next)).toContain('经营 KPI加载失败')
    expect(host.textContent).not.toContain('KPI-A仓')
    expect(host.textContent).not.toContain('上次成功的数据')
    expect(JSON.stringify(client.getQueriesData({ queryKey: ['reports-kpi'] }))).not.toContain('KPI-A仓')
  }
  await refresh()
  expect(host.textContent).toContain('KPI-A仓')
})

function login(permissions: string[]) {
  useAuthStore.getState().login('fixture', null, {
    id: 21, username: 'synthetic', realName: '合成职员', roleId: 6, roleName: '统计', permissions,
  })
}

it('同一账号撤权并重新授权，迟到的旧仓数据不能覆盖已恢复的结果', async () => {
  login([PERMISSIONS.REPORT_VIEW])
  let resolve!: (data: typeof report) => void
  const late = new Promise<typeof report>(r => { resolve = r })
  const next = { ...report, byWarehouse: [{ ...report.byWarehouse[0], warehouseName: '重新授权的新仓' }] }
  vi.mocked(getKpiApi).mockResolvedValueOnce(report).mockReturnValueOnce(late).mockResolvedValue(next)
  await render()
  await refresh()
  expect(getKpiApi).toHaveBeenCalledTimes(2)
  await act(async () => useAuthStore.getState().updateUser({ permissions: [] }))
  await settle()
  expect(host.textContent).not.toContain('KPI-A仓')
  expect(JSON.stringify(client.getQueriesData({ queryKey: ['reports-kpi'] }))).not.toContain('KPI-A仓')
  expect(getKpiApi).toHaveBeenCalledTimes(2)
  await act(async () => useAuthStore.getState().updateUser({ permissions: [PERMISSIONS.REPORT_VIEW] }))
  await settle()
  expect(host.textContent).toContain('重新授权的新仓')
  await act(async () => resolve(report))
  await settle()
  expect(host.textContent).not.toContain('KPI-A仓')
  expect(host.textContent).toContain('重新授权的新仓')
  expect(getKpiApi).toHaveBeenCalledTimes(3)
})

it('分仓浏览明确按创建日，与按业务日期统计的部分发货分开，仍需销售查看权限', async () => {
  login([PERMISSIONS.REPORT_VIEW])
  const addTab = vi.spyOn(useWorkspaceStore.getState(), 'addTab').mockReturnValue(false)
  vi.mocked(getKpiApi).mockResolvedValue(report)
  await render()
  expect(host.textContent).toContain('部分发货')
  expect(host.textContent).toContain('业务日期')
  expect(host.textContent).toContain('退货')
  expect(host.textContent).toContain('销项税')
  const browse = () => [...host.querySelectorAll('button')].filter(b => b.textContent === '按创建日查看销售单')
  expect(browse()).toHaveLength(0)
  await act(async () => useAuthStore.getState().updateUser({ permissions: [PERMISSIONS.REPORT_VIEW, PERMISSIONS.SALE_ORDER_VIEW] }))
  await settle()
  expect(browse()).toHaveLength(2)
  await act(async () => browse()[0].click())
  const params = new URL(addTab.mock.calls[0][0].path, 'https://example.invalid').searchParams
  expect(params.get('warehouseId')).toBe('1')
  expect(params.get('startDate')).toBe('2026-09-01')
  expect(params.get('endDate')).toBe('2026-09-30')
})

it('查询保持配置的临时错误重试次数，权限拒绝需要主动重试', async () => {
  client.setDefaultOptions({ queries: { retry: 1, retryDelay: 0 } })
  vi.mocked(getKpiApi).mockRejectedValueOnce(new ApiClientError({ status: 503, message: '暂不可用' }))
    .mockResolvedValueOnce(report)
    .mockRejectedValueOnce(new ApiClientError({ status: 403, message: '无权查看' }))
    .mockResolvedValue(report)
  await render()
  expect(host.textContent).toContain('KPI-A仓')
  expect(getKpiApi).toHaveBeenCalledTimes(2)
  await refresh()
  expect(host.textContent).not.toContain('KPI-A仓')
  expect(getKpiApi).toHaveBeenCalledTimes(3)
  await refresh()
  expect(host.textContent).toContain('KPI-A仓')
  expect(getKpiApi).toHaveBeenCalledTimes(4)
})

it('后台页切换账号时清除旧仓，再次打开才读取新范围', async () => {
  client.setDefaultOptions({ queries: { retry: false, staleTime: 300000 } })
  login([PERMISSIONS.REPORT_VIEW])
  vi.mocked(getKpiApi).mockResolvedValueOnce(report).mockResolvedValue({
    ...report, byWarehouse: [{ ...report.byWarehouse[0], warehouseName: '乙账号仓' }],
  })
  await render()
  expect(host.textContent).toContain('KPI-A仓')
  await render(false)
  await act(async () => useAuthStore.getState().login('other', null, {
    id: 22, username: 'other', realName: '合成员工乙', roleId: 6, roleName: '统计', permissions: [PERMISSIONS.REPORT_VIEW],
  }))
  await settle()
  expect(host.textContent).not.toContain('KPI-A仓')
  expect(JSON.stringify(client.getQueriesData({ queryKey: ['reports-kpi'] }))).not.toContain('KPI-A仓')
  expect(getKpiApi).toHaveBeenCalledTimes(1)
  await render()
  expect(getKpiApi).toHaveBeenCalledTimes(2)
  expect(host.textContent).toContain('乙账号仓')
})
