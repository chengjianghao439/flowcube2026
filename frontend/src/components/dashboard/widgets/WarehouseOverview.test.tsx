// @vitest-environment jsdom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import api from '@/api/client'
import { SectionVisibilityContext } from '@/components/layout/SectionVisibilityContext'
import { useAuthStore } from '@/store/authStore'
import { BoardWarehouse, BoardChecks, BoardAlerts } from './WarehouseOverview'

const adapter = api.defaults.adapter
let client: QueryClient
let host: HTMLDivElement
let root: Root
let requests: string[]
let failOutbound = false
function grant(...permissions: string[]) {
  useAuthStore.setState({ user: { id: 54, realName: '合成岗位', username: 'sample', roleId: 9, roleName: '合成岗位', permissions: ['dashboard.view', ...permissions] } })
}
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  requests = []
  failOutbound = false
  vi.useFakeTimers()
  api.defaults.adapter = async config => {
    const path = config.url!.split('?')[0]
    requests.push([config.method, path, config.params?.status, config.params?.pageSize, config.listMode].join('/'))
    const ok = (data: unknown) => ({ config, data: { success: true, data }, status: 200, statusText: 'OK', headers: {} })
    if (path === '/inbound-tasks') return ok({ list: [{ id: 1 }], pagination: { total: 17002, page: 1, pageSize: 1 } })
    if (path === '/warehouse-tasks/stats' && !failOutbound) return ok({ picking: 11, sorting: 2, checking: 3, packing: 1, shipping: 4, urgent: 1 })
    if (path === '/stockcheck') return ok({ list: Array.from({ length: 5 }, (_, i) => ({ id: i + 1, checkNo: 'PD-' + i, statusName: '进行中' })), pagination: { total: 4000, page: 1, pageSize: 5 } })
    if (path === '/notifications') return ok({ items: [
      { code: 'PENDING_PICK_SHORTAGES', path: '/stockcheck/shortages', text: '查看拣货异常' },
      { code: 'PENDING_PICK_SHORTAGES', path: '/stockcheck/shortages', text: '查看拣货异常' },
      { code: 'INBOUND_PUTAWAY_TIMEOUT', path: '/inbound-tasks/1', text: '超时上架' },
      { code: 'PENDING_PICK_SHORTAGES', path: '//invalid', text: '无效目标' },
    ] })
    throw new Error('模拟加载失败')
  }
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  client.clear()
  api.defaults.adapter = adapter
  useAuthStore.setState({ user: null })
  vi.useRealTimers()
})
async function draw(child: ReactNode, active = true) {
  await act(async () => root.render(<QueryClientProvider client={client}><MemoryRouter initialEntries={['/dashboard']}>
    <SectionVisibilityContext.Provider value={active}>{child}</SectionVisibilityContext.Provider>
  </MemoryRouter></QueryClientProvider>))
  await act(async () => vi.advanceTimersByTimeAsync(10))
}

test('只有收货权限时每个状态仅读第一页一条，隐藏时停止轮询，恢复后重新请求', async () => {
  grant('inbound.order.view')
  await draw(<BoardWarehouse />)
  expect(requests).toEqual([1, 2, 3].map(s => 'get//inbound-tasks/' + s + '/1/summary'))
  expect(host.textContent).toContain('17002')
  expect(host.textContent).not.toContain('出库任务')
  await draw(<BoardWarehouse />, false)
  await act(async () => vi.advanceTimersByTimeAsync(130_000))
  expect(requests).toHaveLength(3)
  await draw(<BoardWarehouse />)
  expect(requests).toHaveLength(6)
})

test('出库汇总失败仍显示收货数据，重试只补出库，撤销收货权限后不展示旧结果', async () => {
  grant('inbound.order.view', 'warehouse.task.view')
  failOutbound = true
  await draw(<BoardWarehouse />)
  expect(host.textContent).toContain('17002')
  const button = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('重试'))!
  expect(button).toBeTruthy()
  failOutbound = false
  await act(async () => button.click())
  await act(async () => vi.advanceTimersByTimeAsync(10))
  expect(host.textContent).toContain('拣货中11')
  expect(requests).toHaveLength(5)
  act(() => grant('warehouse.task.view'))
  expect(host.textContent).not.toContain('17002')
  expect(host.textContent).not.toContain('查看批次')
})

test('出库任务量按最多的环节缩放，全部为零时保留数字并清空色条', async () => {
  grant('warehouse.task.view')
  await draw(<BoardWarehouse />)
  const widths = () => [...host.querySelectorAll<HTMLElement>('.dashboard-outbound [aria-hidden] > div')]
    .map(bar => Number.parseFloat(bar.style.width))
  expect(widths()).toEqual([100, 2 / 11 * 100, 3 / 11 * 100, 1 / 11 * 100, 4 / 11 * 100])
  await act(async () => {
    client.setQueryData(['warehouse-tasks', 'dashboard-progress'], {
      picking: 0, sorting: 0, checking: 0, packing: 0, shipping: 0, urgent: 0,
    })
    await vi.advanceTimersByTimeAsync(10)
  })
  expect(host.textContent).toContain('拣货中0')
  expect(widths()).toEqual([0, 0, 0, 0, 0])
})

test('盘点最多取五单，提醒去重且只显示可访问的站内业务路径', async () => {
  grant('stockcheck.view')
  await draw(<><BoardChecks /><BoardAlerts /></>)
  expect(requests).toContain('get//stockcheck//5/summary')
  expect(requests).toHaveLength(2)
  expect(host.textContent?.match(/PD-/g)).toHaveLength(5)
  expect(host.textContent?.match(/查看拣货异常/g)).toHaveLength(1)
  expect(host.textContent).not.toContain('无效目标')
  expect(host.textContent).not.toContain('超时上架')
})
