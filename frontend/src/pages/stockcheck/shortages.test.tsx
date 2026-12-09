// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

const mockApi = vi.hoisted(() => ({
  list: vi.fn(),
  detail: vi.fn(),
  convert: vi.fn(),
  dismiss: vi.fn(),
}))

vi.mock('@/api/warehouse-tasks', () => ({
  getShortagesListApi: mockApi.list,
  getShortageDetailApi: mockApi.detail,
  convertShortagesToStockcheckDraftApi: mockApi.convert,
  dismissShortageApi: mockApi.dismiss,
}))

vi.mock('@/hooks/usePermission', () => ({
  usePermission: () => ({ can: () => true }),
}))

vi.mock('@/hooks/useWarehouses', () => ({
  useWarehousesActive: () => ({ data: [{ id: 1, name: '主仓' }, { id: 2, name: '二号仓' }] }),
}))

vi.mock('@/lib/toast', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}))

import PickShortagesPage from './shortages'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

let root: Root | undefined
let host: HTMLDivElement
let qc: QueryClient

beforeEach(() => {
  vi.clearAllMocks()
  mockApi.list.mockResolvedValue({
    list: [
      {
        id: 11,
        taskId: 101,
        taskNo: 'WT20261209001',
        saleOrderId: 50,
        saleOrderNo: 'SL20261209001',
        taskItemId: 201,
        warehouseId: 1,
        warehouseName: '主仓',
        productId: 301,
        productCode: 'P0001',
        productName: '304不锈钢内六角螺栓',
        articleNumber: null,
        spec: 'M8',
        color: null,
        unit: '盒',
        requiredQty: 10,
        pickedQty: 0,
        shortageQty: 10,
        reasonType: 'missing',
        reasonLabel: '实物短缺',
        remark: '货架空位',
        status: 1,
        statusLabel: '待审查',
        reportedBy: 2,
        reportedByName: '拣货员A',
        resolvedBy: null,
        resolvedByName: null,
        resolvedAt: null,
        resolutionRemark: null,
        stockcheckId: null,
        stockcheckNo: null,
        stockcheckStatus: null,
        stockcheckStatusName: null,
        createdAt: '2026-12-09T03:00:00Z',
      },
    ],
    pagination: { page: 1, pageSize: 20, total: 1 },
    counts: { pending: 1, converted: 0, dismissed: 0, total: 1 },
  })
  mockApi.detail.mockResolvedValue({
    id: 11,
    taskId: 101,
    taskNo: 'WT20261209001',
    saleOrderId: 50,
    saleOrderNo: 'SL20261209001',
    taskItemId: 201,
    warehouseId: 1,
    warehouseName: '主仓',
    productId: 301,
    productCode: 'P0001',
    productName: '304不锈钢内六角螺栓',
    articleNumber: null,
    spec: 'M8',
    color: null,
    unit: '盒',
    requiredQty: 10,
    pickedQty: 0,
    shortageQty: 10,
    reasonType: 'missing',
    reasonLabel: '实物短缺',
    remark: '货架空位',
    status: 1,
    statusLabel: '待审查',
    reportedBy: 2,
    reportedByName: '拣货员A',
    resolvedBy: null,
    resolvedByName: null,
    resolvedAt: null,
    resolutionRemark: null,
    stockcheckId: null,
    stockcheckNo: null,
    stockcheckStatus: null,
    stockcheckStatusName: null,
    createdAt: '2026-12-09T03:00:00Z',
    stockSnapshot: {
      bookQty: 20,
      unlockedQty: 20,
      containerCount: 1,
      containers: [
        { id: 88, barcode: 'I000088', containerType: 1, remainingQty: 20, locationCode: 'A01-01', lockedByTaskId: null, lockedTaskNo: null },
      ],
    },
  })
  mockApi.convert.mockResolvedValue({
    stockcheckId: 901,
    checkNo: 'SC20261209001',
    warehouseId: 1,
    warehouseName: '主仓',
    shortageCount: 1,
    productCount: 1,
  })
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root?.unmount())
  root = undefined
  host?.remove()
})

const flush = async () => {
  await act(async () => { await new Promise(r => setTimeout(r, 30)) })
}

test('拣货异常审查页展示待审查记录，点进审查可查看库存快照并一键转为盘点任务草稿', async () => {
  act(() => {
    root!.render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <PickShortagesPage />
        </MemoryRouter>
      </QueryClientProvider>,
    )
  })
  await flush()
  expect(host.textContent).toContain('拣货异常记录')
  expect(host.textContent).toContain('待审查')
  expect(host.textContent).toContain('304不锈钢内六角螺栓')
  expect(host.querySelector('input[aria-label="选择当前结果中所有可选行"]')).toBeTruthy()

  const reviewBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes('审查处理')) as HTMLButtonElement
  expect(reviewBtn).toBeTruthy()
  await act(async () => { reviewBtn.click() })
  await flush()

  expect(document.body.textContent).toContain('I000088')
  expect(document.body.textContent).toContain('A01-01')

  const convertBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('转为盘点任务草稿')) as HTMLButtonElement
  expect(convertBtn).toBeTruthy()
  await act(async () => { convertBtn.click() })
  await flush()

  expect(mockApi.convert).toHaveBeenCalledWith(
    expect.objectContaining({ shortageIds: [11] }),
    expect.any(String),
  )
  expect(host.textContent).toContain('SC20261209001')
})
