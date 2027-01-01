// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import PdaSortPage from './sort'
import PdaSortBinDetailPage from './sort-bin-detail'
import type { SortingBin, SortingBinDetail } from '@/api/sorting-bins'

const api = vi.hoisted(() => ({
  bins: vi.fn(),
  detail: vi.fn(),
  scan: vi.fn(),
}))

vi.mock('@/api/sorting-bins', () => ({
  getSortingBinsApi: api.bins,
  getSortingBinDetailApi: api.detail,
  scanProductForSortApi: api.scan,
}))
vi.mock('@/api/warehouse-tasks', () => ({
  getTaskByIdApi: vi.fn(),
  sortDoneApi: vi.fn(),
}))
vi.mock('@/hooks/useCriticalPdaAction', () => ({
  useCriticalPdaAction: () => ({
    networkStatus: 'online',
    submitBlocked: false,
    blockedReason: null,
    pendingRecord: null,
    confirming: false,
    phase: 'idle',
    phaseMessage: null,
    lastErrorMessage: null,
    run: vi.fn(),
    confirmPending: vi.fn(),
    clearPending: vi.fn(),
    clearError: vi.fn(),
  }),
}))
vi.mock('@/hooks/usePdaFeedback', () => ({
  usePdaFeedback: () => ({ flash: null, clear: vi.fn(), ok: vi.fn(), warn: vi.fn(), err: vi.fn() }),
}))
vi.mock('@/components/pda/PdaScanner', () => ({ default: () => null }))

const BIN_LIST: SortingBin[] = [
  {
    id: 1, code: 'S01', warehouseId: 1, status: 2, statusName: '占用',
    currentTaskId: 11, currentTaskNo: 'WT20261209001', currentTaskPriority: 1, customerName: '杭州智联工贸有限公司',
    pickStage: 'partial', totalRequired: 20, totalPicked: 15, totalSorted: 10,
    remark: null, capacity: null, createdAt: '2026-12-09T00:00:00Z', updatedAt: '2026-12-09T00:00:00Z',
  },
  {
    id: 3, code: 'S02', warehouseId: 1, status: 2, statusName: '占用',
    currentTaskId: 12, currentTaskNo: 'WT20261209002', customerName: '苏州宏达机电贸易行',
    pickStage: 'done', totalRequired: 10, totalPicked: 10, totalSorted: 0,
    remark: null, capacity: null, createdAt: '2026-12-09T00:00:00Z', updatedAt: '2026-12-09T00:00:00Z',
  },
  {
    id: 4, code: 'S03', warehouseId: 1, status: 2, statusName: '占用',
    currentTaskId: 13, currentTaskNo: 'WT20261209003', customerName: '宁波海川供应链',
    pickStage: 'not_started', totalRequired: 8, totalPicked: 0, totalSorted: 0,
    remark: null, capacity: null, createdAt: '2026-12-09T00:00:00Z', updatedAt: '2026-12-09T00:00:00Z',
  },
  {
    id: 2, code: 'S10', warehouseId: 1, status: 1, statusName: '空闲',
    currentTaskId: null, currentTaskNo: null, customerName: null,
    pickStage: null, totalRequired: 0, totalPicked: 0, totalSorted: 0,
    remark: null, capacity: null, createdAt: '2026-12-09T00:00:00Z', updatedAt: '2026-12-09T00:00:00Z',
  },
]

const BIN_DETAIL: SortingBinDetail = {
  bin: BIN_LIST[0],
  task: {
    id: 11,
    taskNo: 'WT20261209001',
    taskType: 'sale_out',
    saleOrderId: 101,
    saleOrderNo: 'SL20261209001',
    customerName: '杭州智联工贸有限公司',
    warehouseId: 1,
    warehouseName: '预览主仓',
    status: 3,
    statusName: '待分拣',
    priority: 1,
    remark: null,
    createdAt: '2026-12-09T00:00:00Z',
  },
  summary: {
    totalRequired: 20,
    totalPicked: 15,
    totalSorted: 10,
    totalPendingSort: 5,
    totalUnpicked: 5,
  },
  orderItems: [
    {
      itemId: 501, productId: 1, productCode: 'P000001', productName: '304不锈钢内六角螺栓',
      unit: '盒', articleNumber: 'WJ-M830', spec: 'M8×30mm', color: '本色',
      requiredQty: 10, pickedQty: 10, sortedQty: 10, checkedQty: 0, unpickedQty: 0, pendingSortQty: 0,
    },
    {
      itemId: 502, productId: 2, productCode: 'P000002', productName: '高强度尼龙扎带',
      unit: '包', articleNumber: null, spec: '5×300mm', color: '黑色',
      requiredQty: 10, pickedQty: 5, sortedQty: 0, checkedQty: 0, unpickedQty: 5, pendingSortQty: 5,
    },
  ],
  sortedRecords: [
    {
      id: 901, containerId: 301, barcode: 'I000002',
      productId: 1, productCode: 'P000001', productName: '304不锈钢内六角螺栓',
      unit: '盒', articleNumber: 'WJ-M830', spec: 'M8×30mm', color: '本色',
      qty: 10, isPickLabel: false, isLegacyProductSort: false,
      sorterId: 2, sorterName: '李分拣', pickerName: '张拣货',
      sortedAt: '2026-12-09T00:05:00Z', pickedAt: '2026-12-09T00:02:00Z',
    },
  ],
  pendingSortRecords: [
    {
      itemId: 502, containerId: 302, barcode: 'I000099',
      productId: 2, productCode: 'P000002', productName: '高强度尼龙扎带',
      unit: '包', articleNumber: null, spec: '5×300mm', color: '黑色',
      qty: 5, isPickLabel: true, locationCode: 'A01-02',
      pickerId: 3, pickerName: '王拣货', pickedAt: '2026-12-09T00:08:00Z',
    },
  ],
}

function RouteEcho() {
  const loc = useLocation()
  return <p>当前路由：{loc.pathname}{loc.search}</p>
}

let host: HTMLDivElement
let root: Root | null = null
let qc: QueryClient

async function settle(ms = 15, rounds = 3) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => { await new Promise(r => setTimeout(r, ms)) })
  }
}

async function mount(initialEntry: string, staleTime = 0) {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0, staleTime } } })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => {
    root!.render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={[initialEntry]}>
          <Routes>
            <Route path="/pda/sort" element={<PdaSortPage />} />
            <Route path="/pda/sort/bin/:binId" element={<PdaSortBinDetailPage />} />
            <Route path="/pda/check/:id" element={<RouteEcho />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    )
  })
  await settle()
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.resetAllMocks()
  api.bins.mockResolvedValue(BIN_LIST)
  api.detail.mockResolvedValue(BIN_DETAIL)
})

afterEach(async () => {
  await act(async () => { root?.unmount(); qc?.clear() })
  host?.remove()
  root = null
})

test('分拣页点击占用分拣格直接进入分拣格明细页，展示订单、已入格及未入格拣货人', async () => {
  await mount('/pda/sort')
  const binBtn = host.querySelector<HTMLButtonElement>('button[aria-label="查看分拣格 S01 明细"]')
  expect(binBtn).not.toBeNull()
  expect(binBtn!.dataset.pickStage).toBe('partial')
  expect(binBtn!.dataset.urgent).toBe('true')
  expect(binBtn!.textContent).toContain('急')
  expect(binBtn!.className).toContain('bg-warning/10')
  const doneBtn = host.querySelector<HTMLButtonElement>('button[aria-label="查看分拣格 S02 明细"]')
  expect(doneBtn?.dataset.pickStage).toBe('done')
  expect(doneBtn?.className).toContain('bg-success/10')
  const notStartedBtn = host.querySelector<HTMLButtonElement>('button[aria-label="查看分拣格 S03 明细"]')
  expect(notStartedBtn?.dataset.pickStage).toBe('not_started')
  expect(notStartedBtn?.className).toContain('bg-destructive/10')
  // 空闲格不可点击
  expect(host.querySelector('button[aria-label="查看分拣格 S10 明细"]')).toBeNull()

  await act(async () => { binBtn!.click() })
  await settle()

  expect(api.detail).toHaveBeenCalledWith(1)
  expect(host.textContent).toContain('分拣格 S01')
  expect(host.textContent).toContain('销售单 SL20261209001')
  expect(host.textContent).toContain('加急')
  expect(host.textContent).toContain('未取货明细')
  expect(host.textContent).toContain('未取货 5 包')
  expect(host.textContent).toContain('已拿货未放入分拣格')
  expect(host.textContent).toContain('拣货人：王拣货')
  expect(host.textContent).toContain('取货码 I000099')
  expect(host.textContent).toContain('已放入分拣格')
  expect(host.textContent).toContain('分拣人：李分拣')
  expect(host.textContent).toContain('整箱 I000002')
  expect(host.textContent).not.toContain('订单商品明细')
  expect(host.textContent).toContain('304不锈钢内六角螺栓')
  expect(host.textContent).toContain('高强度尼龙扎带')
})

test('分拣格明细页支持切换未取货/待入格/已入格分类并一键去分拣本单', async () => {
  await mount('/pda/sort/bin/1')
  const unpickedTab = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('未取货 1'))
  expect(unpickedTab).toBeDefined()
  await act(async () => { unpickedTab!.click() })
  expect(host.textContent).toContain('未取货 5 包')
  expect(host.textContent).not.toContain('分拣人：李分拣')

  const pendingTab = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('待入格 1'))
  expect(pendingTab).toBeDefined()
  await act(async () => { pendingTab!.click() })
  expect(host.textContent).toContain('拣货人：王拣货')
  expect(host.textContent).not.toContain('分拣人：李分拣')

  const goSort = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('去分拣入格'))
  expect(goSort).toBeDefined()
  await act(async () => { goSort!.click() })
  await settle()
  expect(host.textContent).toContain('分拣复核')
  expect(host.textContent).not.toContain('退出本单分拣')
})

test('空闲分拣格展示空闲提示页', async () => {
  api.detail.mockResolvedValueOnce({
    bin: BIN_LIST[3],
    task: null,
    summary: { totalRequired: 0, totalPicked: 0, totalSorted: 0, totalPendingSort: 0, totalUnpicked: 0 },
    orderItems: [],
    sortedRecords: [],
    pendingSortRecords: [],
  })
  await mount('/pda/sort/bin/2')
  expect(host.textContent).toContain('分拣格 S10 当前空闲')
})

test('首尾空白旧格显示核对提醒，空格不能提示等待分配', async () => {
  api.detail.mockResolvedValueOnce({ ...BIN_DETAIL, bin: { ...BIN_LIST[3], code: 'S10 ' }, task: null })
  await mount('/pda/sort/bin/2')
  expect(host.textContent).toContain('核对')
  expect(host.textContent).not.toContain('当前空闲')
  expect(host.textContent).not.toContain('分配到该格')
})

test('旧格有占用时仍可查看原单与进度', async () => {
  api.detail.mockResolvedValueOnce({ ...BIN_DETAIL, bin: { ...BIN_LIST[0], code: ' S01' } })
  await mount('/pda/sort/bin/1')
  expect(host.textContent).toContain('核对')
  expect(host.textContent).toContain(BIN_DETAIL.task!.taskNo)
  expect(host.textContent).toContain('待入格 1')
})

test('分拣格汇总按实际单位展示，页签明确商品种数和记录笔数', async () => {
  await mount('/pda/sort/bin/1')
  expect(host.textContent).toContain('未取货 1 种')
  expect(host.textContent).toContain('待入格 1 笔')
  expect(host.textContent).toContain('已入格 1 笔')
  expect(host.textContent).toContain('10 盒 + 10 包')
})

test('回到分拣格立即读取新任务，换单后不沿用旧分类和旧入口', async () => {
  await mount('/pda/sort/bin/1', 300_000)
  const tab = [...host.querySelectorAll('button')].find(b => b.textContent?.startsWith('已入格'))!
  await act(async () => tab.click())
  expect(tab.getAttribute('aria-pressed')).toBe('true')
  api.detail.mockResolvedValue({ ...BIN_DETAIL, task: { ...BIN_DETAIL.task, id: 32, saleOrderNo: 'SL-NEW' } })
  await act(async () => { document.dispatchEvent(new Event('visibilitychange', { bubbles: true })) })
  await settle()
  expect(api.detail).toHaveBeenCalledTimes(2)
  expect(host.textContent).toContain('SL-NEW')
  expect(host.textContent).not.toContain(BIN_DETAIL.task!.saleOrderNo)
  expect(host.querySelector('button[aria-pressed=true]')?.textContent).toBe('全部')
  expect(host.textContent).toContain('已更换任务')
  expect(api.scan).not.toHaveBeenCalled()
})

test('分拣格重读失败不沿用旧客户、进度和作业入口，重试后恢复', async () => {
  await mount('/pda/sort/bin/1')
  api.detail.mockRejectedValueOnce(new Error('暂时无法读取'))
  await act(async () => { await qc.refetchQueries({ queryKey: ['pda-sorting-bin-detail'] }) })
  await settle()
  expect(host.textContent).not.toContain(BIN_DETAIL.task!.customerName)
  expect(host.textContent).not.toContain('空闲')
  expect(host.textContent).toContain('进度待核对')
  expect(host.textContent).not.toMatch(/去分拣入格|查看分拣进度/)
  const retry = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('重试'))!
  await act(async () => retry.click())
  await settle()
  expect(host.textContent).toContain(BIN_DETAIL.task!.saleOrderNo)
})

test('同格同单的自动更新保留当前分类', async () => {
  await mount('/pda/sort/bin/1', 300_000)
  const tab = [...host.querySelectorAll('button')].find(b => b.textContent?.startsWith('已入格'))!
  await act(async () => tab.click())
  vi.useFakeTimers()
  try {
    await act(async () => { await qc.refetchQueries({ queryKey: ['pda-sorting-bin-detail'] }) })
    const previous = api.detail.mock.calls.length
    await act(async () => { await vi.advanceTimersByTimeAsync(15_050) })
    expect(api.detail).toHaveBeenCalledTimes(previous + 1)
    expect(tab.getAttribute('aria-pressed')).toBe('true')
    expect(host.textContent).not.toContain('已更换任务')
  } finally { vi.useRealTimers() }
})

test('同格任务已释放，刷新后不再显示原订单和操作按钮', async () => {
  await mount('/pda/sort/bin/1', 300_000)
  expect(host.textContent).toContain(BIN_DETAIL.task!.saleOrderNo)
  api.detail.mockResolvedValueOnce({ ...BIN_DETAIL, task: null, orderItems: [], pendingSortRecords: [] })
  await act(async () => { document.dispatchEvent(new Event('visibilitychange', { bubbles: true })) })
  await settle()
  expect(host.textContent).toContain('当前空闲')
  expect(host.textContent).not.toContain(BIN_DETAIL.task!.saleOrderNo)
  expect(host.textContent).not.toMatch(/去分拣入格|查看分拣进度|已更换任务/)
  expect(api.scan).not.toHaveBeenCalled()
})
