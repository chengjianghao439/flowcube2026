// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import PdaInventoryQueryPage from './inventory-query'

const mocks = vi.hoisted(() => ({
  queryInventoryByBarcodeApi: vi.fn(),
  queryInventoryByLocationApi: vi.fn(),
  queryInventoryByRackApi: vi.fn(),
  queryInventoryByProductKeywordApi: vi.fn(),
  onScanRef: { current: null as null | ((code: string) => Promise<unknown>) },
  user: {
    id: 1,
    username: 'admin',
    realName: '系统管理员',
    roleId: 1,
    permissions: [],
  },
}))

vi.mock('@/api/inventory', () => ({
  queryInventoryByBarcodeApi: (...args: unknown[]) => mocks.queryInventoryByBarcodeApi(...args),
  queryInventoryByLocationApi: (...args: unknown[]) => mocks.queryInventoryByLocationApi(...args),
  queryInventoryByRackApi: (...args: unknown[]) => mocks.queryInventoryByRackApi(...args),
  queryInventoryByProductKeywordApi: (...args: unknown[]) => mocks.queryInventoryByProductKeywordApi(...args),
}))

vi.mock('@/store/authStore', () => ({
  useAuthStore: (select: (state: { user: typeof mocks.user }) => unknown) => select({ user: mocks.user }),
}))

vi.mock('@/components/pda/PdaScanner', () => ({
  default: ({ onScan, placeholder }: { onScan: (code: string) => Promise<unknown>; placeholder?: string }) => {
    mocks.onScanRef.current = onScan
    return <div data-testid="mock-scanner">{placeholder}</div>
  },
}))

vi.mock('@/hooks/usePdaFeedback', () => ({
  usePdaFeedback: () => ({
    flash: null,
    ok: vi.fn(),
    err: vi.fn(),
    warn: vi.fn(), clear: vi.fn(),
  }),
}))

let host: HTMLDivElement
let root: ReturnType<typeof createRoot>

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  mocks.queryInventoryByBarcodeApi.mockReset()
  mocks.queryInventoryByLocationApi.mockReset()
  mocks.queryInventoryByRackApi.mockReset()
  mocks.queryInventoryByProductKeywordApi.mockReset()
  mocks.onScanRef.current = null
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
})

test.each([true, false, undefined])('扫码查货区分调拨在途和普通待上架，兼容旧响应 %s', async inTransit => {
  mocks.queryInventoryByBarcodeApi.mockResolvedValue([{
    containerId: 7, barcode: 'I000007', productId: 12, productCode: 'P000012', productName: '导轨',
    warehouseId: 3, warehouseName: '目标仓', remainingQty: 5, containerKind: 'inventory',
    containerStatus: 'waiting_putaway', inTransit,
  }])
  await act(async () => root.render(<MemoryRouter><PdaInventoryQueryPage /></MemoryRouter>))
  await act(async () => { await mocks.onScanRef.current?.('I000007') })
  expect(host.textContent).toContain(inTransit ? '调拨在途' : '待上架')
  expect(host.textContent).not.toContain(inTransit ? '待上架' : '调拨在途')
})

test('按商品找货：支持零库存商品展示绑定货架与有库存商品的可拣/锁定拆分', async () => {
  mocks.queryInventoryByProductKeywordApi.mockResolvedValue([
    {
      productId: 5,
      productCode: 'SKU-ZERO',
      productName: '零库存导轨',
      unit: '根',
      articleNumber: 'ART-005',
      spec: '2m',
      color: null,
      totalQty: 0,
      availableQty: 0,
      lockedQty: 0,
      bindings: [
        { id: 1, rackId: 10, rackCode: 'A01', rackName: '一区架', locationId: 201, locationCode: 'A01-01-0101', isPrimary: true },
      ],
      containers: [],
    },
    {
      productId: 6,
      productCode: 'SKU-LIVE',
      productName: '现货连接件',
      unit: '盒',
      articleNumber: null,
      spec: null,
      color: null,
      totalQty: 15,
      availableQty: 10,
      lockedQty: 5,
      bindings: [],
      containers: [
        { containerId: 11, barcode: 'I000011', warehouseId: 1, warehouseName: '一仓', locationCode: 'B01-01-0101', remainingQty: 10, containerKind: 'inventory', individual: false, lockedByTaskId: null, lockedByTaskNo: null },
        { containerId: 12, barcode: 'I000012', warehouseId: 1, warehouseName: '一仓', locationCode: 'B01-01-0102', remainingQty: 5, containerKind: 'inventory', individual: false, lockedByTaskId: 88, lockedByTaskNo: 'WT-0088' },
      ],
    },
  ])

  await act(async () => root.render(<MemoryRouter><PdaInventoryQueryPage /></MemoryRouter>))
  const scanner = host.querySelector('[data-testid="mock-scanner"]')
  expect(scanner?.textContent).toBe('扫条码、库位或货架')
  const productModeBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent === '按商品找货')
  expect(productModeBtn).toBeTruthy()
  await act(async () => { productModeBtn?.click() })
  expect(scanner?.textContent).toBe('扫商品码（P）查货')

  await act(async () => { await mocks.onScanRef.current?.('SKU') })
  expect(mocks.queryInventoryByProductKeywordApi).toHaveBeenCalledWith('SKU', expect.any(AbortSignal))
  expect(host.textContent).toContain('零库存导轨')
  expect(host.textContent).toContain('货架 A01 · A01-01-0101')
  expect(host.textContent).toContain('当前无在库现货')
  expect(host.textContent).toContain('现货连接件')
  expect(host.textContent).toContain('WT-0088')
  expect(host.textContent).toContain('去绑货架')
})

test('扫码模式扫货架码（H…）自动分流货架查货，扫商品码（P…）自动按商品查货', async () => {
  mocks.queryInventoryByRackApi.mockResolvedValue({
    rack: { id: 10, code: 'A01', name: '主货架', barcode: 'H000010', zone: 'A', warehouseId: 1, warehouseName: '一仓', activeLocationCount: 3 },
    summary: { containerCount: 1, skuCount: 1, totalQty: 12, bindingCount: 1 },
    bindings: [
      { id: 1, productId: 5, productCode: 'SKU-5', productName: '铝合金导轨', articleNumber: null, spec: null, color: null, unit: '根', locationId: null, locationCode: null, isPrimary: true },
    ],
    containers: [
      { containerId: 21, barcode: 'I000021', productId: 5, productCode: 'SKU-5', productName: '铝合金导轨', warehouseId: 1, warehouseName: '一仓', locationId: 201, locationCode: 'A01-01-0101', remainingQty: 12, unit: '根', containerKind: 'inventory', containerStatus: 'stored', individual: false, lockedByTaskId: null, lockedByTaskNo: null },
    ],
  })

  await act(async () => root.render(<MemoryRouter><PdaInventoryQueryPage /></MemoryRouter>))
  await act(async () => { await mocks.onScanRef.current?.('H000010') })
  expect(mocks.queryInventoryByRackApi).toHaveBeenCalledWith('H000010', expect.any(AbortSignal))
  expect(host.textContent).toContain('货架绑定与在库清单')
  expect(host.textContent).toContain('本货架已绑商品（1）')
  expect(host.textContent).toContain('I000021')

  mocks.queryInventoryByProductKeywordApi.mockResolvedValue([
    {
      productId: 5,
      productCode: 'SKU-5',
      productName: '铝合金导轨',
      unit: '根',
      articleNumber: null,
      spec: null,
      color: null,
      totalQty: 12,
      availableQty: 12,
      lockedQty: 0,
      bindings: [],
      containers: [],
    },
  ])
  await act(async () => { await mocks.onScanRef.current?.('P000005') })
  expect(mocks.queryInventoryByProductKeywordApi).toHaveBeenCalledWith('P000005', expect.any(AbortSignal))
  expect(host.textContent).toContain('关键词「P000005」：共 1 种商品')
})
