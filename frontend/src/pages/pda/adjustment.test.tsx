// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  pendingRequests: vi.fn(),
  pendingAdjustments: vi.fn(),
  reqError: false,
  adjError: false,
  reqRefetch: vi.fn().mockResolvedValue(undefined),
  adjRefetch: vi.fn().mockResolvedValue(undefined),
  approveRequest: vi.fn(),
  rejectRequest: vi.fn(),
  ok: vi.fn(),
  err: vi.fn(),
  warn: vi.fn(),
  navigate: vi.fn(),
}))

vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router-dom')>()
  return { ...actual, useNavigate: () => mocks.navigate }
})

vi.mock('@/hooks/usePdaFeedback', () => ({
  usePdaFeedback: () => ({ flash: null, ok: mocks.ok, err: mocks.err, warn: mocks.warn }),
}))

vi.mock('@/hooks/usePermission', () => ({
  usePermission: () => ({ can: () => true }),
}))

vi.mock('@/hooks/useNetworkStatus', () => ({
  useNetworkStatus: () => 'online',
}))

vi.mock('@/hooks/usePdaAdjustment', () => ({
  usePdaPendingAdjustmentRequests: () => ({
    data: mocks.reqError ? undefined : mocks.pendingRequests(),
    isLoading: false,
    isFetching: false,
    isError: mocks.reqError,
    refetch: mocks.reqRefetch,
  }),
  usePdaPendingAdjustments: () => ({
    data: mocks.adjError ? undefined : mocks.pendingAdjustments(),
    isLoading: false,
    isFetching: false,
    isError: mocks.adjError,
    refetch: mocks.adjRefetch,
  }),
  usePdaAdjustmentDetail: () => ({ data: null, isLoading: false, isError: false, refetch: vi.fn() }),
}))

vi.mock('@/api/warehouse-tasks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/warehouse-tasks')>()
  return {
    ...actual,
    approveAdjustmentRequestApi: mocks.approveRequest,
    rejectAdjustmentRequestApi: mocks.rejectRequest,
  }
})

import PdaAdjustmentPage from './adjustment'

const SAMPLE_REQUEST = {
  id: 88,
  requestNo: 'ADR20261208001',
  saleOrderId: 101,
  saleOrderNo: 'SO20261208001',
  warehouseTaskId: 201,
  taskNo: 'WT20261208001',
  taskStatus: 2,
  warehouseId: 1,
  warehouseName: '一号仓',
  customerName: '测试客户',
  status: 1,
  statusName: '待PDA审批',
  diffSnapshot: {
    oldTotal: 100,
    newTotal: 60,
    items: [
      {
        productId: 10,
        productCode: 'SP001',
        productName: '热销阀门',
        unit: '个',
        oldQty: 10,
        newQty: 6,
        delta: -4,
        oldPrice: 10,
        newPrice: 10,
        changeType: 'decrease' as const,
      },
    ],
  },
  reason: '客户临时减少 4 个',
  requestedBy: 5,
  requestedByName: '销售小王',
  requestedAt: '2026-12-08 00:10:00',
  reviewedBy: null,
  reviewedByName: null,
  reviewedAt: null,
  reviewRemark: null,
  adjustmentId: null,
  adjustmentNo: null,
}

describe('PDA 改单确认 — 待审批改单申请审批交互', () => {
  let host: HTMLDivElement
  let root: Root
  let qc: QueryClient

  beforeEach(() => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    vi.clearAllMocks()
    mocks.pendingRequests.mockReturnValue([SAMPLE_REQUEST])
    mocks.pendingAdjustments.mockReturnValue([])
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  })

  afterEach(async () => {
    await act(async () => { root.unmount() })
    host.remove()
  })

  async function renderPage() {
    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <MemoryRouter initialEntries={['/pda/adjustments']}>
            <Routes>
              <Route path="/pda/adjustments" element={<PdaAdjustmentPage />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      )
    })
  }

  function findButton(label: string) {
    const btn = [...document.querySelectorAll('button')].find(b => b.textContent?.includes(label))
    expect(btn, `应存在按钮「${label}」`).toBeDefined()
    return btn as HTMLButtonElement
  }

  test('展示待审批改单申请的改前/改后对比，同意修改后若需物理归还自动跳转到拆箱归还页', async () => {
    mocks.approveRequest.mockResolvedValueOnce({
      id: 88,
      requestNo: 'ADR20261208001',
      saleOrderId: 101,
      warehouseTaskId: 201,
      status: 2,
      adjustmentId: 501,
      adjustmentNo: 'ADJ20261208001',
      pending: true,
    })
    await renderPage()
    expect(host.textContent).toContain('ADR20261208001')
    expect(host.textContent).toContain('热销阀门')
    expect(host.textContent).toContain('10 → 6 个')
    expect(host.textContent).toContain('客户临时减少 4 个')

    await act(async () => { findButton('同意修改').click() })
    expect(document.body.textContent).toContain('确认同意改单申请？')

    await act(async () => { findButton('确认同意').click() })
    expect(mocks.approveRequest).toHaveBeenCalledWith(88, null, expect.any(String))
    expect(mocks.navigate).toHaveBeenCalledWith('/pda/adjustments/501')
    expect(mocks.ok).toHaveBeenCalledWith(expect.stringContaining('拆箱/归还库位确认'))
  })

  test('点击拒绝并选择快捷原因后调用拒绝接口恢复原任务作业', async () => {
    mocks.rejectRequest.mockResolvedValueOnce({
      id: 88,
      requestNo: 'ADR20261208001',
      saleOrderId: 101,
      warehouseTaskId: 201,
      status: 3,
      reviewRemark: '已装车即将发走',
    })
    await renderPage()

    await act(async () => { findButton('拒绝').click() })
    expect(document.body.textContent).toContain('拒绝改单申请')

    await act(async () => { findButton('已装车即将发走').click() })
    await act(async () => { findButton('确认拒绝').click() })

    expect(mocks.rejectRequest).toHaveBeenCalledWith(88, '已装车即将发走', expect.any(String))
    expect(mocks.ok).toHaveBeenCalledWith(expect.stringContaining('原任务已恢复正常作业'))
  })

  test('仅实物归还任务读取失败而审批返回空时，提示部分任务未加载并提供重试，不显示暂无待处理改单', async () => {
    mocks.pendingRequests.mockReturnValue([])
    mocks.reqError = false
    mocks.adjError = true
    mocks.adjRefetch.mockClear()
    await renderPage()

    expect(host.textContent).toContain('部分任务未加载')
    expect(host.textContent).toContain('待拆箱/归还任务读取失败')
    expect(host.textContent).not.toContain('暂无待处理改单')
    await act(async () => { findButton('重试加载待拆箱/归还任务').click() })
    expect(mocks.adjRefetch).toHaveBeenCalledOnce()
    mocks.adjError = false
  })

  test('仅审批列表失败时仍正常展示可用归还任务，并提示审批来源读取失败', async () => {
    mocks.reqError = true
    mocks.adjError = false
    mocks.pendingAdjustments.mockReturnValue([{
      adjustmentId: 501,
      adjustmentNo: 'ADJ001',
      taskId: 201,
      taskNo: 'WT-QA-adjust',
      saleOrderNo: 'SO001',
      customerName: '验收客户',
      warehouseName: '验收一仓',
      containerReturnsRemaining: 1,
      containerReturnsTotal: 1,
      packageVoidsRemaining: 0,
      packageVoidsTotal: 0,
      itemCount: 1,
      remark: null,
      createdAt: '2026-12-09T00:00:00Z',
    }])
    await renderPage()

    expect(host.textContent).toContain('部分任务未加载')
    expect(host.textContent).toContain('待审批改单申请读取失败')
    expect(host.textContent).toContain('WT-QA-adjust')
    mocks.reqError = false
  })
})
