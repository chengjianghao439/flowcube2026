// @vitest-environment jsdom
import { webcrypto } from 'node:crypto'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { useAuthStore } from '@/store/authStore'
import type { User } from '@/types'

// 保留真实 useCriticalPdaAction / usePendingRequests，仅隔离网络与硬件边界。
const api = vi.hoisted(() => ({ bins: vi.fn(), queue: vi.fn(), assign: vi.fn(), task: vi.fn(), sort: vi.fn(), receipt: vi.fn(), scan: null as null | ((code: string) => void) }))
vi.mock('@/hooks/useNetworkStatus', () => ({ useNetworkStatus: () => 'online' }))
vi.mock('@/hooks/usePdaFeedback', () => ({ usePdaFeedback: () => ({ flash: null, clear: vi.fn(), ok: vi.fn(), warn: vi.fn(), err: vi.fn() }) }))
vi.mock('@/api/warehouse-tasks', () => ({ getPendingSortingBinTasksApi: api.queue, getTaskByIdApi: api.task, sortDoneApi: api.sort }))
vi.mock('@/api/operation-requests', () => ({ getOperationRequestStatusApi: api.receipt }))
vi.mock('@/api/sorting-bins', () => ({ getSortingBinsApi: api.bins, autoAssignSortingBinsApi: api.assign, scanProductForSortApi: async (code: string) => ({
  taskId: code === 'P2' ? 73 : 42, taskNo: code === 'P2' ? 'WT073' : 'WT042', itemId: code === 'P2' ? 11 : 9,
  sortingBinCode: code === 'P2' ? 'B01' : 'A01', productCode: code, productName: '测试商品', sortableQty: 1, unit: '个',
}) }))
vi.mock('@/components/pda/PdaScanner', () => ({ default: ({ onScan }: { onScan: (code: string) => void }) => { api.scan = onScan; return null } }))
import Page from './sort'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
let host: HTMLDivElement
let root: Root
let client: QueryClient
let receiptResponses: ((status: { status: string; data: null }) => void)[] = []
const task42 = { id: 42, taskNo: 'WT042', status: 4, statusName: '待复核', items: [] }
const button = (text: string) => [...host.querySelectorAll('button')].find(b => b.textContent === text)
function Location() { return <output>{useLocation().pathname}</output> }
async function settle() { for (let i = 0; i < 5; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)) }) }
async function scan(code: string) { await act(async () => { api.scan?.(code) }); await settle() }
async function mount() {
  host = document.createElement('div'); document.body.appendChild(host)
  root = createRoot(host)
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  await act(async () => { root.render(<QueryClientProvider client={client}><MemoryRouter initialEntries={['/pda/sort']}><Location /><Page /></MemoryRouter></QueryClientProvider>) })
  await settle()
}
beforeEach(() => {
 Object.defineProperty(globalThis, 'crypto', { configurable: true, value: webcrypto }); Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: async (_name: string, options: unknown, fn?: (lock: object) => unknown) => (typeof options === 'function' ? options : fn!)({}) } })

  vi.clearAllMocks()
  localStorage.clear()
  useAuthStore.setState({
    user: {
      id: 901,
      roleId: 1,
      permissions: ['pda.warehouse.execute', 'sorting.bin.view', 'warehouse.task.sort', 'warehouse.task.view', 'warehouse.task.check'],
    } as unknown as User,
    token: 'test-token',
    sessionGeneration: useAuthStore.getState().sessionGeneration + 1,
  })
  api.bins.mockResolvedValue([])
  api.queue.mockResolvedValue({ list: [] })
  api.assign.mockReset().mockResolvedValue({ assignedCount: 0 })
  api.task.mockResolvedValue(task42)
  // 明确非传输错误：真实 hook 会用刚 claim 的原冻结 record 查询服务器状态。
  api.sort.mockRejectedValue(Object.assign(new Error('当前任务已进入待复核'), { code: 'TASK_STAGE_CHANGED' }))
  // claim 的共享订阅可能同时启动只读回执查询；让它仍在途，不能由并行自动查询救场。
  // 此用例必须由 run 自己持有的原冻结 record 兜底完成。
  receiptResponses = []
  api.receipt.mockImplementation(() => new Promise(resolve => { receiptResponses.push(resolve) }))
})
afterEach(async () => {
  await act(async () => { root?.unmount(); client?.clear() })
  host?.remove()
  useAuthStore.getState().logout()
  await act(async () => { receiptResponses.forEach(resolve => resolve({ status: 'pending', data: null })) })
  localStorage.clear()
})

test('任务已经待复核仍不能凭业务进度确认原请求，原键pending时保留未知', async () => {
  await mount(); await scan('P1'); await scan('A01')
  expect(api.sort).toHaveBeenCalledWith(42, [{ itemId: 9, sortedQty: 1, binCode: 'A01' }], expect.any(String), expect.objectContaining({ automaticReplay: false }))
  expect(api.task).not.toHaveBeenCalled()
  expect(button('去复核')).toBeUndefined()
  expect(host.textContent).toContain('待确认')
  await act(async () => { receiptResponses.forEach(resolve => resolve({ status: 'pending', data: null })) })
  await settle()
  expect(button('去复核')).toBeUndefined()
  expect(host.textContent).toContain('待确认')
  expect(api.sort).toHaveBeenCalledTimes(1)
})

test('原成功回执确认后的交接读取迟到，不能回写旧入口或清掉另一任务的新扫码提示', async () => {
  let resolve!: (task: typeof task42) => void
  api.task.mockImplementationOnce(() => new Promise(r => { resolve = r }))
  await mount(); await scan('P1'); await scan('A01')
  await act(async () => { receiptResponses.forEach(resolve => resolve({ status: 'success', data: { allSorted: true } } as never)) })
  await settle()
  expect(api.task).toHaveBeenCalledTimes(1)
  expect(button('去复核')).toBeUndefined()
  // 原成功回执已确认；交接读取期间发生的新扫描以新任务为准。
  await scan('P2')
  expect(host.textContent).toContain('WT073'); expect(host.textContent).toContain('B01')
  await act(async () => { resolve(task42) }); await settle()
  expect(button('去复核')).toBeUndefined()
  expect(host.textContent).toContain('WT073'); expect(host.textContent).toContain('B01')
  expect(api.sort).toHaveBeenCalledTimes(1)
  expect(host.querySelector('output')?.textContent).toBe('/pda/sort')
})

function setWaitingTask() {
  api.bins.mockResolvedValue([{ id: 5, warehouseId: 7, code: 'C05', status: 1 }])
  api.queue.mockResolvedValue({ list: [{ id: 91, warehouseId: 7, taskNo: 'WT091' }] })
}

test('只读查看空格与排队任务，刷新不触发补分', async () => {
  setWaitingTask()
  useAuthStore.setState({ user: { id: 902, roleId: 9, permissions: ['sorting.bin.view', 'warehouse.task.view'] } as User })
  await mount()
  await act(async () => button('刷新')!.click())
  await settle()
  expect(api.assign).not.toHaveBeenCalled()
  expect(host.textContent).toContain('WT091')
})

test('排队标题显示本仓总数，首批明细截断有提示，刷新回一页时撤下提示', async () => {
  const list = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, warehouseId: 7, taskNo: 'WT-' + (i + 1) }))
  api.bins.mockResolvedValue([])
  api.queue.mockResolvedValue({ list, pagination: { page: 1, pageSize: 100, total: 101 } })
  await mount()
  expect(host.textContent).toContain('等待空闲分拣格（101 单）')
  expect(host.textContent).toContain('仅显示前 100 单')
  expect(host.textContent).toContain('WT-100')
  expect(api.queue).toHaveBeenCalledTimes(1)
  api.queue.mockResolvedValue({ list, pagination: { page: 1, pageSize: 100, total: 100 } })
  await act(async () => button('刷新')!.click())
  await settle()
  expect(host.textContent).toContain('等待空闲分拣格（100 单）')
  expect(host.textContent).not.toContain('仅显示前')
  expect(api.assign).not.toHaveBeenCalled()
})

test('补分断网后保留排队单，手动刷新和轮询重试沿用原键，成功后停止', async () => {
  setWaitingTask()
  api.assign.mockRejectedValueOnce(new Error('超时')).mockRejectedValueOnce(new Error('超时')).mockImplementationOnce(async () => {
    api.queue.mockResolvedValue({ list: [] })
    return { assignedCount: 1 }
  })
  await mount()
  expect(api.assign).toHaveBeenCalledOnce()
  expect(host.textContent).toContain('WT091')
  expect(host.textContent).toContain('补分失败')
  const key = api.assign.mock.calls[0][0]
  expect(key).toEqual(expect.any(String))
  await act(async () => button('刷新')!.click())
  await settle()
  expect(api.assign).toHaveBeenCalledTimes(2)
  expect(api.assign.mock.calls[1][0]).toBe(key)
  // 模拟下一轮定时查询完成，任务与格位完全没有变化。
  await act(async () => client.refetchQueries())
  await settle()
  expect(api.assign).toHaveBeenCalledTimes(3)
  expect(api.assign.mock.calls[2][0]).toBe(key)
  expect(host.textContent).not.toContain('WT091')
  expect(host.textContent).not.toContain('补分失败')
})

test('补分成功后刷新仍读到同一批数据时，不循环提交', async () => {
  setWaitingTask()
  api.assign.mockResolvedValueOnce({ assignedCount: 1 })
  await mount()
  await settle()
  expect(api.queue).toHaveBeenCalledTimes(2)
  expect(api.assign).toHaveBeenCalledOnce()
})

test('自动补分跳过首尾空白的旧编号，内部空格仍是正常空位', async () => {
  setWaitingTask()
  const legacy = [{ id: 5, warehouseId: 7, code: '\u3000C05', status: 1 }]
  api.bins.mockResolvedValue(legacy)
  await mount()
  await settle()
  expect(host.textContent).toContain('可分配 0')
  expect(host.textContent).toContain('核对')
  expect(api.assign).not.toHaveBeenCalled()
  api.bins.mockResolvedValue([...legacy, { id: 6, warehouseId: 7, code: 'C 06', status: 1 }])
  await act(async () => button('刷新')!.click())
  await settle()
  expect(host.textContent).toContain('可分配 1')
  expect(api.assign).toHaveBeenCalledTimes(1)
})
