// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { useAuthStore } from '@/store/authStore'
import PdaPickingPage from './picking'

const api = vi.hoisted(() => ({ tasks: vi.fn(), skus: vi.fn(), start: vi.fn() }))
vi.mock('@/api/warehouse-tasks', () => ({
  getMyTasksApi: api.tasks,
  getMyTaskSkuSummaryApi: api.skus,
  startPickingApi: api.start,
}))
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }))

const task = (id: number, status: 1 | 2, saleOrderNo: string) => ({
  id, status, taskNo: `WT${id}`, saleOrderNo, customerName: `客户${id}`,
  warehouseName: '主仓', statusName: status === 1 ? '待拣货' : '拣货中',
  priority: 2, priorityName: '普通', itemCount: 1,
  totalRequired: 3.5, totalPicked: 1.25,
})
const sku = (overrides: Record<string, unknown> = {}) => ({
  productId: 1001, productCode: 'P1001', productName: '测试商品名称',
  articleNumber: 'A-22', spec: 'M-18', color: '银色', unit: '个',
  totalRequired: 20.5, totalPicked: 8.25, orderCount: 2, taskIds: [1, 2],
  ...overrides,
})

function CurrentRoute() {
  return <p>当前路径：{useLocation().pathname}</p>
}

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  api.tasks.mockReset().mockResolvedValue([task(1, 1, 'SO001'), task(2, 2, 'SO002')])
  api.skus.mockReset().mockResolvedValue([sku()])
  api.start.mockReset().mockResolvedValue(null)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => { root.unmount() })
  host.remove()
  useAuthStore.setState({ user: null })
})

async function mount(staleTime = 0) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0, staleTime } } })
  await act(async () => {
    root.render(<QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/pda/picking']}>
        <Routes>
          <Route path="/pda/picking" element={<PdaPickingPage />} />
          <Route path="/pda/picking/sku/:productId" element={<CurrentRoute />} />
          <Route path="/pda/task/:id" element={<CurrentRoute />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>)
  })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
}

test('商品卡完整显示已有特征、剩余量、单位和关联订单数', async () => {
  await mount()
  expect(host.textContent).toContain('P1001')
  expect(host.textContent).toContain('测试商品名称')
  expect(host.textContent).toContain('型号：M-18')
  expect(host.textContent).toContain('颜色：银色')
  expect(host.textContent).toContain('供应商型号：A-22')
  expect(host.textContent).toContain('还需拣 12.25 个')
  expect(host.textContent).toContain('已拣 8.25 / 共需 20.5 个')
  expect(host.textContent).toContain('涉及 2 单')
})

test('商品列表点击商品直接进入按商品拣货明细页（不展开订单跳转）', async () => {
  await mount()
  const enter = host.querySelector<HTMLButtonElement>('button[aria-label="进入 P1001 按商品拣货"]')
  expect(enter).not.toBeNull()
  expect(host.textContent).not.toContain('SO001')
  await act(async () => { enter!.click() })
  expect(host.textContent).toContain('当前路径：/pda/picking/sku/1001')
  expect(api.start).not.toHaveBeenCalled()
})

test('单任务待拣商品点击同样进入按商品拣货明细页', async () => {
  api.skus.mockResolvedValue([sku({ orderCount: 1, taskIds: [1] })])
  await mount()
  const enter = host.querySelector<HTMLButtonElement>('button[aria-label="进入 P1001 按商品拣货"]')
  expect(enter).not.toBeNull()
  await act(async () => { enter!.click(); await Promise.resolve() })
  expect(host.textContent).toContain('当前路径：/pda/picking/sku/1001')
  expect(api.start).not.toHaveBeenCalled()
})

test('商品列表自动过滤已全部拣齐的商品，不再在底部堆积', async () => {
  api.skus.mockResolvedValue([
    sku({ productId: 1001, productCode: 'P1001', totalRequired: 10, totalPicked: 4 }),
    sku({ productId: 1002, productCode: 'P1002', productName: '已拣齐商品', totalRequired: 5, totalPicked: 5 }),
  ])
  await mount()
  expect(host.textContent).toContain('P1001')
  expect(host.textContent).not.toContain('P1002')
  expect(host.textContent).not.toContain('已拣齐商品')
})

test('订单列表的数量保留两位以内有效小数，待拣货与拣货中区分文案且可进入拣货', async () => {
  await mount()
  await act(async () => { [...host.querySelectorAll('button')].find(button => button.textContent === '订单列表')!.click() })
  await vi.waitFor(() => expect(host.textContent).toContain('SO001'))
  expect(host.textContent).toContain('1.25 / 3.5')
  const startBtns = [...host.querySelectorAll('button')].filter(button => button.textContent?.includes('开始拣货'))
  const continueBtns = [...host.querySelectorAll('button')].filter(button => button.textContent?.includes('继续拣货'))
  expect(startBtns).toHaveLength(1)
  expect(continueBtns).toHaveLength(1)
  await act(async () => { continueBtns[0].click(); await Promise.resolve() })
  expect(host.textContent).toContain('当前路径：/pda/task/2')
  expect(api.start).not.toHaveBeenCalled()
})

test('复核员查看待拣订单不会启动拣货，即便缓存仍带有拣货权限', async () => {
  useAuthStore.setState({ user: {
    id: 7, username: 'reviewer', realName: '复核员', roleId: 42, roleCode: 'preset_warehouse_reviewer', roleName: '复核员',
    permissions: ['pda.warehouse.execute', 'warehouse.task.view', 'warehouse.task.pick'],
  } })
  await mount()
  expect(host.textContent).not.toContain('按商品拣货')
  expect(host.querySelector('button[aria-label="查看 P1001 拣货进度"]')?.textContent).toContain('查看进度')
  await act(async () => { [...host.querySelectorAll('button')].find(button => button.textContent === '订单列表')!.click() })
  await vi.waitFor(() => expect(host.textContent).toContain('SO001'))
  expect(host.textContent).not.toContain('开始拣货')
  const view = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('SO001') && b.textContent.includes('查看进度'))
  await act(async () => { view!.click() })
  expect(host.textContent).toContain('当前路径：/pda/task/1')
  expect(api.start).not.toHaveBeenCalled()
})

test('订单列表支持真分页并显示全量总数，超过 50 个任务可加载后续页', async () => {
  const firstPage = Array.from({ length: 100 }, (_, i) => task(i + 1, 1, `SO${i + 1}`))
  const secondPage = [task(101, 2, 'SO101')]
  api.tasks
    .mockResolvedValueOnce({ list: firstPage, total: 101, page: 1, pageSize: 100 })
    .mockResolvedValueOnce({ list: secondPage, total: 101, page: 2, pageSize: 100 })
  await mount()
  await act(async () => { [...host.querySelectorAll('button')].find(button => button.textContent === '订单列表')!.click() })
  await act(async () => { await new Promise(r => setTimeout(r, 10)) })
  expect(api.tasks).toHaveBeenCalledWith({ page: 1, pageSize: 100 })
  expect(host.textContent).toContain('已显示 100 / 共 101 个任务')
  const loadMoreBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('加载更多'))
  expect(loadMoreBtn).toBeTruthy()
  await act(async () => { loadMoreBtn!.click(); await new Promise(r => setTimeout(r, 10)) })
  expect(api.tasks).toHaveBeenCalledWith({ page: 2, pageSize: 100 })
  expect(host.textContent).toContain('WT101')
  expect(host.textContent).toContain('101 个任务')
})

test('订单列表启动待分配任务失败时在页面显示具体原因', async () => {
  api.start.mockRejectedValue(new Error('任务状态已变化，请刷新后重试'))
  await mount()
  await act(async () => { [...host.querySelectorAll('button')].find(button => button.textContent === '订单列表')!.click() })
  await vi.waitFor(() => expect(host.textContent).toContain('SO001'))
  const firstStartBtn = [...host.querySelectorAll('button')].find(button => button.textContent?.includes('开始拣货'))!
  await act(async () => { firstStartBtn.click(); await new Promise(resolve => setTimeout(resolve, 10)) })
  expect(api.start).toHaveBeenCalledWith(1)
  expect(host.textContent).toContain('任务状态已变化，请刷新后重试')
})

test('商品和订单切换时立即核对进度，隐藏视图的慢请求不遮挡商品', async () => {
  let finishOrderRead!: (rows: ReturnType<typeof task>[]) => void
  api.tasks.mockReturnValueOnce(new Promise(resolve => { finishOrderRead = resolve }))
  await mount(300_000)
  expect(api.tasks).not.toHaveBeenCalled()
  expect(host.textContent).toContain('P1001')
  const switchTo = async (text: string) => {
    const button = [...host.querySelectorAll('button')].find(b => b.textContent === text)!
    await act(async () => button.click())
    await act(async () => { await new Promise(r => setTimeout(r, 15)) })
  }
  await switchTo('订单列表')
  await act(async () => { finishOrderRead([task(1, 2, 'SO101')]) })
  await vi.waitFor(() => expect(host.textContent).toContain('SO101'))
  api.skus.mockResolvedValue([sku({ totalPicked: 18.5 })])
  await switchTo('商品列表')
  expect(host.textContent).toContain('还需拣 2 个')
  api.tasks.mockResolvedValue([task(2, 2, 'SO202')])
  await switchTo('订单列表')
  expect(host.textContent).toContain('SO202')
  expect(host.textContent).not.toContain('SO101')
  expect(api.start).not.toHaveBeenCalled()
})
