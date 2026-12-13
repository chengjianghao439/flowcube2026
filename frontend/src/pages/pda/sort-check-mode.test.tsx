// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import PdaSortPage from './sort'
import PdaSortBinDetailPage from './sort-bin-detail'
import { useAuthStore } from '@/store/authStore'
import { PERMISSIONS } from '@/lib/permission-codes'
import type { SortingBin, SortingBinDetail } from '@/api/sorting-bins'
import type { WarehouseTask } from '@/api/warehouse-tasks'

const api = vi.hoisted(() => ({
  bins: vi.fn(),
  binDetail: vi.fn(),
  tasks: vi.fn(),
  taskById: vi.fn(),
  submitCheckScan: vi.fn(),
  scannerOnScan: null as null | ((code: string) => Promise<unknown> | unknown),
}))

vi.mock('@/api/sorting-bins', () => ({
  getSortingBinsApi: api.bins,
  getSortingBinDetailApi: api.binDetail,
  scanProductForSortApi: vi.fn(),
}))

vi.mock('@/api/warehouse-tasks', () => ({
  getTasksApi: api.tasks,
  getTaskByIdApi: api.taskById,
  sortDoneApi: vi.fn(),
  submitCheckScanApi: api.submitCheckScan,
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
    run: async (exec: (key: string) => Promise<unknown>) => ({
      kind: 'confirmed',
      requestKey: 'req-check-1',
      data: await exec('req-check-1'),
    }),
    confirmPending: vi.fn(),
    clearPending: vi.fn(),
    clearError: vi.fn(),
  }),
}))

vi.mock('@/hooks/usePdaFeedback', () => ({
  usePdaFeedback: () => ({ flash: null, clear: vi.fn(), ok: vi.fn(), warn: vi.fn(), err: vi.fn() }),
}))

vi.mock('@/components/pda/PdaScanner', () => ({
  default: ({ onScan, placeholder }: { onScan: (code: string) => Promise<unknown>; placeholder?: string }) => {
    api.scannerOnScan = onScan
    return <div data-testid="mock-scanner">{placeholder}</div>
  },
}))

const CHECKING_TASK: WarehouseTask = {
  id: 33,
  taskNo: 'WT20261209033',
  taskType: 'sale_out',
  saleOrderId: 203,
  saleOrderNo: 'SL20261209033',
  customerId: 10,
  customerName: '宁波海川供应链',
  warehouseId: 1,
  warehouseName: '预览主仓',
  sortingBinCode: 'S03',
  status: 4,
  statusName: '待复核',
  priority: 1,
  priorityName: '加急',
  assignedTo: null,
  assignedName: null,
  expectedShipDate: null,
  remark: null,
  shippedAt: null,
  createdAt: '2026-12-09T00:00:00Z',
  updatedAt: '2026-12-09T00:00:00Z',
  items: [
    {
      id: 701,
      productId: 1,
      productCode: 'P000001',
      productName: '304不锈钢内六角螺栓',
      unit: '盒',
      articleNumber: 'WJ-M830',
      spec: 'M8×30mm',
      color: '本色',
      requiredQty: 10,
      pickedQty: 10,
      checkedQty: 0,
    },
  ],
}

const BIN_LIST: SortingBin[] = [
  {
    id: 3, code: 'S03', warehouseId: 1, status: 2, statusName: '占用',
    currentTaskId: 33, currentTaskNo: 'WT20261209033', customerName: '宁波海川供应链',
    pickStage: 'done', totalRequired: 10, totalPicked: 10, totalSorted: 10,
    remark: null, capacity: null, createdAt: '2026-12-09T00:00:00Z', updatedAt: '2026-12-09T00:00:00Z',
  },
]

const BIN_DETAIL_CHECKING: SortingBinDetail = {
  bin: BIN_LIST[0],
  task: {
    id: 33,
    taskNo: 'WT20261209033',
    taskType: 'sale_out',
    saleOrderId: 203,
    saleOrderNo: 'SL20261209033',
    customerName: '宁波海川供应链',
    warehouseId: 1,
    warehouseName: '预览主仓',
    status: 4,
    statusName: '待复核',
    priority: 2,
    remark: null,
    createdAt: '2026-12-09T00:00:00Z',
  },
  summary: {
    totalRequired: 10,
    totalPicked: 10,
    totalSorted: 10,
    totalPendingSort: 0,
    totalUnpicked: 0,
  },
  orderItems: [
    {
      itemId: 701, productId: 1, productCode: 'P000001', productName: '304不锈钢内六角螺栓',
      unit: '盒', articleNumber: 'WJ-M830', spec: 'M8×30mm', color: '本色',
      requiredQty: 10, pickedQty: 10, sortedQty: 10, checkedQty: 0, unpickedQty: 0, pendingSortQty: 0,
    },
  ],
  sortedRecords: [],
  pendingSortRecords: [],
}

function PackRouteEcho() {
  const loc = useLocation()
  return <p>打包页面：{loc.pathname}</p>
}

let host: HTMLDivElement
let root: Root | null = null
let qc: QueryClient

async function settle(ms = 15, rounds = 4) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => { await new Promise(r => setTimeout(r, ms)) })
  }
}

async function mount(initialEntry: string) {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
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
            <Route path="/pda/pack/:id" element={<PackRouteEcho />} />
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
  api.scannerOnScan = null
  useAuthStore.setState({
    user: {
      id: 1,
      username: 'checker',
      realName: '复核员',
      roleId: 52,
      roleCode: 'preset_warehouse_reviewer',
      permissions: [
        PERMISSIONS.PDA_WAREHOUSE_EXECUTE,
        PERMISSIONS.SORTING_BIN_VIEW,
        PERMISSIONS.WAREHOUSE_TASK_VIEW,
        PERMISSIONS.WAREHOUSE_TASK_CHECK,
        PERMISSIONS.WAREHOUSE_TASK_PACK,
      ],
    },
  } as never)
  api.bins.mockResolvedValue(BIN_LIST)
  api.binDetail.mockResolvedValue(BIN_DETAIL_CHECKING)
  api.tasks.mockResolvedValue({ list: [CHECKING_TASK], total: 1 })
  api.taskById.mockResolvedValue(CHECKING_TASK)
  api.submitCheckScan.mockResolvedValue({ id: 9001, allChecked: true, itemId: 701, qty: 10 })
})

afterEach(async () => {
  await act(async () => { root?.unmount(); qc?.clear() })
  host?.remove()
  root = null
  useAuthStore.setState({ user: null } as never)
})

test('查验员在分拣、复核两个标签只看到进度入口', async () => {
  useAuthStore.setState({ user: {
    ...useAuthStore.getState().user!,
    permissions: [PERMISSIONS.PDA_WAREHOUSE_EXECUTE, PERMISSIONS.WAREHOUSE_TASK_VIEW, PERMISSIONS.SORTING_BIN_VIEW],
  } })
  await mount('/pda/sort')
  expect(host.textContent).not.toContain('扫描分拣格条码')
  const progress = [...host.querySelectorAll('button')].find(button => button.textContent?.includes('复核进度'))
  await act(async () => { progress!.click() })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
  expect(host.textContent).toContain('查看进度 →')
  expect(host.textContent).not.toContain('核对确认 →')
  expect(api.submitCheckScan).not.toHaveBeenCalled()
})

test('分拣复核页切换至复核确认，扫分拣格 S03 锁定订单并扫箱码完成复核解锁装箱', async () => {
  await mount('/pda/sort')

  expect(host.textContent).toContain('待复核订单')
  const sortTab = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('分拣进度'))
  await act(async () => { sortTab!.click() })
  await settle()
  expect(host.querySelector('[data-testid="mock-scanner"]')).toBeNull()
  const checkTab = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('复核确认'))
  expect(checkTab).toBeDefined()
  await act(async () => { checkTab!.click() })
  await settle()

  expect(api.tasks).toHaveBeenCalledWith({ status: 4, pageSize: 200 })
  expect(host.textContent).toContain('S03')
  expect(host.textContent).toContain('SL20261209033')
  expect(host.textContent).toContain('加急')

  // 扫分拣格码 S03 快速进入该单复核
  await act(async () => { await api.scannerOnScan?.('S03') })
  await settle()

  expect(api.taskById).toHaveBeenCalledWith(33)
  expect(host.textContent).toContain('复核确认进度')
  expect(host.textContent).toContain('304不锈钢内六角螺栓')

  // 扫整箱码 I000002 完成复核确认
  await act(async () => { await api.scannerOnScan?.('I000002') })
  await settle()

  expect(api.submitCheckScan).toHaveBeenCalledWith(33, 'I000002', 'req-check-1')
  expect(host.textContent).toContain('复核无误，可进行装箱')

  const packBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('去打包装箱'))
  expect(packBtn).toBeDefined()
  await act(async () => { packBtn!.click() })
  await settle()
  expect(host.textContent).toContain('打包页面：/pda/pack/33')
})

test('分拣格明细页对「待复核」订单点击去复核确认，直达分拣复核页并按条码展示未确认/已确认两态筛选', async () => {
  api.taskById.mockResolvedValueOnce({
    ...CHECKING_TASK,
    checkBarcodes: [
      {
        containerId: 301, barcode: 'I000002', itemId: 701,
        productId: 1, productCode: 'P000001', productName: '304不锈钢内六角螺栓',
        unit: '盒', articleNumber: 'WJ-M830', spec: 'M8×30mm', color: '本色',
        isPickLabel: false, qty: 6, confirmed: false, checkerName: null, checkedAt: null,
      },
      {
        containerId: 302, barcode: 'I000099', itemId: 701,
        productId: 1, productCode: 'P000001', productName: '304不锈钢内六角螺栓',
        unit: '盒', articleNumber: 'WJ-M830', spec: 'M8×30mm', color: '本色',
        isPickLabel: true, qty: 4, confirmed: true, checkerName: '李复核', checkedAt: '2026-12-09T02:18:00Z',
      },
    ],
  })

  await mount('/pda/sort/bin/3')

  const goCheckBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('去复核确认'))
  expect(goCheckBtn).toBeDefined()
  await act(async () => { goCheckBtn!.click() })
  await settle()

  expect(api.taskById).toHaveBeenCalledWith(33)
  expect(host.textContent).toContain('复核确认进度')
  expect(host.textContent).toContain('1 / 2 码 (50%)')
  expect(host.textContent).toContain('分拣格 S03')
  expect(host.textContent).not.toContain('部分确认')
  expect(host.querySelector('section[aria-label="未确认"]')?.textContent).toContain('整箱 I000002')
  // 已确认默认折叠，不占据首屏；点击展开后可查看复核人与时间
  expect(host.querySelector('section[aria-label="已确认"]')).toBeNull()

  const confirmedBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('已确认'))
  expect(confirmedBtn).toBeDefined()
  await act(async () => { confirmedBtn!.click() })
  expect(host.querySelector('section[aria-label="已确认"]')?.textContent).toContain('取货码 I000099')
  expect(host.querySelector('section[aria-label="已确认"]')?.textContent).toContain('复核人：李复核')
})
