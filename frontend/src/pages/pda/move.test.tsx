// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import Page from './move'

const api = vi.hoisted(() => ({
  productByBarcode: vi.fn(),
  container: vi.fn(),
  location: vi.fn(),
  batchMove: vi.fn(),
  networkStatus: 'online' as 'online' | 'offline',
}))

vi.mock('@/api/inventory', () => ({
  getInventoryProductByBarcodeApi: api.productByBarcode,
  getContainerByBarcodeApi: api.container,
  batchMoveContainersApi: api.batchMove,
}))
vi.mock('@/api/locations', () => ({
  getLocationByCodeApi: api.location,
}))
vi.mock('@/hooks/useNetworkStatus', () => ({
  useNetworkStatus: () => api.networkStatus,
}))
vi.mock('@/hooks/useCriticalPdaAction', () => ({
  useCriticalPdaAction: () => ({
    blockedReason: null,
    pendingRecord: null,
    confirming: false,
    phase: 'idle',
    phaseMessage: null,
    lastErrorMessage: null,
    submitBlocked: false,
    canRetry: false,
    confirmPending: vi.fn(),
    retryPending: vi.fn(),
    clearPending: vi.fn(),
    clearError: vi.fn(),
    run: async <T,>(execute: (key: string, config: Record<string, unknown>) => Promise<T>) => ({
      kind: 'success' as const,
      data: await execute('stable-move-key', { automaticReplay: false }),
    }),
  }),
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

async function clickButton(prefix: string) {
  const btn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes(prefix))
  expect(btn, `未找到按钮: ${prefix}`).toBeTruthy()
  await act(async () => { btn!.click() })
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  sessionStorage.clear()
  localStorage.clear()
  vi.resetAllMocks()
  api.networkStatus = 'online'
  api.productByBarcode.mockResolvedValue({
    productId: 11,
    productCode: 'P000011',
    productName: '测试胶带',
    productBarcode: '6901234567890',
    unit: '卷',
  })
  api.container.mockImplementation(async (barcode: string) => {
    if (barcode === 'I000302') {
      return {
        containerId: 302,
        barcode: 'I000302',
        productId: 11,
        productCode: 'P000011',
        productName: '测试胶带',
        productBarcode: '6901234567890',
        warehouseId: 1,
        warehouseName: '北京主仓',
        locationId: 10,
        locationCode: 'A-01-01',
        remainingQty: 8,
        unit: '卷',
        containerKind: 'inventory',
        containerStatus: 'stored',
        lockedByTaskId: null,
        lockedByTaskNo: null,
      }
    }
    return {
      containerId: 301,
      barcode: 'I000301',
      productId: 11,
      productCode: 'P000011',
      productName: '测试胶带',
      productBarcode: '6901234567890',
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
    }
  })
  api.location.mockResolvedValue({ id: 20, code: 'B-02-03', warehouseId: 1 })
  api.batchMove.mockResolvedValue({
    locationId: 20,
    locationCode: 'B-02-03',
    movedCount: 2,
    containers: [
      { containerId: 301, barcode: 'I000301', fromLocationId: 10 },
      { containerId: 302, barcode: 'I000302', fromLocationId: 10 },
    ],
  })
  root = null
})

afterEach(async () => {
  if (root) await act(async () => { root!.unmount() })
  host?.remove()
})

test('库内移库三步双扫闭环：移前扫商品码与全部库存码 → 扫目标库位 → 移后复扫全齐后批量提交', async () => {
  await mountPage()
  // 第一步：先扫商品条码，再扫两箱库存条码
  await scan('6901234567890')
  expect(host.textContent).toContain('测试胶带')
  expect(host.textContent).toContain('商品已核验')

  await scan('I000301')
  await scan('I000302')
  expect(host.textContent).toContain('本次待移库存条码（2）')
  expect(host.textContent).toContain('20 卷')

  // 进入第二步并扫描目标库位
  await clickButton('下一步：扫目标库位')
  await scan('B-02-03')
  expect(host.textContent).toContain('移后复核进度')
  expect(host.textContent).toContain('0 / 3')
  expect(api.batchMove).not.toHaveBeenCalled()

  // 第三步：扫错条码拦截，不触发提交
  await scan('I000999')
  expect(host.textContent).toContain('不匹配商品条码或本次移库清单')
  expect(api.batchMove).not.toHaveBeenCalled()

  // 逐一复扫商品条码和两箱库存条码，扫齐后自动批量提交
  await scan('P000011')
  expect(host.textContent).toContain('1 / 3')
  expect(api.batchMove).not.toHaveBeenCalled()

  await scan('I000301')
  expect(host.textContent).toContain('2 / 3')
  expect(api.batchMove).not.toHaveBeenCalled()

  await scan('I000302')
  expect(api.batchMove).toHaveBeenCalledWith(
    {
      containerIds: [301, 302],
      locationId: 20,
      productId: 11,
    },
    expect.any(String),
    expect.any(Object),
  )
  expect(host.textContent).toContain('最近一次移库已完成（双扫核验通过）')
  expect(host.textContent).toContain('B-02-03')
})

test('先扫箱后扫另一商品的编码，即使数字后缀等于本品编号也不能核验', async () => {
  await mountPage()
  await scan('I000301')
  api.productByBarcode.mockResolvedValueOnce({ productId: 12, productCode: 'P000011' })
  await scan('P000011')
  expect(host.textContent).toContain('待扫商品码')
  expect(host.textContent).toContain('不符')
  expect(api.batchMove).not.toHaveBeenCalled()
})

async function scanBoxAtDestination() {
  await mountPage()
  await scan('6901234567890')
  await scan('I000301')
  await clickButton('下一步：扫目标库位')
  await scan('B-02-03')
  await scan('I000301')
  expect(host.textContent).toContain('1 / 2')
}

test('到达目标位，最后扫错商品不能自动移库，重新核对正确后才提交一次', async () => {
  await scanBoxAtDestination()
  api.productByBarcode.mockResolvedValueOnce({ productId: 12, productCode: 'P000011' })
  await scan('P000011')
  expect(api.batchMove).not.toHaveBeenCalled()
  expect(host.textContent).toContain('1 / 2')
  await scan('6901234567890')
  expect(api.batchMove).toHaveBeenCalledTimes(1)
})

test('移后查码期间离开页面，迟到的成功结果不能触发自动移库', async () => {
  await scanBoxAtDestination()
  let finish!: () => void
  api.productByBarcode.mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ productId: 11 })
  }))
  await scan('P000011')
  expect(api.batchMove).not.toHaveBeenCalled()
  await act(async () => root!.unmount())
  root = null
  await act(async () => finish())
  expect(api.batchMove).not.toHaveBeenCalled()
})

test('旧版页面保存的本地核验不能代替重新查码，保留已扫箱和目标位', async () => {
  await mountPage()
  await scan('I000301')
  await scan('6901234567890')
  await clickButton('下一步：扫目标库位')
  await scan('B-02-03')
  await scan('P000011')
  expect(host.textContent).toContain('1 / 2')
  await act(async () => root!.unmount())
  root = null
  host.remove()
  const key = Object.keys(sessionStorage).find(k => k.startsWith('pda_move_draft_v1:'))!
  const previous = JSON.parse(sessionStorage.getItem(key)!)
  delete previous.productCheckedOnline
  sessionStorage.setItem(key, JSON.stringify(previous))
  await mountPage()
  expect(host.textContent).toContain('B-02-03')
  await scan('I000301')
  expect(api.batchMove).not.toHaveBeenCalled()
  expect(host.textContent).toContain('1 / 2')
  await scan('6901234567890')
  expect(api.batchMove).toHaveBeenCalledTimes(1)
})

test('调拨在途的箱子不能移库，也不指向普通扫码上架', async () => {
  await mountPage()
  api.container.mockResolvedValueOnce({ containerId: 305, barcode: 'I000305', containerStatus: 'waiting_putaway', transferOrderId: 19 })
  await scan('I000305')
  expect(host.textContent).toContain('调拨在途')
  expect(host.textContent).not.toContain('完成首次上架')
})

test('移前先扫库存条码未扫商品条码时不可进入下一步，且拒绝待上架、已锁定或异商品条码', async () => {
  await mountPage()
  api.container.mockResolvedValueOnce({
    containerId: 305,
    barcode: 'I000305',
    productId: 12,
    productCode: 'P000012',
    productName: '待上架货',
    warehouseId: 1,
    warehouseName: '北京主仓',
    locationId: null,
    locationCode: null,
    remainingQty: 5,
    unit: '件',
    containerStatus: 'waiting_putaway',
  })
  await scan('I000305')
  expect(host.textContent).toContain('尚未上架')

  api.container.mockResolvedValueOnce({
    containerId: 306,
    barcode: 'I000306',
    productId: 13,
    productCode: 'P000013',
    productName: '已锁货',
    warehouseId: 1,
    warehouseName: '北京主仓',
    locationId: 10,
    locationCode: 'A-01-01',
    remainingQty: 5,
    unit: '件',
    containerStatus: 'stored',
    lockedByTaskId: 88,
    lockedByTaskNo: 'WT20261204001',
  })
  await scan('I000306')
  expect(host.textContent).toContain('WT20261204001')

  // 先扫合法箱码但未扫商品条码：下一步按钮保持禁用
  await scan('I000301')
  expect(host.textContent).toContain('待扫商品码')
  const nextBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('请先扫描商品条码'))
  expect(nextBtn?.disabled).toBe(true)

  // 扫异商品箱码应被拦截
  api.container.mockResolvedValueOnce({
    containerId: 309,
    barcode: 'I000309',
    productId: 99,
    productCode: 'P000099',
    productName: '另一种商品',
    warehouseId: 1,
    warehouseName: '北京主仓',
    locationId: 10,
    locationCode: 'A-01-01',
    remainingQty: 3,
    unit: '箱',
    containerStatus: 'stored',
    lockedByTaskId: null,
  })
  await scan('I000309')
  expect(host.textContent).toContain('与当前商品「测试胶带」不符')

  // 补扫匹配商品条码后解锁下一步，且选同原库位时提示无需重复移库
  await scan('6901234567890')
  await clickButton('下一步：扫目标库位')
  api.location.mockResolvedValueOnce({ id: 10, code: 'A-01-01', warehouseId: 1 })
  await scan('A-01-01')
  expect(host.textContent).toContain('已在库位 A-01-01')
  expect(api.batchMove).not.toHaveBeenCalled()
})
