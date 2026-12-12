// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import PdaRackBindingPage from './rack-binding'

const mocks = vi.hoisted(() => ({
  resolveRackBindingTargetApi: vi.fn(),
  createRackBindingApi: vi.fn(),
  setPrimaryRackBindingApi: vi.fn(),
  deleteRackBindingApi: vi.fn(),
  onScanRef: { current: null as null | ((code: string) => Promise<unknown>) },
  user: {
    id: 2,
    username: 'wh_op',
    realName: '仓管员',
    roleId: 2,
    permissions: ['pda.warehouse.execute', 'rack.view', 'rack.update'],
  },
}))

vi.mock('@/api/racks', () => ({
  resolveRackBindingTargetApi: (...args: unknown[]) => mocks.resolveRackBindingTargetApi(...args),
  createRackBindingApi: (...args: unknown[]) => mocks.createRackBindingApi(...args),
  setPrimaryRackBindingApi: (...args: unknown[]) => mocks.setPrimaryRackBindingApi(...args),
  deleteRackBindingApi: (...args: unknown[]) => mocks.deleteRackBindingApi(...args),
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
    warn: vi.fn(),
  }),
}))

let host: HTMLDivElement
let root: ReturnType<typeof createRoot>

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  mocks.resolveRackBindingTargetApi.mockReset()
  mocks.createRackBindingApi.mockReset()
  mocks.setPrimaryRackBindingApi.mockReset()
  mocks.deleteRackBindingApi.mockReset()
  mocks.onScanRef.current = null
  mocks.user = {
    id: 2,
    username: 'wh_op',
    realName: '仓管员',
    roleId: 2,
    permissions: ['pda.warehouse.execute', 'rack.view', 'rack.update'],
  }
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
})

test('两步扫码绑定商品到货架，并支持切换主位与二次确认解绑', async () => {
  mocks.resolveRackBindingTargetApi.mockResolvedValue({
    targetType: 'rack',
    warehouseId: 1,
    warehouseName: '一仓',
    rack: { id: 10, code: 'A01', name: '主货架', barcode: 'H000010', zone: 'A', activeLocationCount: 4 },
    location: null,
    bindings: [],
  })
  mocks.createRackBindingApi.mockResolvedValue({
    alreadyBound: false,
    promotedToPrimary: true,
    binding: {
      id: 101, warehouseId: 1, warehouseName: '一仓',
      productId: 5, productCode: 'SKU-5', productName: '铝合金导轨', productBarcode: '690005',
      articleNumber: 'ART-5', spec: null, color: null, unit: '根',
      rackId: 10, rackCode: 'A01', rackName: '主货架', rackBarcode: 'H000010', rackZone: 'A',
      locationId: null, locationCode: null, locationBarcode: null,
      isPrimary: true, createdByName: '仓管员', updatedByName: '仓管员', createdAt: null, updatedAt: null,
    },
    targetBindings: [
      {
        id: 101, warehouseId: 1, warehouseName: '一仓',
        productId: 5, productCode: 'SKU-5', productName: '铝合金导轨', productBarcode: '690005',
        articleNumber: 'ART-5', spec: null, color: null, unit: '根',
        rackId: 10, rackCode: 'A01', rackName: '主货架', rackBarcode: 'H000010', rackZone: 'A',
        locationId: null, locationCode: null, locationBarcode: null,
        isPrimary: true, createdByName: '仓管员', updatedByName: '仓管员', createdAt: null, updatedAt: null,
      },
    ],
  })
  mocks.deleteRackBindingApi.mockResolvedValue({ unboundId: 101, promotedBindingId: null })

  await act(async () => root.render(<MemoryRouter><PdaRackBindingPage /></MemoryRouter>))
  expect(host.textContent).toContain('先扫描货架码或库位码')

  await act(async () => { await mocks.onScanRef.current?.('H000010') })
  expect(mocks.resolveRackBindingTargetApi).toHaveBeenCalledWith('H000010')
  expect(host.textContent).toContain('A01')
  expect(host.textContent).toContain('已锁定整组货架')

  await act(async () => { await mocks.onScanRef.current?.('P000005') })
  expect(mocks.createRackBindingApi).toHaveBeenCalledWith({
    rackId: 10,
    locationId: null,
    scanCode: 'P000005',
    setAsPrimary: false,
  })
  expect(host.textContent).toContain('铝合金导轨')
  expect(host.textContent).toContain('主位')

  const unbindBtn = host.querySelector('button[aria-label*="解除"]') as HTMLButtonElement
  expect(unbindBtn).toBeTruthy()
  await act(async () => { unbindBtn.click() })
  const confirmBtn = Array.from(document.body.querySelectorAll('button')).find(b => b.textContent?.includes('确认解绑'))
  expect(confirmBtn).toBeTruthy()
  await act(async () => { confirmBtn?.click() })

  expect(mocks.deleteRackBindingApi).toHaveBeenCalledWith(101)
  expect(host.textContent).not.toContain('铝合金导轨')
})

test('同仓只读权限隐藏解绑/写按钮并显示只读提示', async () => {
  mocks.user = {
    id: 3,
    username: 'viewer',
    realName: '只读员',
    roleId: 3,
    permissions: ['pda.warehouse.execute', 'rack.view'],
  }
  mocks.resolveRackBindingTargetApi.mockResolvedValue({
    targetType: 'rack',
    warehouseId: 1,
    warehouseName: '一仓',
    rack: { id: 10, code: 'A01', name: '主货架', barcode: 'H000010', zone: 'A', activeLocationCount: 4 },
    location: null,
    bindings: [
      {
        id: 101, warehouseId: 1, warehouseName: '一仓',
        productId: 5, productCode: 'SKU-5', productName: '铝合金导轨', productBarcode: '690005',
        articleNumber: null, spec: null, color: null, unit: '根',
        rackId: 10, rackCode: 'A01', rackName: '主货架', rackBarcode: 'H000010', rackZone: 'A',
        locationId: null, locationCode: null, locationBarcode: null,
        isPrimary: false, createdByName: null, updatedByName: null, createdAt: null, updatedAt: null,
      },
    ],
  })

  await act(async () => root.render(<MemoryRouter><PdaRackBindingPage /></MemoryRouter>))
  await act(async () => { await mocks.onScanRef.current?.('H000010') })
  expect(host.textContent).toContain('铝合金导轨')
  expect(host.textContent).toContain('同仓只读查看模式')
  expect(host.textContent).not.toContain('设为主位')
  expect(host.querySelector('button[aria-label*="解除"]')).toBeNull()
})
