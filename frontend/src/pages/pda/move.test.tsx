// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import Page from './move'

const api = vi.hoisted(() => ({
  container: vi.fn(),
  location: vi.fn(),
  assignLocation: vi.fn(),
  networkStatus: 'online' as 'online' | 'offline',
}))

vi.mock('@/api/inventory', () => ({
  getContainerByBarcodeApi: api.container,
  assignContainerLocationApi: api.assignLocation,
}))
vi.mock('@/api/locations', () => ({
  getLocationByCodeApi: api.location,
}))
vi.mock('@/hooks/useNetworkStatus', () => ({
  useNetworkStatus: () => api.networkStatus,
}))

let host: HTMLDivElement
let root: Root | null = null

async function mountPage() {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  await act(async () => {
    root!.render(<MemoryRouter><Page /></MemoryRouter>)
  })
}

async function scan(code: string) {
  await act(async () => {
    for (const key of [...code, 'Enter']) {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
    }
  })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.resetAllMocks()
  api.networkStatus = 'online'
  api.container.mockResolvedValue({
    containerId: 301,
    barcode: 'I000301',
    productId: 11,
    productCode: 'SKU-01',
    productName: '测试胶带',
    warehouseId: 1,
    warehouseName: '北京主仓',
    locationId: 10,
    locationCode: 'A-01-01',
    remainingQty: 12,
    unit: '卷',
    containerKind: 'inventory',
    containerStatus: 'stored',
    lockedByTaskId: null,
    lockedByTaskNo: null,
  })
  api.location.mockResolvedValue({ id: 20, code: 'B-02-03' })
  api.assignLocation.mockResolvedValue({ containerId: 301, barcode: 'I000301', locationCode: 'B-02-03' })
  root = null
})

afterEach(async () => {
  if (root) await act(async () => { root!.unmount() })
  host?.remove()
})

test('库内移库：扫在库条码后扫新库位提交移库并记录结果', async () => {
  await mountPage()
  await scan('I000301')
  expect(host.textContent).toContain('测试胶带')
  expect(host.textContent).toContain('A-01-01')

  await scan('B-02-03')
  expect(api.assignLocation).toHaveBeenCalledWith(301, 20)
  expect(host.textContent).toContain('最近一次移库已完成')
  expect(host.textContent).toContain('B-02-03')
})

test('待上架容器或已被拣货锁定的容器不可执行库内移库', async () => {
  await mountPage()
  api.container.mockResolvedValueOnce({
    containerId: 302,
    barcode: 'I000302',
    productCode: 'SKU-02',
    productName: '待上架货',
    warehouseName: '北京主仓',
    locationId: null,
    locationCode: null,
    remainingQty: 5,
    unit: '件',
    containerStatus: 'waiting_putaway',
  })
  await scan('I000302')
  expect(host.textContent).toContain('尚未上架')
  expect(api.assignLocation).not.toHaveBeenCalled()

  api.container.mockResolvedValueOnce({
    containerId: 303,
    barcode: 'I000303',
    productCode: 'SKU-03',
    productName: '已锁货',
    warehouseName: '北京主仓',
    locationId: 10,
    locationCode: 'A-01-01',
    remainingQty: 5,
    unit: '件',
    containerStatus: 'stored',
    lockedByTaskId: 88,
    lockedByTaskNo: 'WT20261204001',
  })
  await scan('I000303')
  expect(host.textContent).toContain('WT20261204001')
  expect(api.assignLocation).not.toHaveBeenCalled()
})

test('扫到容器当前所在库位时提示无需重复移库且不调用接口', async () => {
  await mountPage()
  await scan('I000301')
  api.location.mockResolvedValueOnce({ id: 10, code: 'A-01-01' })
  await scan('A-01-01')
  expect(host.textContent).toContain('已在库位 A-01-01')
  expect(api.assignLocation).not.toHaveBeenCalled()
})
