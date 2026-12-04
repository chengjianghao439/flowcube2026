// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { beforeEach, expect, test, vi } from 'vitest'
import userEvent from '@testing-library/user-event'
import { getByRole, screen, waitFor } from '@testing-library/dom'
import { SectionVisibilityContext } from '@/components/layout/SectionVisibilityContext'
import { PackingListOverlay } from './PackingListOverlay'
import type { SalePackingList } from '@/types/packing-list'

const mocks = vi.hoisted(() => ({
  getPackingList: vi.fn(),
  downloadExport: vi.fn(),
}))

vi.mock('@/api/sale', () => ({
  getSalePackingListApi: (...args: unknown[]) => mocks.getPackingList(...args),
}))
vi.mock('@/api/settings', () => ({
  getLogoApi: async () => ({ url: '', updatedAt: null }),
}))
vi.mock('@/lib/exportDownload', () => ({
  downloadExport: (...args: unknown[]) => mocks.downloadExport(...args),
}))
vi.mock('./BarcodePreview', () => ({
  default: ({ value }: { value: string }) => <div data-barcode={value}>{value}</div>,
}))

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const MULTI_BATCH_DATA: SalePackingList = {
  order: {
    id: 101,
    orderNo: 'SL20261204001',
    status: 3,
    customerName: '远山门窗有限公司',
    saleDate: '2026-12-04',
    shippedAt: '2026-12-04 14:00:00',
    warehouseName: '深圳主仓',
    receiverName: '王师傅',
    receiverPhone: '13800138000',
    receiverAddress: '深圳市南山区科技园 88 号',
    carrierName: '顺丰速运',
    trackingNos: ['SF1001', 'SF1002'],
    remark: '送货前请致电',
    commercialModel: null,
    isPartialShipment: true,
    isMultiBatch: true,
    currentBatchLabel: '第一批～第三批（共 3 批）',
  },
  sender: {
    companyName: '极序供应链有限公司',
    contact: '张经理',
    phone: '400-800-9900',
    address: '深圳市宝安区物流园 1 号',
  },
  shippedTasks: [
    { taskId: 10, taskNo: 'WT01', batchNo: 1, batchLabel: '第一批', warehouseId: 1, warehouseName: '深圳主仓', shippedAt: '2026-12-04 09:00:00', boxCount: 1 },
    { taskId: 11, taskNo: 'WT02', batchNo: 2, batchLabel: '第二批', warehouseId: 1, warehouseName: '深圳主仓', shippedAt: '2026-12-04 11:30:00', boxCount: 1 },
    { taskId: 12, taskNo: 'WT03', batchNo: 3, batchLabel: '第三批', warehouseId: 1, warehouseName: '深圳主仓', shippedAt: '2026-12-04 14:00:00', boxCount: 1 },
  ],
  batches: [
    { taskId: 10, taskNo: 'WT01', batchNo: 1, batchLabel: '第一批', warehouseName: '深圳主仓', shippedAt: '2026-12-04 09:00:00', boxCount: 1, qtyByUnit: [{ unit: '个', qty: 5 }], trackingNos: ['SF1001'] },
    { taskId: 11, taskNo: 'WT02', batchNo: 2, batchLabel: '第二批', warehouseName: '深圳主仓', shippedAt: '2026-12-04 11:30:00', boxCount: 1, qtyByUnit: [{ unit: '个', qty: 7 }], trackingNos: ['SF1002'] },
    { taskId: 12, taskNo: 'WT03', batchNo: 3, batchLabel: '第三批', warehouseName: '深圳主仓', shippedAt: '2026-12-04 14:00:00', boxCount: 1, qtyByUnit: [{ unit: '套', qty: 3 }], trackingNos: [] },
  ],
  selectedTaskId: null,
  packages: [
    {
      id: 100, boxNo: 1, totalBoxes: 3, boxNoInBatch: 1, batchTotalBoxes: 1, batchNo: 1, batchLabel: '第一批',
      barcode: 'BOX000100', warehouseTaskId: 10, taskNo: 'WT01', warehouseName: '深圳主仓', shippedAt: '2026-12-04 09:00:00',
      remark: '轻拿轻放', carrierName: '顺丰速运', trackingNos: ['SF1001'], skuCount: 1, qtyByUnit: [{ unit: '个', qty: 5 }],
      items: [{ productId: 1, productCode: 'P-HINGE', productName: '304 缓冲铰链', articleNumber: 'H-304', spec: '直弯', color: '银色', unit: '个', qty: 5 }],
    },
    {
      id: 102, boxNo: 2, totalBoxes: 3, boxNoInBatch: 1, batchTotalBoxes: 1, batchNo: 2, batchLabel: '第二批',
      barcode: 'BOX000102', warehouseTaskId: 11, taskNo: 'WT02', warehouseName: '深圳主仓', shippedAt: '2026-12-04 11:30:00',
      remark: null, carrierName: '顺丰速运', trackingNos: ['SF1002'], skuCount: 1, qtyByUnit: [{ unit: '个', qty: 7 }],
      items: [{ productId: 1, productCode: 'P-HINGE', productName: '304 缓冲铰链', articleNumber: 'H-304', spec: '直弯', color: '银色', unit: '个', qty: 7 }],
    },
    {
      id: 103, boxNo: 3, totalBoxes: 3, boxNoInBatch: 1, batchTotalBoxes: 1, batchNo: 3, batchLabel: '第三批',
      barcode: 'BOX000103', warehouseTaskId: 12, taskNo: 'WT03', warehouseName: '深圳主仓', shippedAt: '2026-12-04 14:00:00',
      remark: null, carrierName: '顺丰速运', trackingNos: [], skuCount: 1, qtyByUnit: [{ unit: '套', qty: 3 }],
      items: [{ productId: 2, productCode: 'P-LOCK', productName: '静音门锁套装', articleNumber: 'L-01', spec: '标准', color: '哑黑', unit: '套', qty: 3 }],
    },
  ],
  skuSummary: [
    {
      productId: 1, productCode: 'P-HINGE', productName: '304 缓冲铰链', articleNumber: 'H-304', spec: '直弯', color: '银色', unit: '个', totalQty: 12,
      boxes: [
        { boxNo: 1, batchNo: 1, batchLabel: '第一批', barcode: 'BOX000100', qty: 5 },
        { boxNo: 2, batchNo: 2, batchLabel: '第二批', barcode: 'BOX000102', qty: 7 },
      ],
    },
    {
      productId: 2, productCode: 'P-LOCK', productName: '静音门锁套装', articleNumber: 'L-01', spec: '标准', color: '哑黑', unit: '套', totalQty: 3,
      boxes: [{ boxNo: 3, batchNo: 3, batchLabel: '第三批', barcode: 'BOX000103', qty: 3 }],
    },
  ],
  unshippedItems: [
    { productId: 1, productCode: 'P-HINGE', productName: '304 缓冲铰链', articleNumber: 'H-304', spec: '直弯', color: '银色', unit: '个', orderedQty: 20, shippedQty: 12, unshippedQty: 8 },
    { productId: 3, productCode: 'P-SEAL', productName: '门底密封条', articleNumber: 'S-200', spec: '2米装', color: '灰色', unit: '条', orderedQty: 8, shippedQty: 0, unshippedQty: 8 },
  ],
  summary: {
    totalBoxes: 3,
    totalSkuCount: 2,
    qtyByUnit: [{ unit: '个', qty: 12 }, { unit: '套', qty: 3 }],
    shippedTaskCount: 3,
    selectedTaskCount: 3,
    unshippedSkuCount: 2,
    unshippedQtyByUnit: [{ unit: '个', qty: 8 }, { unit: '条', qty: 8 }],
  },
  emptyReason: null,
}

beforeEach(() => {
  window.localStorage.clear()
  mocks.getPackingList.mockReset().mockResolvedValue(MULTI_BATCH_DATA)
  mocks.downloadExport.mockReset().mockResolvedValue(undefined)
})

async function mount(onClose = vi.fn()) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <SectionVisibilityContext.Provider value={true}>
          <PackingListOverlay saleOrderId={101} orderNo="SL20261204001" onClose={onClose} />
        </SectionVisibilityContext.Provider>
      </QueryClientProvider>,
    )
    await new Promise(r => setTimeout(r, 30))
  })
  await waitFor(() => {
    const dialog = screen.getByRole('dialog', { name: '发货清单预览：SL20261204001' })
    expect(dialog.textContent).not.toContain('正在生成发货清单…')
  })
  return {
    user: userEvent.setup(),
    onClose,
    close: () => {
      act(() => root.unmount())
      qc.clear()
      host.remove()
    },
  }
}

test('发货清单正确展示总箱数、第一批/第二批/第三批逐箱明细、商品反查表与未发货明细，并支持导出与 Escape 关闭', async () => {
  const view = await mount()
  try {
    const dialog = screen.getByRole('dialog', { name: '发货清单预览：SL20261204001' })
    expect(dialog.textContent).toContain('共 3 箱')
    expect(dialog.textContent).toContain('第一批发货')
    expect(dialog.textContent).toContain('第二批发货')
    expect(dialog.textContent).toContain('第三批发货')
    expect(dialog.textContent).toContain('BOX000100')
    expect(dialog.textContent).toContain('304 缓冲铰链')
    expect(dialog.textContent).toContain('商品汇总与所在箱号对照')
    expect(dialog.textContent).toContain('未发货明细（待后续批次补发）')
    expect(dialog.textContent).toContain('门底密封条')

    // 点击导出 Excel
    await act(async () => {
      await view.user.click(getByRole(dialog, 'button', { name: /导出 Excel/ }))
    })
    expect(mocks.downloadExport).toHaveBeenCalledWith('/export/sale/101/packing-list', undefined)

    // 取消勾选「未发货明细」即时隐藏该区块
    await act(async () => {
      await view.user.click(screen.getByRole('checkbox', { name: '未发货明细' }))
    })
    expect(dialog.textContent).not.toContain('未发货明细（待后续批次补发）')

    // Escape 关闭
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    })
    expect(view.onClose).toHaveBeenCalledTimes(1)
  } finally {
    view.close()
  }
})

test('历史无箱记录的已出库订单展示空态说明并禁用打印按钮', async () => {
  mocks.getPackingList.mockResolvedValue({
    ...MULTI_BATCH_DATA,
    packages: [],
    skuSummary: [],
    unshippedItems: [],
    summary: { ...MULTI_BATCH_DATA.summary, totalBoxes: 0, totalSkuCount: 0, qtyByUnit: [], unshippedSkuCount: 0, unshippedQtyByUnit: [] },
    emptyReason: 'NO_PACKAGE_RECORDS',
  })
  const view = await mount()
  try {
    const dialog = screen.getByRole('dialog', { name: '发货清单预览：SL20261204001' })
    expect(dialog.textContent).toContain('该已出库订单暂无装箱记录')
    expect((getByRole(dialog, 'button', { name: /打印清单/ }) as HTMLButtonElement).disabled).toBe(true)
  } finally {
    view.close()
  }
})
