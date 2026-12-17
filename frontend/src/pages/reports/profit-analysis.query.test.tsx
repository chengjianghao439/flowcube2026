// @vitest-environment jsdom
import { act, StrictMode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { fireEvent, getByRole } from '@testing-library/dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { ApiClientError } from '@/api/client'
import { apiClient } from '@/api/clientBase'
import { getProfitAnalysisApi } from '@/api/reports'
import { getRelativeDateRange } from '@/lib/dateRange'
import { downloadExport } from '@/lib/exportDownload'
import { PERMISSIONS } from '@/lib/permission-codes'
import { useAuthStore } from '@/store/authStore'
import ProfitAnalysisPage from './profit-analysis'

vi.mock('@/api/reports', () => ({ getProfitAnalysisApi: vi.fn() }))
vi.mock('@/lib/exportDownload', () => ({ downloadExport: vi.fn(async () => undefined) }))
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }))

const report = {
  summary: {
    saleAmount: 777, grossProfit: 777, costAmount: 0, estimatedCostAmount: 60,
    stockValue: 100, slowMovingCount: 0, slowMovingValue: 0,
  },
  saleOrders: [], products: [], stockValue: [], slowMoving: [],
}
let host: HTMLDivElement, root: Root, client: QueryClient
async function settle() {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
}
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.clearAllMocks()
  vi.mocked(getProfitAnalysisApi).mockReset().mockResolvedValue(report)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await act(async () => root.render(
    <StrictMode><MemoryRouter><QueryClientProvider client={client}><ProfitAnalysisPage /></QueryClientProvider></MemoryRouter></StrictMode>,
  ))
  await settle()
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  client.clear()
  if (useAuthStore.getState().user) useAuthStore.getState().logout()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const button = (name: string) => getByRole(host, 'button', { name }) as HTMLButtonElement
const date = (side: '起' | '止') => getByRole(host, 'textbox', { name: `销售开单日期（${side}）` }) as HTMLInputElement
async function change(side: '起' | '止', value: string) {
  const field = date(side)
  await act(async () => { fireEvent.change(field, { target: { value } }) })
  await act(async () => { fireEvent.focusOut(field) })
}
async function click(name: string) {
  await act(async () => button(name).click())
  await settle()
}

test('预设与导出反映已应用范围，修改草稿只提示，不套用未查询的值', async () => {
  const original = getRelativeDateRange(30)
  const next = getRelativeDateRange(90)
  await change('起', next.startDate)
  expect(button('近 90 天').getAttribute('aria-pressed')).toBe('false')
  expect(button('近 30 天').getAttribute('aria-pressed')).toBe('true')
  expect(host.textContent).toContain('日期已修改')
  expect(host.textContent).toContain(`${original.startDate} 至 ${original.endDate}`)
  expect(getProfitAnalysisApi).toHaveBeenCalledExactlyOnceWith(original)
  await click('导出排行榜')
  expect(downloadExport).toHaveBeenLastCalledWith('/export/profit-analysis', original, expect.any(Function))
  await click('查询')
  expect(button('近 90 天').getAttribute('aria-pressed')).toBe('true')
  expect(host.textContent).not.toContain('日期已修改')
  expect(getProfitAnalysisApi).toHaveBeenLastCalledWith(next)
  await click('导出排行榜')
  expect(downloadExport).toHaveBeenLastCalledWith('/export/profit-analysis', next, expect.any(Function))
})

test('无效开始日和有效结束日不能拼接成新查询，重置和相同预设清除非法文本', async () => {
  const original = getRelativeDateRange(30)
  await change('起', '2025-02-29')
  await change('止', getRelativeDateRange(5).startDate)
  await click('查询')
  expect(date('起').getAttribute('aria-invalid')).toBe('true')
  expect(date('起').value).toBe('2025-02-29')
  expect(getProfitAnalysisApi).toHaveBeenCalledExactlyOnceWith(original)
  await click('导出排行榜')
  expect(downloadExport).toHaveBeenCalledExactlyOnceWith('/export/profit-analysis', original, expect.any(Function))
  await click('重置')
  expect(date('起').value).toBe(original.startDate)
  expect(date('止').value).toBe(original.endDate)
  await change('止', '2025-04-31')
  await click('近 30 天')
  expect(date('止').value).toBe(original.endDate)
  expect(date('止').validity.valid).toBe(true)
})

test('保留闰日、单边和不限查询，起止倒置不可提交', async () => {
  await change('起', '2024-2-29')
  await change('止', '2024-02-28')
  expect(button('查询').disabled).toBe(true)
  await change('止', '')
  await click('查询')
  expect(getProfitAnalysisApi).toHaveBeenLastCalledWith({ startDate: '2024-02-29', endDate: undefined })
  expect(host.textContent).toContain('自 2024-02-29 起')
  await click('导出排行榜')
  expect(downloadExport).toHaveBeenLastCalledWith('/export/profit-analysis', { startDate: '2024-02-29' }, expect.any(Function))
  await change('起', '')
  await click('查询')
  expect(host.textContent).toContain('不限')
  await click('导出排行榜')
  expect(downloadExport).toHaveBeenLastCalledWith('/export/profit-analysis', {}, expect.any(Function))
  await change('止', '9999-12-31')
  await click('查询')
  expect(host.textContent).toContain('截至 9999-12-31')
  expect(getProfitAnalysisApi).toHaveBeenLastCalledWith({ startDate: undefined, endDate: '9999-12-31' })
  await click('导出排行榜')
  expect(downloadExport).toHaveBeenLastCalledWith('/export/profit-analysis', { endDate: '9999-12-31' }, expect.any(Function))
})

test.each(['0000-01-01', '2026-13-01', '2024-02-30'])('非法年月日 %s 保留草稿且不触发查询', async invalid => {
  await change('止', invalid)
  await change('起', getRelativeDateRange(90).startDate)
  await click('查询')
  expect(date('止').value).toBe(invalid)
  expect(date('止').validity.valid).toBe(false)
  expect(getProfitAnalysisApi).toHaveBeenCalledExactlyOnceWith(getRelativeDateRange(30))
})

test.each(['起', '止'] as const)('销售开单日期（%s）年份不得小于 1000，错误保留原查询与导出', async side => {
  const original = getRelativeDateRange(30)
  await change(side === '起' ? '止' : '起', '')
  await change(side, '0999-12-31')
  await click('查询')
  expect(host.textContent).toContain('1000 至 9999')
  expect(date(side).value).toBe('0999-12-31')
  expect(getProfitAnalysisApi).toHaveBeenCalledExactlyOnceWith(original)
  await click('导出排行榜')
  expect(downloadExport).toHaveBeenLastCalledWith('/export/profit-analysis', original, expect.any(Function))
  await change(side, '1000-1-1')
  await click('查询')
  expect(host.textContent).not.toContain('1000 至 9999')
  expect(getProfitAnalysisApi).toHaveBeenLastCalledWith(side === '起'
    ? { startDate: '1000-01-01', endDate: undefined }
    : { startDate: undefined, endDate: '1000-01-01' })
})

test('原出库估算金额与退货冲减后的销售成本分开说明', () => {
  expect(host.textContent).toContain('原出库')
  expect(host.textContent).toContain('按当前进价估算')
  expect(host.textContent).toContain('退货成本')
  expect(host.textContent).not.toContain('其中 ¥60.00')
})

test.each(['查询', '导出'])('%s明确拒绝后旧金额不再显示，重试成功才恢复', async source => {
  const denial = new ApiClientError({ status: 403, code: 'PERMISSION_DENIED', message: '无权查看' })
  expect(host.textContent).toContain('777')
  client.setQueryData(['other-screen'], '保留')
  if (source === '查询') {
    vi.mocked(getProfitAnalysisApi).mockRejectedValueOnce(denial)
    await click('立即刷新')
  } else {
    vi.mocked(downloadExport).mockRejectedValueOnce(denial)
    await click('导出排行榜')
  }
  expect(host.textContent).not.toContain('777')
  expect(host.textContent).toContain('利润 / 库存分析加载失败')
  expect(client.getQueryData(['other-screen'])).toBe('保留')
  expect(JSON.stringify(client.getQueriesData({ queryKey: ['profit-analysis'] }))).not.toContain('777')
  await click('立即刷新')
  expect(host.textContent).toContain('777')
})

test('真实导出适配器收到 403 Blob 时清除旧金额，503 仍保留页面', async () => {
  const { downloadExport: realExport } = await vi.importActual<typeof import('@/lib/exportDownload')>('@/lib/exportDownload')
  const original = apiClient.defaults.adapter
  const calls: string[] = []
  try {
    for (const status of [503, 403]) {
      apiClient.defaults.adapter = async config => {
        calls.push(String(config.url))
        throw Object.assign(new Error('合成导出失败'), { isAxiosError: true, config, response: {
          config, status, data: new Blob(['{}'], { type: 'application/json' }), headers: {},
        } })
      }
      vi.mocked(downloadExport).mockImplementationOnce(realExport)
      await click('导出排行榜')
      expect(host.textContent?.includes('777')).toBe(status === 503)
    }
    expect(calls).toEqual(['/export/profit-analysis', '/export/profit-analysis'])
  } finally {
    apiClient.defaults.adapter = original
  }
})

test.each(['撤销再恢复', '服务拒绝再恢复', '同人重新登录', '正常'])('导出迟到成功时复核原请求权限，%s', async mode => {
  const { downloadExport: realExport } = await vi.importActual<typeof import('@/lib/exportDownload')>('@/lib/exportDownload')
  const user = {
    id: 21, username: 'synthetic', realName: '合成职员', roleId: 6, roleName: '统计', permissions: [PERMISSIONS.REPORT_VIEW],
  }
  await act(async () => useAuthStore.getState().login('fixture', null, user))
  await settle()
  const original = apiClient.defaults.adapter
  const opened = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  const createUrl = vi.fn(() => 'blob:synthetic')
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = createUrl
    static revokeObjectURL = vi.fn()
  })
  let release!: () => void
  const waiting = new Promise<void>(resolve => { release = resolve })
  try {
    apiClient.defaults.adapter = vi.fn(async config => {
      await waiting
      return { config, status: 200, statusText: 'OK', data: new Blob(['synthetic']), headers: {} }
    })
    vi.mocked(downloadExport).mockImplementationOnce(realExport)
    await click('导出排行榜')
    expect(apiClient.defaults.adapter).toHaveBeenCalledTimes(1)
    if (mode === '撤销再恢复') {
      await act(async () => useAuthStore.getState().updateUser({ permissions: [] }))
      await settle()
      expect(button('导出排行榜').disabled).toBe(true)
      await act(async () => useAuthStore.getState().updateUser({ permissions: [PERMISSIONS.REPORT_VIEW] }))
      await settle()
    } else if (mode === '同人重新登录') {
      await act(async () => useAuthStore.getState().login('fixture-next', null, user))
      await settle()
    } else if (mode === '服务拒绝再恢复') {
      vi.mocked(getProfitAnalysisApi).mockRejectedValueOnce(new ApiClientError({ status: 403, message: '无权查看' }))
      await click('立即刷新')
      expect(host.textContent).not.toContain('777')
      await click('立即刷新')
    }
    expect(host.textContent).toContain('777')
    await act(async () => release())
    await settle()
    expect(createUrl).toHaveBeenCalledTimes(mode === '正常' ? 1 : 0)
    expect(opened).toHaveBeenCalledTimes(mode === '正常' ? 1 : 0)
  } finally {
    release()
    apiClient.defaults.adapter = original
  }
})
