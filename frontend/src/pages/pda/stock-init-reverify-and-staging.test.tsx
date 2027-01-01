// @vitest-environment jsdom
import { webcrypto } from 'node:crypto'
import { act } from 'react'
import type { InitVerification } from '@/lib/pdaStockInitRecovery'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { getApiClientBaseURL, setApiClientBaseURL } from '@/api/clientBase'
import { saveDeviceCredential, saveDeviceSession, clearDeviceBinding } from '@/lib/pdaDeviceBinding'
import { useAuthStore } from '@/store/authStore'
import { PERMISSIONS } from '@/lib/permission-codes'
import PdaStockInitPage from './stock-init'

const mocks = vi.hoisted(() => ({
  canExecute: true,
  statusApi: vi.fn(),
  listApi: vi.fn(),
  requestApi: vi.fn(),
  completeApi: vi.fn(),
  batches: [] as Array<Record<string, unknown>>,
  locationApi: vi.fn(),
  containerApi: vi.fn(),
  releaseApi: vi.fn(),
  verifyApi: vi.fn(),
  confirmApi: vi.fn(),
  okFn: vi.fn(),
  errFn: vi.fn(),
  warnFn: vi.fn(),
}))

vi.mock('@/hooks/usePdaRole', () => ({
  usePdaRole: () => ({ can: () => mocks.canExecute, hasWarehouseQualification: true }),
}))
vi.mock('@/hooks/useNetworkStatus', () => ({ useNetworkStatus: () => 'online' }))
vi.mock('@/hooks/usePdaFeedback', () => ({
  usePdaFeedback: () => ({ flash: null, ok: mocks.okFn, err: mocks.errFn, warn: mocks.warnFn }),
}))
vi.mock('@/api/print-jobs', () => ({ releasePrintJobsApi: mocks.releaseApi }))
vi.mock('@/api/operation-requests', () => ({ getOperationRequestStatusApi: mocks.statusApi }))
vi.mock('@/api/inventory', () => ({ getContainerByBarcodeApi: mocks.containerApi }))
vi.mock('@/api/locations', () => ({ getLocationByCodeApi: mocks.locationApi }))
vi.mock('@/api/stock-init', () => ({
  getPendingStockInitBatchesApi: mocks.listApi,
  verifyStockInitItemApi: mocks.verifyApi,
  confirmStockInitScanBarcodeApi: mocks.confirmApi,
  requestStockInitApprovalApi: mocks.requestApi,
  completeStockInitBatchApi: mocks.completeApi,
}))

const expectedScope = expect.objectContaining({
  _apiBaseRevision: expect.any(Number), _authSessionGeneration: expect.any(Number), _pdaBindingGeneration: expect.any(Number),
})
const previousBase = getApiClientBaseURL()
const previousUser = useAuthStore.getState().user
const newSession = () => useAuthStore.setState(s => ({ sessionGeneration: s.sessionGeneration + 1 }))
const bindWarehouse = (warehouseId: number, switching = true) => saveDeviceSession({
  warehouseId, token: crypto.randomUUID(), scopes: [], expiresAt: null,
}, switching)

let host: HTMLDivElement
let root: Root
let qc: QueryClient

const previousLocks = Object.getOwnPropertyDescriptor(navigator, 'locks')
const notFound = { status: 'not_found', data: null, message: '', stockInitReceiptVersion: 1 }
const login = (id = 16) => useAuthStore.getState().login(crypto.randomUUID(), null, {
  id, roleId: 3, username: 'synthetic', realName: '本地测试', roleName: '库管', permissions: ['read'],
})

beforeEach(async () => {
  vi.stubGlobal('crypto', webcrypto)
  Object.defineProperty(navigator, 'locks', { configurable: true, value: {
    request: async (_name: string, options: unknown, fn?: (lock: object) => unknown) =>
      (typeof options === 'function' ? options : fn!)({}),
  } })
  mocks.canExecute = true
  mocks.statusApi.mockReset().mockResolvedValue(notFound)
  mocks.listApi.mockReset().mockImplementation(async () => mocks.batches)
  mocks.requestApi.mockReset()
  mocks.completeApi.mockReset().mockResolvedValue({ id: 20, batchNo: 'INIT-RECOUNT-1', status: 3 })
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  window.localStorage.clear()
  window.sessionStorage.clear()
  login()
  await saveDeviceCredential('TEST-INIT-LOCAL', crypto.randomUUID())
  await bindWarehouse(1)
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  mocks.batches = [{
    id: 20, reviewVersion: 'a'.repeat(64), batchNo: 'INIT-RECOUNT-1', warehouseId: 1, warehouseName: '验收一仓',
    mode: 'reconcile', status: 2, statusName: '核实中', remark: null,
    createdByName: '早班', createdAt: '2026-12-10T10:00:00Z',
    itemCount: 1, verifiedItemCount: 0,
    items: [{
      formalVersion: 'v1', id: 201, batchId: 20, rowIndex: 1, productId: 9, productCode: 'QA-RECOUNT',
      productName: '重核验收商品', unit: '米', bookQtySnapshot: 8, targetQty: 4,
      verifiedQty: 4, zeroConfirmed: false, itemMode: 'reconcile', status: 1,
      verifiedAt: '2026-12-10T10:05:00Z',
      bookContainers: [{ containerId: 9919, barcode: 'I009919', locationCode: 'A-01', remainingQty: 7 }],
      driftedBoxes: [{ containerId: 9919, barcode: 'I009919', expectedQty: 8, currentQty: 7, reason: '当前在库量已变为 7' }],
      scans: [{
        id: 1, entryType: 'existing', containerId: 9919, barcode: 'I009919',
        locationId: 1, locationCode: 'A-01', qty: 4, printJobId: null,
        labelConfirmedAt: '2026-12-10T10:05:00Z', scannedByName: '早班', scannedAt: '2026-12-10T10:05:00Z',
      }],
    }],
  }]
  mocks.locationApi.mockReset()
  mocks.containerApi.mockReset().mockResolvedValue({
    containerId: 9919, barcode: 'I009919', warehouseId: 1, productId: 9, remainingQty: 7,
  })
  mocks.confirmApi.mockReset()
  mocks.releaseApi.mockReset().mockImplementation(async (ids: number[]) => ({ alreadyQueuedIds: ids }))
  mocks.verifyApi.mockReset().mockImplementation(async (batchId, itemId, payload: InitVerification['payload']) => {
    const labels = payload.newContainers.map(({ qty }, i) => ({
      qty, containerId: 880 + i, barcode: 'I00128' + i, printJobId: 1 + i, locationCode: 'A-01',
    }))
    const verifiedQty = [...payload.existingScans, ...payload.newContainers].reduce((sum, part) => sum + part.qty, 0)
      + payload.keepScanIds.length * 2
    return {
      batchId, itemId, verifiedQty, zeroConfirmed: payload.confirmZero, createdBarcodes: labels, printJobIds: labels.map(l => l.printJobId),
    }
  })
  mocks.okFn.mockReset()
  mocks.errFn.mockReset()
  mocks.warnFn.mockReset()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => { root.unmount() })
  host.remove()
  qc.clear()
  setApiClientBaseURL(previousBase)
  useAuthStore.getState().logout()
  useAuthStore.setState({ user: previousUser })
  await clearDeviceBinding()
  if (previousLocks) Object.defineProperty(navigator, 'locks', previousLocks)
  else Reflect.deleteProperty(navigator, 'locks')
  vi.unstubAllGlobals()
})

async function openBatches() {
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <MemoryRouter><PdaStockInitPage /></MemoryRouter>
      </QueryClientProvider>,
    )
  })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  await vi.waitFor(() => expect(host.textContent).toContain('INIT-RECOUNT-1'))
}

test('只查验期初进度时标题和按钮均不引导核实', async () => {
  mocks.canExecute = false
  await openBatches()
  expect(host.querySelector('h1')?.textContent).toBe('期初进度')
  expect(host.textContent).toContain('查看进度')
})

test.each([1, 2, 5, 6])('原仓已删的期初批次只展示进度和核实内容，状态 %i', async status => {
  Object.assign(mocks.batches[0], { warehouseDeleted: true, status, approvedByName: '审批人' })
  await openBatches()
  expect(host.textContent).toContain('仓库已删除')
  expect(host.textContent).toContain('查看进度')
  expect(host.textContent).not.toMatch(/去核实|执行落账|等待 ERP 确认/)
  await act(async () => [...host.querySelectorAll('button')].find(b => b.textContent?.includes('INIT-RECOUNT-1'))!.click())
  expect(host.textContent).toContain('验收一仓')
  expect(host.textContent).toContain('仓库已删除')
  expect(host.textContent).not.toMatch(/执行期初核实落账|提交 ERP|可执行期初落账|请点进|请先在电脑端/)
  await act(async () => [...host.querySelectorAll('button')].find(b => b.textContent?.includes('重核验收商品'))!.click())
  expect(host.textContent).toContain('I009919')
  expect(host.textContent).toContain('仓库已删除')
  expect(host.textContent).toContain('实核 4 米')
  expect(host.querySelector('input,textarea')).toBeNull()
  expect(mocks.verifyApi).not.toHaveBeenCalled()
  expect(mocks.confirmApi).not.toHaveBeenCalled()
})

test('已删仓核实明细中的零实盘与导入目标分开显示', async () => {
  Object.assign(mocks.batches[0], { warehouseDeleted: true, status: 5 })
  Object.assign((mocks.batches[0].items as object[])[0], { verifiedQty: 0, zeroConfirmed: true, status: 2 })
  await openFirstItem()
  expect(host.textContent).toContain('实核 0 米（零实盘）')
  expect(host.textContent).toContain('导入目标')
})

test('停在原单明细时批次从待办消失，下一批从自己的摘要进入', async () => {
  await openFirstItem()
  const next = {
    ...mocks.batches[0], id: 88, batchNo: 'INIT-NEW-88',
    items: [{ ...(mocks.batches[0].items as object[])[0], batchId: 88, id: 880, productCode: 'P-88', productName: '下一批商品' }],
  }
  await act(async () => {
    mocks.batches = [next]
    qc.setQueriesData({ queryKey: ['pda-stock-init-pending'] }, [next])
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  await vi.waitFor(() => expect(host.textContent).toContain('INIT-NEW-88'))
  await act(async () => [...host.querySelectorAll('button')].find(b => b.textContent?.includes('INIT-NEW-88'))!.click())
  expect(host.textContent).toContain('下一批商品')
  expect(host.textContent).not.toContain('重核验收商品')
  expect(host.querySelector('input,textarea')).toBeNull()
  expect(mocks.verifyApi).not.toHaveBeenCalled()
})

async function openFirstItem(expectedBarcode = 'I009919') {
  await openBatches()
  await act(async () => {
    [...host.querySelectorAll('button')].find(b => b.textContent?.includes('INIT-RECOUNT-1'))!.click()
  })
  await vi.waitFor(() => expect(host.textContent).toContain('QA-RECOUNT'))
  await act(async () => {
    [...host.querySelectorAll('button')].find(b => b.textContent?.includes('重核验收商品'))!.click()
  })
  await vi.waitFor(() => expect(host.textContent).toContain(expectedBarcode))
}

async function manualScan(barcode: string) {
  const manualBtn = [...host.querySelectorAll('button')].find(b => b.textContent === '手动输入')!
  await act(async () => { manualBtn.click() })
  const scanInput = host.querySelector<HTMLInputElement>('[data-scanner-manual="true"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(scanInput, barcode)
    scanInput.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => { scanInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
}

test('期初漂移退回重核时，漂移原箱不预填已扫核实且禁止未重扫直接保存，重扫后带 reverified=true 保存', async () => {
  await openFirstItem()
  expect(host.textContent).toContain('待重核')
  expect(host.textContent).toContain('上次实盘 4')
  expect(host.textContent).not.toContain('已扫核实')

  const disabledSaveBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('还有 1 箱未核实')) as HTMLButtonElement
  expect(disabledSaveBtn?.disabled).toBe(true)

  await manualScan('I009919')
  await vi.waitFor(() => expect(host.textContent).toContain('已扫核实'))
  const saveBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('保存本商品逐箱核实')) as HTMLButtonElement
  expect(saveBtn.disabled).toBe(false)
  await act(async () => { saveBtn.click() })
  await untilReady(() => mocks.verifyApi.mock.calls.length >= 1)
  expect(mocks.verifyApi).toHaveBeenCalledWith(
    20,
    201,
    expect.objectContaining({
      expectedFormalVersion: 'v1',
      existingScans: [{ containerId: 9919, qty: 7, reverified: true }],
    }),
    expect.any(String),
    expectedScope,
  )
})

test('期初现场登记缺失原因后可直接提交保存并带 reverified=true', async () => {
  await openFirstItem()

  const markMissingBtn = [...host.querySelectorAll('button')].find(b => b.textContent === '登记缺失')!
  await act(async () => { markMissingBtn.click() })
  const reasonInput = document.body.querySelector<HTMLInputElement>('input[placeholder*="缺失/盘亏原因"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(reasonInput, '货架核实找不到此箱')
    reasonInput.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const confirmMissingBtn = [...document.body.querySelectorAll('button')].find(b => b.textContent === '确认登记缺失')!
  await act(async () => { confirmMissingBtn.click() })

  expect(host.textContent).toContain('缺失原因：货架核实找不到此箱')
  const saveBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('保存本商品逐箱核实')) as HTMLButtonElement
  expect(saveBtn.disabled).toBe(false)
  await act(async () => { saveBtn.click() })
  await untilReady(() => mocks.verifyApi.mock.calls.length >= 1)
  expect(mocks.verifyApi).toHaveBeenCalledWith(
    20,
    201,
    expect.objectContaining({
      expectedFormalVersion: 'v1',
      missingScans: [{ containerId: 9919, reason: '货架核实找不到此箱', reverified: true }],
    }),
    expect.any(String),
    expectedScope,
  )
})

function publishVerifiedItem(formalVersion: string, qty: number, labelConfirmed = false) {
  const batch = mocks.batches[0]
  const item = (batch.items as Record<string, unknown>[])[0]
  const existing = (item.scans as Record<string, unknown>[])[0]
  const scans = [
    { ...existing, qty },
    {
      id: 2, entryType: 'new_container', containerId: 9920, barcode: 'I009920',
      locationCode: 'A-01', qty: 2, labelConfirmedAt: labelConfirmed ? '2026-12-10T10:07:00Z' : null,
    },
  ]
  mocks.batches = [{ ...batch, items: [{ ...item, formalVersion, status: 2, verifiedQty: qty + 2, driftedBoxes: [], scans }] }]
}

function boxQty() {
  return host.querySelector<HTMLInputElement>('[aria-label="箱码 I009919 实盘数量"]')!
}

async function editQty(value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(boxQty(), value)
    boxQty().dispatchEvent(new Event('input', { bubbles: true }))
  })
}

function button(text: string) {
  return [...host.querySelectorAll('button')].find(b => b.textContent === text)!
}

test('期初保存冲突保留本机输入，明确加载后沿用同事的复扫结果和新版本', async () => {
  publishVerifiedItem('v1', 4)
  await openFirstItem()
  await editQty('3')
  publishVerifiedItem('v2', 7, true)
  mocks.verifyApi.mockRejectedValueOnce({ status: 409, code: 'FORMAL_SCANS_CHANGED' })
  await act(async () => { button('保存本商品逐箱核实').click() })
  await untilReady(() => button('请先加载最新记录')?.disabled === true)
  expect(mocks.verifyApi.mock.calls[0][2]).toMatchObject({
    expectedFormalVersion: 'v1', existingScans: [{ containerId: 9919, qty: 3 }], keepScanIds: [2],
  })
  expect(boxQty().value).toBe('3')
  expect(button('请先加载最新记录').disabled).toBe(true)
  await act(async () => { button('加载最新记录并重新核实').click() })
  expect(boxQty().value).toBe('7')
  expect(host.textContent).toContain('已复扫')
  await act(async () => { button('保存本商品逐箱核实').click() })
  await untilReady(() => mocks.verifyApi.mock.calls.length >= 2)
  expect(mocks.verifyApi.mock.calls[1][2]).toMatchObject({
    expectedFormalVersion: 'v2', existingScans: [{ containerId: 9919, qty: 7 }], keepScanIds: [2],
  })
  expect(mocks.verifyApi.mock.calls[1][3]).not.toBe(mocks.verifyApi.mock.calls[0][3])
})

test('期初后台轮询不把新版本套到未保存的旧输入', async () => {
  publishVerifiedItem('v1', 4)
  await openFirstItem()
  await editQty('3')
  publishVerifiedItem('v2', 7)
  await act(async () => {
    await qc.refetchQueries({ queryKey: ['pda-stock-init-pending'] })
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  await vi.waitFor(() => expect(button('请先加载最新记录').disabled).toBe(true))
  expect(boxQty().value).toBe('3')
  expect(mocks.verifyApi).not.toHaveBeenCalled()
})

test('期初保存断网后即使轮询发现新版本，仍可用原键和原版本取回回执', async () => {
  publishVerifiedItem('v1', 4)
  await openFirstItem()
  mocks.verifyApi.mockRejectedValueOnce(new Error('请求超时'))
  await act(async () => { button('保存本商品逐箱核实').click() })
  await untilReady(() => button('按原请求重试保存')?.disabled === false)
  publishVerifiedItem('v2', 4)
  await act(async () => {
    await qc.refetchQueries({ queryKey: ['pda-stock-init-pending'] })
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  await vi.waitFor(() => expect(button('按原请求重试保存')).toBeTruthy())
  await act(async () => { button('按原请求重试保存').click() })
  await untilReady(() => mocks.verifyApi.mock.calls.length >= 2)
  expect(mocks.verifyApi.mock.calls[1]).toEqual(mocks.verifyApi.mock.calls[0])
  expect(mocks.verifyApi.mock.calls[1][2].expectedFormalVersion).toBe('v1')
})

test('期初本机仅复扫标签时保留输入，绑定复扫完成后的正式版本', async () => {
  publishVerifiedItem('v1', 4)
  await openFirstItem()
  await editQty('3')
  publishVerifiedItem('v2', 4, true)
  mocks.confirmApi.mockResolvedValueOnce({ scanId: 2, barcode: 'I009920', confirmed: true, previousFormalVersion: 'v1', formalVersion: 'v2' })
  await manualScan('I009920')
  await vi.waitFor(() => expect(host.textContent).toContain('已复扫'))
  expect(boxQty().value).toBe('3')
  await act(async () => { button('保存本商品逐箱核实').click() })
  await untilReady(() => mocks.verifyApi.mock.calls.length >= 1)
  expect(mocks.verifyApi.mock.calls[0][2]).toMatchObject({
    expectedFormalVersion: 'v2', existingScans: [{ containerId: 9919, qty: 3 }], keepScanIds: [2],
  })
})

test.each([
  ['复扫之前', 'v2', 'v3'],
  ['复扫之后', 'v1', 'v2'],
])('期初在%s有同事修改时，复扫回执不能授权旧输入覆盖同事记录', async (_, previousFormalVersion, formalVersion) => {
  publishVerifiedItem('v1', 4)
  await openFirstItem()
  await editQty('3')
  publishVerifiedItem('v3', 7, true)
  mocks.confirmApi.mockResolvedValueOnce({ scanId: 2, barcode: 'I009920', confirmed: true, previousFormalVersion, formalVersion })
  await manualScan('I009920')
  await vi.waitFor(() => expect(button('请先加载最新记录').disabled).toBe(true))
  expect(boxQty().value).toBe('3')
  expect(mocks.verifyApi).not.toHaveBeenCalled()
})

test('零实盘后新上架的原箱仍需核实，不沿用上轮全缺失确认', async () => {
  const item = (mocks.batches[0].items as Record<string, unknown>[])[0]
  Object.assign(item, {
    zeroConfirmed: true, driftedBoxes: [], verifiedQty: 0, status: 2,
    scans: [{ entryType: 'missing', containerId: 9919, barcode: 'I009919', missingReason: '原箱缺失' }],
    bookContainers: [
      { containerId: 9919, barcode: 'I009919', remainingQty: 7 },
      { containerId: 9921, barcode: 'I009921', remainingQty: 5 },
    ],
  })
  await openFirstItem('I009921')
  expect(host.textContent).toContain('还有 1 箱未核实')
  expect(mocks.verifyApi).not.toHaveBeenCalled()
})

test('换码后余量不变也不沿用上次核实，按新箱码复扫才可保存', async () => {
  const item = (mocks.batches[0].items as Array<Record<string, unknown>>)[0]
  item.bookContainers = [{ containerId: 9919, barcode: 'I009920', locationCode: 'A-01', remainingQty: 8 }]
  item.driftedBoxes = [{ containerId: 9919, barcode: 'I009919', expectedQty: 8, currentQty: 8, reason: '条码已变为 I009920' }]
  mocks.containerApi.mockResolvedValue({ containerId: 9919, barcode: 'I009920', warehouseId: 1, productId: 9, remainingQty: 8 })
  await openFirstItem('I009920')
  expect(host.textContent).toContain('条码已变为 I009920')
  expect(host.textContent).toContain('I009919')
  expect(host.textContent).not.toContain('已扫核实')
  expect(button('还有 1 箱未核实（请扫码或登记缺失）')?.disabled).toBe(true)
  await manualScan('I009920')
  await vi.waitFor(() => expect(host.textContent).toContain('已扫核实'))
  const save = button('保存本商品逐箱核实')
  expect(save?.disabled).toBe(false)
  await act(async () => { save!.click() })
  await untilReady(() => mocks.verifyApi.mock.calls.length >= 1)
  expect(mocks.verifyApi).toHaveBeenCalledWith(20, 201, expect.objectContaining({
    existingScans: [{ containerId: 9919, qty: 8, reverified: true }],
  }), expect.any(String), expectedScope)
})

function verifiedBatch(status: 2 | 5 | 6, drift = false) {
  const batch = mocks.batches[0]
  const item = (batch.items as Array<Record<string, unknown>>)[0]
  Object.assign(batch, { status, statusName: { 2: '核实中', 5: '待ERP确认', 6: 'ERP已确认待落账' }[status],
    approvedByName: status === 6 ? '审批人' : null, verifiedItemCount: 1 })
  Object.assign(item, { status: 2, driftedBoxes: drift ? item.driftedBoxes : [] })
  return item
}

async function viewBatch() {
  await act(async () => [...host.querySelectorAll('button')].find(b => b.textContent?.includes('INIT-RECOUNT-1'))!.click())
  await vi.waitFor(() => expect(host.textContent).toContain('QA-RECOUNT'))
}

test.each([
  [2, '重新扫码'], [5, '驳回'], [6, '撤回批准'],
] as const)('期初状态 %i 原箱变动后列表、进度和可做操作一致', async (status, instruction) => {
  verifiedBatch(status, true)
  await openBatches()
  expect(host.textContent).toContain('重核')
  expect(host.textContent).toContain('已核 0 / 1')
  expect(host.textContent).not.toMatch(/执行落账|待落账|等待 ERP 确认/)
  await viewBatch()
  expect(host.textContent).toContain('已核 0/1')
  expect(host.textContent).toContain(instruction)
  expect(host.textContent).not.toMatch(/执行期初核实落账|可执行期初落账|提交 ERP 差异确认|待落账/)
  if (status !== 2) expect(host.textContent).not.toMatch(/点进|重新扫码/)
  expect(mocks.requestApi).not.toHaveBeenCalled()
  expect(mocks.completeApi).not.toHaveBeenCalled()
})

test.each([true, false])('只读查看已批准批次不引导操作，原箱变动 %s', async drift => {
  mocks.canExecute = false
  verifiedBatch(6, drift)
  await openBatches()
  expect(host.textContent).toContain('查看进度')
  await viewBatch()
  expect(host.textContent).not.toMatch(/执行期初核实落账|可执行期初落账|点进|请先|请联系/)
})

test.each(['无实核量', '漏行', '未核实', '新标未复扫'])('汇总虽满但明细%s不可落账', async reason => {
  const item = verifiedBatch(6)
  if (reason === '无实核量') item.verifiedQty = null
  if (reason === '漏行') Object.assign(mocks.batches[0], { itemCount: 2, verifiedItemCount: 2 })
  if (reason === '未核实') item.status = 1
  if (reason === '新标未复扫') item.scans = [{ entryType: 'new_container', labelConfirmedAt: null }]
  await openBatches()
  expect(host.textContent).not.toContain('执行落账')
  await viewBatch()
  expect(host.textContent).not.toMatch(/执行期初核实落账|可执行期初落账/)
  expect(host.querySelector('[role=alert]')?.textContent).toContain('撤回批准')
})

test.each([2, 6] as const)('状态 %i 核实完成允许操作，一次只发一个指令', async status => {
  const item = verifiedBatch(status)
  Object.assign(item, { verifiedQty: 0, zeroConfirmed: true })
  await openBatches()
  await viewBatch()
  const action = button(status === 6 ? 'ERP 已确认 · 执行期初核实落账' : '提交 ERP 差异确认')
  expect(action.disabled).toBe(false)
  await act(async () => { action.click(); action.click() })
  if (status === 6) await untilReady(() => mocks.completeApi.mock.calls.length > 0)
  expect(status === 6 ? mocks.completeApi : mocks.requestApi).toHaveBeenCalledTimes(1)
  if (status === 6) expect(mocks.completeApi).toHaveBeenCalledWith(20, expect.any(String), 'a'.repeat(64), expectedScope)
  else expect(mocks.requestApi).toHaveBeenCalledWith(20, 'a'.repeat(64), expectedScope)
  expect(status === 6 ? mocks.requestApi : mocks.completeApi).not.toHaveBeenCalled()
})

test('落账失败刷新当前批次，结果未知时保留相同请求键供手动重试', async () => {
  verifiedBatch(6)
  mocks.completeApi.mockRejectedValueOnce(new Error('network timeout'))
  await openBatches()
  await viewBatch()
  const submit = () => button('ERP 已确认 · 执行期初核实落账').click()
  await act(async () => { submit() })
  await untilReady(() => button('按原请求重试落账')?.disabled === false)
  expect(mocks.listApi).toHaveBeenCalledTimes(2)
  expect(mocks.completeApi).toHaveBeenCalledTimes(1)
  expect(button(postButton)).toBeUndefined()
  await act(async () => button('按原请求重试落账').click())
  await untilReady(() => mocks.completeApi.mock.calls.length >= 2)
  expect(mocks.statusApi).toHaveBeenCalledWith(mocks.completeApi.mock.calls[0][1], 'stock_init.complete.20', expect.anything())
  const calls = mocks.completeApi.mock.calls
  expect(calls[0]).toEqual([20, expect.any(String), 'a'.repeat(64), expectedScope])
  expect(calls[1]).toEqual(calls[0])
})

const validBox = {
  containerId: 9919, barcode: 'I009919', warehouseId: 1, productId: 9, remainingQty: 7, containerStatus: 'stored',
}

test.each([
  ['其他同款箱', { containerId: 9920 }], ['返回另一条码', { barcode: 'I009920' }],
  ['现场余量变化', { remainingQty: 6 }], ['余量精度异常', { remainingQty: 7.001 }],
  ['待上架', { containerStatus: 'waiting_putaway' }], ['已用空', { containerStatus: 'empty' }],
  ['已拣货锁定', { lockedByTaskId: 6 }], ['调拨中', { transferOrderId: 4 }],
])('期初原箱不接受%s的查询结果', async (_, override) => {
  mocks.containerApi.mockResolvedValueOnce({ ...validBox, ...override })
  await openFirstItem()
  await manualScan('I009919')
  await vi.waitFor(() => expect(mocks.containerApi).toHaveBeenCalledTimes(1))
  expect(mocks.okFn).not.toHaveBeenCalled()
  expect(mocks.errFn).toHaveBeenCalled()
  if ('remainingQty' in override && override.remainingQty === 6) {
    expect(host.textContent).toContain('账面余量从 7 变为 6 米')
  }
  expect(host.textContent).not.toContain('已扫核实')
  expect(button('请先加载最新记录').disabled).toBe(true)
  expect(mocks.verifyApi).not.toHaveBeenCalled()
})

test('新箱不在当前打开的逐箱清单中，不能直接合并到旧输入', async () => {
  mocks.containerApi.mockResolvedValueOnce({ ...validBox, containerId: 9920, barcode: 'I009920' })
  await openFirstItem()
  await manualScan('I009920')
  expect(mocks.okFn).not.toHaveBeenCalled()
  expect(mocks.errFn).toHaveBeenCalled()
  expect(mocks.verifyApi).not.toHaveBeenCalled()
})

test('扫原箱时同事已修改本行，迟到的原箱响应不能写入过期表单', async () => {
  let finish!: (row: typeof validBox) => void
  mocks.containerApi.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  await openFirstItem()
  await manualScan('I009919')
  await vi.waitFor(() => expect(mocks.containerApi).toHaveBeenCalledTimes(1))
  publishVerifiedItem('v2', 6)
  await act(async () => { await qc.refetchQueries({ queryKey: ['pda-stock-init-pending'] }) })
  await vi.waitFor(() => expect(host.textContent).toContain('期初明细或在库条码已更新'))
  await act(async () => { finish(validBox) })
  await vi.waitFor(() => expect(button('请先加载最新记录').disabled).toBe(true))
  expect(mocks.okFn).not.toHaveBeenCalled()
  expect(host.textContent).not.toContain('已扫核实')
  expect(mocks.verifyApi).not.toHaveBeenCalled()
})

test.each(['B-01', 'I-09', 'R000019'])('库位 %s 按实际标签或库位编码在本仓解析', async code => {
  const name = code === 'R000019' ? 'B-01' : code
  mocks.locationApi.mockResolvedValueOnce({ id: 19, warehouseId: 1, status: 1, code: name, barcode: 'R000019' })
  await openFirstItem()
  await manualScan(code)
  expect(mocks.locationApi).toHaveBeenCalledWith(code, expect.objectContaining({ params: { warehouseId: 1 } }))
  expect(mocks.containerApi).not.toHaveBeenCalled()
  expect(host.textContent).toContain(`当前已选库位：${name}`)
  await act(async () => { button('添加一箱').click() })
  expect(host.textContent).toContain(`待保存建标：库位 ${name} × 4`)
})

test.each(['失效', '错码', '停用', '跨仓'])('库位%s后不把新箱留给上一次选中的库位', async reason => {
  const valid = { id: 19, warehouseId: 1, status: 1, code: 'A-03', barcode: 'R000019' }
  mocks.locationApi.mockResolvedValueOnce(valid)
  if (reason === '失效') mocks.locationApi.mockRejectedValueOnce(new Error('库位已删除'))
  else mocks.locationApi.mockResolvedValueOnce({ ...valid, id: 21, barcode: 'R000021',
    code: reason === '错码' ? 'A-05' : 'A-04', warehouseId: reason === '跨仓' ? 2 : 1, status: reason === '停用' ? 0 : 1 })
  await openFirstItem()
  await manualScan('A-03')
  expect(host.textContent).toContain('当前已选库位：A-03')
  await manualScan('A-04')
  expect(host.textContent).toContain('当前已选库位：未扫描')
  expect(button('添加一箱').disabled).toBe(true)
  await act(async () => { button('添加一箱').click() })
  expect(host.textContent).not.toContain('待保存建标')
})

test.each([{ confirmed: false }, { scanId: 9 }, { barcode: 'I009929' }])('复扫响应与新标签不一致时不能带入新的正式版本 %j', async override => {
  publishVerifiedItem('v1', 4)
  await openFirstItem()
  await editQty('3')
  publishVerifiedItem('v2', 4, true)
  mocks.confirmApi.mockResolvedValueOnce({ scanId: 2, barcode: 'I009920', confirmed: true,
    previousFormalVersion: 'v1', formalVersion: 'v2', ...override })
  await manualScan('I009920')
  expect(mocks.okFn).not.toHaveBeenCalled()
  expect(button('请先加载最新记录').disabled).toBe(true)
  expect(boxQty().value).toBe('3')
  expect(mocks.verifyApi).not.toHaveBeenCalled()
})

test('连续点击保存核实结果只发出一次操作', async () => {
  await openFirstItem()
  await manualScan('I009919')
  const save = button('保存本商品逐箱核实')
  await act(async () => { save.click(); save.click() })
  await untilReady(() => mocks.verifyApi.mock.calls.length >= 1)
  expect(mocks.verifyApi).toHaveBeenCalledTimes(1)
})

async function toggleZeroDraft() {
  await act(async () => { host.querySelector<HTMLInputElement>('input[type=checkbox]')!.click() })
}

async function fillZeroReason() {
  const input = host.querySelector<HTMLInputElement>('input[placeholder*="零实盘"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '整架复查无实物')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

function reviewAction(name: string) {
  return [...document.body.querySelectorAll<HTMLButtonElement>('[role=dialog] button')].find(el => el.textContent === name)!
}

async function removeLabel() {
  await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="移除条码 I009920"]')!.click() })
}

test('零实盘取消后恢复已编辑的箱量、新标和未保存的建标箱', async () => {
  publishVerifiedItem('v1', 4, true)
  await openFirstItem()
  await editQty('3')
  mocks.locationApi.mockResolvedValueOnce({ id: 4, code: 'A-02', warehouseId: 1, status: 1 })
  await manualScan('A-02')
  await act(async () => { button('添加一箱').click() })
  await toggleZeroDraft()
  expect(host.textContent).not.toContain('待保存建标')
  expect(host.querySelector('[aria-label="箱码 I009919 实盘数量"]')).toBeNull()
  await toggleZeroDraft()
  expect(host.textContent).toContain('I009920')
  expect(boxQty().value).toBe('3')
  expect(host.textContent).toContain('待保存建标：库位 A-02 × 4')
  await act(async () => { button('保存本商品逐箱核实').click() })
  await untilReady(() => mocks.verifyApi.mock.calls.length >= 1)
  expect(mocks.verifyApi).toHaveBeenCalledWith(20, 201, expect.objectContaining({
    confirmZero: false, keepScanIds: [2], existingScans: [{ containerId: 9919, qty: 3, reverified: false }],
    newContainers: [{ locationId: 4, qty: 4 }],
  }), expect.any(String), expectedScope)
})

test('已复扫标签可在保存前恢复，取消确认不操作库存', async () => {
  publishVerifiedItem('v1', 4, true)
  await openFirstItem()
  await removeLabel()
  expect(host.textContent).toContain('待作废')
  expect(host.textContent).toContain('I009920')
  await act(async () => { button('保存本商品逐箱核实').click() })
  expect(mocks.verifyApi).not.toHaveBeenCalled()
  expect(document.body.querySelector('[role=dialog]')?.textContent).toContain('I009920')
  await act(async () => { reviewAction('返回核对').click() })
  await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="恢复条码 I009920"]')!.click() })
  expect(host.textContent).toContain('已复扫')
  expect(host.textContent).not.toContain('待作废')
  await act(async () => { button('保存本商品逐箱核实').click() })
  await untilReady(() => mocks.verifyApi.mock.calls.length >= 1)
  expect(mocks.verifyApi).toHaveBeenCalledTimes(1)
  expect(mocks.verifyApi.mock.calls[0][2].keepScanIds).toEqual([2])
})

test.each([true, false])('移除核实标签需要在保存前逐码确认，零实盘 %s', async zero => {
  publishVerifiedItem('v1', 4, true)
  await openFirstItem()
  if (zero) {
    await toggleZeroDraft()
    await fillZeroReason()
  } else await removeLabel()
  await act(async () => { button('保存本商品逐箱核实').click() })
  expect(mocks.verifyApi).not.toHaveBeenCalled()
  const dialog = document.body.querySelector('[role=dialog]')
  expect(dialog?.textContent).toContain('I009920')
  expect(dialog?.textContent).toContain('2 米')
  expect(dialog?.textContent).toContain('A-01')
  expect(dialog?.textContent).toContain('INIT-RECOUNT-1')
  if (zero) expect(dialog?.textContent).toContain('整架复查无实物')
  await act(async () => { reviewAction('确认作废并保存').click() })
  await untilReady(() => mocks.verifyApi.mock.calls.length >= 1)
  expect(mocks.verifyApi).toHaveBeenCalledTimes(1)
  expect(mocks.verifyApi.mock.calls[0][2]).toEqual({
    expectedFormalVersion: 'v1', confirmZero: zero, zeroReason: zero ? '整架复查无实物' : null,
    keepScanIds: [], existingScans: zero ? [] : [{ containerId: 9919, qty: 4, reverified: false }],
    missingScans: [], newContainers: [],
  })
})

test('若确认作废时同事已重新核实，原弹层不能继续保存', async () => {
  publishVerifiedItem('v1', 4, true)
  await openFirstItem()
  await removeLabel()
  await act(async () => { button('保存本商品逐箱核实').click() })
  expect(mocks.verifyApi).not.toHaveBeenCalled()
  expect(reviewAction('确认作废并保存')).toBeTruthy()
  publishVerifiedItem('v2', 7, true)
  await act(async () => { await qc.refetchQueries({ queryKey: ['pda-stock-init-pending'] }) })
  await vi.waitFor(() => expect(document.body.querySelector('[role=dialog]')).toBeNull())
  expect(button('请先加载最新记录').disabled).toBe(true)
  expect(mocks.verifyApi).not.toHaveBeenCalled()
})

test('首次确认整行零实盘时明示影响，保留原因，不能夹带旧箱数量', async () => {
  await openFirstItem()
  await toggleZeroDraft()
  await fillZeroReason()
  await act(async () => { button('保存本商品逐箱核实').click() })
  expect(mocks.verifyApi).not.toHaveBeenCalled()
  const review = document.body.querySelector('[role=dialog]')
  expect(review?.textContent).toContain('1 箱')
  expect(review?.textContent).toContain('整架复查无实物')
  await act(async () => { reviewAction('确认零实盘').click() })
  await untilReady(() => mocks.verifyApi.mock.calls.length >= 1)
  expect(mocks.verifyApi.mock.calls[0][2]).toMatchObject({
    confirmZero: true, zeroReason: '整架复查无实物', existingScans: [], keepScanIds: [], missingScans: [], newContainers: [],
  })
})

test('作废请求结果不明又遇到换版，仅用原请求和原键确认结果', async () => {
  publishVerifiedItem('v1', 4, true)
  await openFirstItem()
  await removeLabel()
  mocks.verifyApi.mockRejectedValueOnce(new Error('network timeout'))
  await act(async () => { button('保存本商品逐箱核实').click() })
  await act(async () => { reviewAction('确认作废并保存').click() })
  await untilReady(() => button('按原请求重试保存')?.disabled === false)
  expect(mocks.verifyApi).toHaveBeenCalledTimes(1)
  publishVerifiedItem('v2', 6)
  await act(async () => { await qc.refetchQueries({ queryKey: ['pda-stock-init-pending'] }) })
  await vi.waitFor(() => expect(button('按原请求重试保存')).toBeTruthy())
  await act(async () => { button('按原请求重试保存').click() })
  await untilReady(() => mocks.verifyApi.mock.calls.length >= 2)
  expect(mocks.verifyApi).toHaveBeenCalledTimes(2)
  const [first, retry] = mocks.verifyApi.mock.calls
  expect(first[2]).toMatchObject({ keepScanIds: [], expectedFormalVersion: 'v1' })
  expect(first[3]).toEqual(expect.any(String))
  expect(retry).toEqual(first)
})

test.each([2, 5, 6] as const)('状态 %i 核实依据不完整，仅可退回或重新采集', async status => {
  const item = verifiedBatch(status)
  Object.assign(item, { evidenceInvalid: true, zeroConfirmed: true })
  await openBatches()
  expect(host.textContent).toContain('已核 0 / 1')
  await viewBatch()
  expect(host.textContent).toContain('核实依据不完整')
  expect(host.textContent).not.toMatch(/提交 ERP 差异确认|执行期初核实落账|可执行期初落账/)
  if (status === 2) {
    await act(async () => [...host.querySelectorAll('button')].find(b => b.textContent?.includes('重核验收商品'))!.click())
    expect(host.textContent).toContain('核实依据不完整')
    expect(host.textContent).not.toContain('已扫核实')
    expect(host.querySelector<HTMLInputElement>('input[type=checkbox]')?.checked).toBe(false)
    expect(button('还有 1 箱未核实（请扫码或登记缺失）').disabled).toBe(true)
    await manualScan('I009919')
    await act(async () => { button('保存本商品逐箱核实').click() })
    await untilReady(() => mocks.verifyApi.mock.calls.length >= 1)
    expect(mocks.verifyApi.mock.calls[0][2].existingScans).toEqual([{ containerId: 9919, qty: 7, reverified: true }])
  } else expect(host.textContent).toContain(status === 5 ? '驳回' : '撤回批准')
})

test.each([2, 6] as const)('期初办理 %i 打开后轮次改变，旧按钮不能直接改用新内容', async status => {
  verifiedBatch(status)
  await openBatches()
  await viewBatch()
  const label = status === 6 ? 'ERP 已确认 · 执行期初核实落账' : '提交 ERP 差异确认'
  const old = button(label)
  await act(async () => {
    mocks.batches = [{ ...mocks.batches[0], reviewVersion: 'b'.repeat(64) }]
    qc.setQueriesData({ queryKey: ['pda-stock-init-pending'] }, mocks.batches)
    old.click()
  })
  expect(mocks.completeApi).not.toHaveBeenCalled()
  expect(mocks.requestApi).not.toHaveBeenCalled()
  await vi.waitFor(() => expect(host.textContent).toContain('核实内容或审批轮次已更新'))
  expect(button(label)).toBeUndefined()
  await act(async () => button('已核对最新明细').click())
  expect(mocks.completeApi).not.toHaveBeenCalled()
  expect(mocks.requestApi).not.toHaveBeenCalled()
  await act(async () => button(label).click())
  if (status === 6) await untilReady(() => mocks.completeApi.mock.calls.length > 0)
  if (status === 6) expect(mocks.completeApi).toHaveBeenCalledExactlyOnceWith(20, expect.any(String), 'b'.repeat(64), expectedScope)
  else expect(mocks.requestApi).toHaveBeenCalledExactlyOnceWith(20, 'b'.repeat(64), expectedScope)
})

test('落账请求未收到结果后，重新批准要重新核对并换键', async () => {
  verifiedBatch(6)
  mocks.completeApi.mockRejectedValueOnce(new Error('network timeout'))
  await openBatches()
  await viewBatch()
  const submit = () => button('ERP 已确认 · 执行期初核实落账').click()
  await act(async () => submit())
  await untilReady(() => button('确认上次结果')?.disabled === false)
  await act(async () => {
    mocks.batches = [{ ...mocks.batches[0], reviewVersion: 'b'.repeat(64) }]
    qc.setQueriesData({ queryKey: ['pda-stock-init-pending'] }, mocks.batches)
  })
  expect(button('已核对最新明细')).toBeUndefined()
  expect(button(postButton)).toBeUndefined()
  expect(mocks.completeApi).toHaveBeenCalledTimes(1)
  mocks.statusApi.mockResolvedValue({
    status: 'failed', data: null, resourceType: 'stock_init_batch', resourceId: 20, message: '审批依据已过期',
    stockInitFailureFingerprint: 'f37b4414531af010',
  })
  await act(async () => button('确认上次结果').click())
  await untilReady(() => button('已核对最新明细')?.disabled === false)
  await vi.waitFor(() => expect(button('已核对最新明细')).toBeTruthy())
  await act(async () => button('已核对最新明细').click())
  await act(async () => submit())
  await untilReady(() => mocks.completeApi.mock.calls.length >= 2)
  const calls = mocks.completeApi.mock.calls
  expect(calls).toHaveLength(2)
  expect(calls[0][2]).toEqual('a'.repeat(64))
  expect(calls[1][2]).toEqual('b'.repeat(64))
  expect(calls[0][1]).not.toBe(calls[1][1])
})

test('旧服务缺少审批版本只能查看核实进度，不能落账', async () => {
  verifiedBatch(6)
  Object.assign(mocks.batches[0], { reviewVersion: undefined })
  await openBatches()
  expect(host.textContent).not.toContain('执行落账')
  await viewBatch()
  expect(host.textContent).toContain('缺少审批版本')
  expect(button('ERP 已确认 · 执行期初核实落账')).toBeUndefined()
  expect(mocks.completeApi).not.toHaveBeenCalled()
})

test('更新后按同一商品显示实核量与目标变化，零值不能与缺失混同', async () => {
  const item = verifiedBatch(6)
  await openBatches()
  await viewBatch()
  mocks.batches = [{ ...mocks.batches[0], reviewVersion: 'b'.repeat(64), items: [
    { ...item, targetQty: 2.5, verifiedQty: 0, zeroConfirmed: true },
  ] }]
  await act(async () => { qc.setQueriesData({ queryKey: ['pda-stock-init-pending'] }, mocks.batches) })
  await vi.waitFor(() => expect(host.textContent).toContain('实核 4 → 0 米'))
  expect(host.textContent).toContain('目标 4 → 2.5 米')
  expect(button('已核对最新明细')?.closest('footer, .sticky, .fixed')).toBeNull()
  await act(async () => button('已核对最新明细').click())
  expect(host.textContent).toContain('实核 0 米')
  expect(host.textContent).not.toContain('4 → 0')
  expect(mocks.completeApi).not.toHaveBeenCalled()
})

test.each(['重新登录', '改址再返回', '切仓再返回', '岗位权限变化'])('%s 不沿用同编号旧批次、草稿与按钮', async change => {
  await bindWarehouse(1)
  useAuthStore.setState({ user: { id: 18, roleId: 3, username: 'synthetic', realName: '本地测试', roleName: '库管', permissions: ['read'] } })
  publishVerifiedItem('v1', 4)
  await openFirstItem()
  await editQty('3')
  const save = button('保存本商品逐箱核实')
  mocks.batches = [{ ...mocks.batches[0], batchNo: 'INIT-NEW-OWNER' }]
  await act(async () => {
    if (change === '改址再返回') {
      setApiClientBaseURL('/other-api')
      setApiClientBaseURL(previousBase)
    } else if (change === '切仓再返回') {
      void bindWarehouse(2)
      void bindWarehouse(1)
    } else if (change === '重新登录') newSession()
    else useAuthStore.getState().updateUser({ permissions: ['read', 'write'] })
    save.click()
  })
  expect(mocks.verifyApi).not.toHaveBeenCalled()
  expect(host.textContent).not.toContain('重核验收商品')
  expect(host.textContent).not.toContain('INIT-RECOUNT-1')
  await vi.waitFor(() => expect(host.textContent).toContain('INIT-NEW-OWNER'))
  expect(boxQty()).toBeNull()
  expect(mocks.listApi).toHaveBeenCalledTimes(2)
  expect(mocks.listApi.mock.calls[1][0]).toMatchObject({ _pdaWarehouseId: 1, _hasPdaWarehouseSnapshot: true })
})

test('同仓正常续票保留未保存的核实数量', async () => {
  await bindWarehouse(1)
  publishVerifiedItem('v1', 4)
  await openFirstItem()
  await editQty('3')
  await act(async () => { await bindWarehouse(1, false) })
  expect(mocks.listApi).toHaveBeenCalledTimes(1)
  expect(boxQty().value).toBe('3')
})

test.each([2, 6] as const)('期初办理 %i 的迟到回执不提示新会话成功，不在新账号下补查旧批次', async status => {
  verifiedBatch(status)
  let finish!: (value: unknown) => void
  const api = status === 6 ? mocks.completeApi : mocks.requestApi
  api.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  await openBatches()
  await viewBatch()
  await act(async () => button(status === 6 ? 'ERP 已确认 · 执行期初核实落账' : '提交 ERP 差异确认').click())
  await untilReady(() => api.mock.calls.length > 0)
  expect(api).toHaveBeenCalledTimes(1)
  mocks.batches = [{ ...mocks.batches[0], batchNo: 'INIT-OTHER-USER' }]
  await act(async () => { newSession() })
  await act(async () => { finish({ id: 20, batchNo: 'INIT-RECOUNT-1', status: status === 6 ? 3 : 5 }) })
  expect(mocks.okFn).not.toHaveBeenCalled()
  expect(mocks.errFn).not.toHaveBeenCalled()
  await vi.waitFor(() => expect(host.textContent).toContain('INIT-OTHER-USER'))
  expect(mocks.listApi).toHaveBeenCalledTimes(2)
})

test('切仓时未完成的待办查询及时终止，迟到旧仓列表不覆盖新结果', async () => {
  await bindWarehouse(1)
  let finish!: (value: unknown) => void
  const previous = mocks.batches
  mocks.listApi.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  await act(async () => {
    root.render(<QueryClientProvider client={qc}><MemoryRouter><PdaStockInitPage /></MemoryRouter></QueryClientProvider>)
  })
  const first = mocks.listApi.mock.calls[0][0]
  mocks.batches = [{ ...mocks.batches[0], batchNo: 'INIT-SECOND', warehouseId: 2 }]
  await act(async () => { await bindWarehouse(2) })
  expect(first.signal.aborted).toBe(true)
  await act(async () => { finish(previous) })
  await vi.waitFor(() => expect(host.textContent).toContain('INIT-SECOND'))
  expect(host.textContent).not.toContain('INIT-RECOUNT-1')
})

test('核实提交时轮询结果已换版，旧画面的保存事件不能发出', async () => {
  publishVerifiedItem('v1', 4)
  await openFirstItem()
  const save = button('保存本商品逐箱核实')
  publishVerifiedItem('v2', 6)
  await act(async () => {
    qc.setQueriesData({ queryKey: ['pda-stock-init-pending'] }, mocks.batches)
    save.click()
  })
  expect(mocks.verifyApi).not.toHaveBeenCalled()
})

test('设备绑定仓只显示本仓期初任务，即使服务混入异仓批次', async () => {
  await bindWarehouse(1)
  mocks.batches.push({ ...mocks.batches[0], id: 40, warehouseId: 2, batchNo: 'INIT-FOREIGN' })
  await openBatches()
  expect(host.textContent).not.toContain('INIT-FOREIGN')
})

test.each([true, false])('离开原作业范围后忽略迟到的核实结果，成功=%s', async success => {
  await bindWarehouse(1)
  publishVerifiedItem('v1', 4)
  await openFirstItem()
  let finish!: () => void
  mocks.verifyApi.mockReturnValueOnce(new Promise((resolve, reject) => {
    finish = () => success
      ? resolve({ batchId: 20, itemId: 201, verifiedQty: 4, createdBarcodes: [], printJobIds: [] })
      : reject(new Error('原作业失败'))
  }))
  await act(async () => button('保存本商品逐箱核实').click())
  await untilReady(() => mocks.verifyApi.mock.calls.length >= 1)
  expect(mocks.verifyApi).toHaveBeenCalledTimes(1)
  await act(async () => { await bindWarehouse(2) })
  await act(async () => { finish() })
  expect(mocks.okFn).not.toHaveBeenCalled()
  expect(mocks.errFn).not.toHaveBeenCalled()
  expect(mocks.listApi).toHaveBeenCalledTimes(2)
  expect(host.textContent).not.toContain('INIT-RECOUNT-1')
})

async function showAgain() {
  await act(async () => { root.unmount() })
  qc.clear()
  root = createRoot(host)
  await act(async () => {
    root.render(<QueryClientProvider client={qc}><MemoryRouter><PdaStockInitPage /></MemoryRouter></QueryClientProvider>)
  })
}

async function untilReady(probe: () => boolean) {
  for (let i = 0; i < 100 && !probe(); i++) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
  }
  expect(probe()).toBe(true)
}

const postButton = 'ERP 已确认 · 执行期初核实落账'
const latePost = { status: 'success', resourceType: 'stock_init_batch', resourceId: 20, data: { id: 20, status: 3, batchNo: 'INIT-RECOUNT-1' } }
async function uncertainPost() {
  verifiedBatch(6)
  mocks.completeApi.mockRejectedValueOnce(new Error('network timeout'))
  await openBatches()
  await viewBatch()
  await act(async () => { button(postButton).click() })
  await untilReady(() => mocks.statusApi.mock.calls.length > 0 && button('确认上次结果')?.disabled === false)
  return mocks.completeApi.mock.calls[0][1]
}

test('期初落账未收到回复，批次消失仍能在关页、重新登录后查到同仓原单，不自动重发', async () => {
  const key = await uncertainPost()
  expect(button(postButton)).toBeUndefined()
  expect(mocks.statusApi).toHaveBeenCalledWith(key, 'stock_init.complete.20', expect.anything())
  mocks.batches = []
  await act(async () => { login(17) })
  mocks.statusApi.mockClear()
  await showAgain()
  expect(host.textContent).not.toContain('INIT-RECOUNT-1')
  expect(mocks.statusApi).not.toHaveBeenCalled()
  await act(async () => { await bindWarehouse(2); login() })
  expect(host.textContent).not.toContain('INIT-RECOUNT-1')
  expect(mocks.statusApi).not.toHaveBeenCalled()
  await act(async () => { await bindWarehouse(1) })
  await untilReady(() => button('确认上次结果')?.disabled === false)
  expect(host.textContent).toContain('INIT-RECOUNT-1')
  expect(mocks.statusApi).toHaveBeenCalledWith(key, 'stock_init.complete.20', expect.anything())
  expect(host.textContent).not.toContain('暂无待核实的期初导入单')
  mocks.statusApi.mockResolvedValue(latePost)
  await act(async () => { button('确认上次结果').click() })
  await untilReady(() => mocks.okFn.mock.calls.some(c => c[0].includes('INIT-RECOUNT-1')))
  expect(mocks.completeApi).toHaveBeenCalledTimes(1)
  expect(button('确认上次结果')).toBeUndefined()
  await showAgain()
  expect(mocks.okFn).toHaveBeenCalledTimes(1)
})

test('失去执行权、查不到原批次时，原结果仍能查，不能重发', async () => {
  const key = await uncertainPost()
  mocks.canExecute = false
  mocks.listApi.mockRejectedValue(new Error('读取失败'))
  mocks.statusApi.mockClear()
  await showAgain()
  await untilReady(() => mocks.statusApi.mock.calls.length > 0 && button('确认上次结果')?.disabled === false)
  expect(mocks.statusApi).toHaveBeenCalledWith(key, 'stock_init.complete.20', expect.anything())
  expect(button('按原请求重试落账')).toBeUndefined()
  expect(mocks.completeApi).toHaveBeenCalledTimes(1)
})

test('核实超时后锁定原输入，重开时按保存时的逐箱内容和版本重试，不自动提交', async () => {
  publishVerifiedItem('v1', 4)
  await openFirstItem()
  await editQty('3')
  mocks.verifyApi.mockRejectedValueOnce(new Error('请求超时'))
  await act(async () => button('保存本商品逐箱核实').click())
  await untilReady(() => button('按原请求重试保存')?.disabled === false)
  expect(button('保存本商品逐箱核实')).toBeUndefined()
  expect(boxQty()?.matches(':disabled') ?? true).toBe(true)
  const first = mocks.verifyApi.mock.calls[0]
  expect(first[2].existingScans[0].qty).toBe(3)
  expect(mocks.statusApi).toHaveBeenCalledWith(first[3], 'stock_init.verify.201', expect.anything())
  publishVerifiedItem('v2', 7, true)
  mocks.statusApi.mockClear()
  await showAgain()
  await untilReady(() => mocks.statusApi.mock.calls.length > 0 && button('按原请求重试保存')?.disabled === false)
  expect(host.textContent).toContain('QA-RECOUNT')
  expect(mocks.verifyApi).toHaveBeenCalledTimes(1)
  await act(async () => button('按原请求重试保存').click())
  await untilReady(() => mocks.verifyApi.mock.calls.length === 2)
  expect(mocks.verifyApi.mock.calls[1]).toEqual(first)
})

test('客户端不支持可靠恢复时不提交期初，也不丢失本机输入', async () => {
  publishVerifiedItem('v1', 4)
  await openFirstItem()
  await editQty('3')
  Reflect.deleteProperty(navigator, 'locks')
  await act(async () => button('保存本商品逐箱核实').click())
  expect(mocks.verifyApi).not.toHaveBeenCalled()
  expect(mocks.errFn).toHaveBeenCalled()
  expect(boxQty().value).toBe('3')
})

test('服务仍在处理、旧版查无记录和查询失败只允许核对，确认新版可重试才显示相应按钮', async () => {
  mocks.statusApi.mockResolvedValueOnce({ status: 'pending', data: null, message: '核实中' })
  const key = await uncertainPost()
  expect(button('按原请求重试落账')).toBeUndefined()
  for (const status of [{ ...notFound, stockInitReceiptVersion: undefined }, notFound, null, notFound] as const) {
    if (status) mocks.statusApi.mockResolvedValueOnce(status)
    else mocks.statusApi.mockRejectedValueOnce(new Error('暂时断线'))
    const calls = mocks.statusApi.mock.calls.length
    await act(async () => button('确认上次结果').click())
    await untilReady(() => mocks.statusApi.mock.calls.length > calls && button('确认上次结果')?.disabled === false)
    expect(Boolean(button('按原请求重试落账'))).toBe(status === notFound)
  }
  mocks.statusApi.mockResolvedValueOnce(latePost)
  await act(async () => button('按原请求重试落账').click())
  await untilReady(() => button('确认上次结果') === undefined)
  expect(mocks.statusApi).toHaveBeenLastCalledWith(key, 'stock_init.complete.20', expect.anything())
  expect(mocks.completeApi).toHaveBeenCalledTimes(1)
})

test('重试前重新核对期间权限已撤销时不重投，保留原记录', async () => {
  const key = await uncertainPost()
  await untilReady(() => button('按原请求重试落账')?.disabled === false)
  let resolve!: (value: typeof notFound) => void
  mocks.statusApi.mockReturnValueOnce(new Promise(done => { resolve = done }))
  const count = mocks.statusApi.mock.calls.length
  await act(async () => button('按原请求重试落账').click())
  await untilReady(() => mocks.statusApi.mock.calls.length > count)
  mocks.canExecute = false
  await act(async () => { useAuthStore.getState().updateUser({ permissions: [] }) })
  await act(async () => { resolve(notFound) })
  await showAgain()
  await untilReady(() => button('确认上次结果')?.disabled === false)
  expect(mocks.statusApi).toHaveBeenLastCalledWith(key, 'stock_init.complete.20', expect.anything())
  expect(mocks.completeApi).toHaveBeenCalledTimes(1)
  expect(button('按原请求重试落账')).toBeUndefined()
})

test('落账正在等待时明确展示进度，不能再落账或查到尚未返回的原单', async () => {
  verifiedBatch(6)
  let resolve!: (value: typeof latePost.data) => void
  mocks.completeApi.mockReturnValueOnce(new Promise(done => { resolve = done }))
  await openBatches()
  await viewBatch()
  await act(async () => button(postButton).click())
  await untilReady(() => mocks.completeApi.mock.calls.length === 1)
  expect(host.textContent).toContain('期初落账提交中')
  expect(button('确认上次结果')).toBeUndefined()
  expect(button(postButton)).toBeUndefined()
  await act(async () => { resolve(latePost.data) })
  await untilReady(() => mocks.okFn.mock.calls.length === 1)
  expect(mocks.statusApi).not.toHaveBeenCalled()
})

function currentLabelJob(id: number | null) {
  const items = mocks.batches[0].items as Array<{ scans: Array<{ printJobId: number | null }> }>
  items[0].scans[1].printJobId = id
}

test.each([73, null])('刷新时同事已作废刚建的标签，只能打印当前明细保留的任务 %s', async id => {
  useAuthStore.getState().updateUser({ permissions: [PERMISSIONS.PRINT_JOB_CREATE] })
  publishVerifiedItem('v1', 4)
  currentLabelJob(id)
  await openFirstItem()
  mocks.locationApi.mockResolvedValueOnce({ id: 4, code: 'A-02', warehouseId: 1, status: 1 })
  await manualScan('A-02')
  await act(async () => button('添加一箱').click())
  mocks.verifyApi.mockImplementationOnce(async () => {
    publishVerifiedItem('v3', 4)
    currentLabelJob(id)
    return {
      batchId: 20, itemId: 201, verifiedQty: 10, zeroConfirmed: false,
      createdBarcodes: [{ containerId: 881, barcode: 'I001281', printJobId: 81, qty: 4, locationCode: 'A-02' }],
      printJobIds: [81],
    }
  })
  const previous = mocks.listApi.mock.calls.length
  await act(async () => button('保存本商品逐箱核实').click())
  await untilReady(() => mocks.listApi.mock.calls.length > previous && button('保存本商品逐箱核实')?.disabled === false)
  expect(mocks.verifyApi).toHaveBeenCalledTimes(1)
  expect(host.textContent).not.toContain('I001281')
  expect(host.textContent).toContain('I009920')
  expect(host.textContent).not.toContain('打印新建期初条码标签（2 张）')
  if (id) {
    await act(async () => button('打印新建期初条码标签（1 张）').click())
    expect(mocks.releaseApi).toHaveBeenCalledExactlyOnceWith([id], undefined)
  } else {
    expect(host.textContent).not.toContain('打印新建期初条码标签')
    expect(host.textContent).toContain('1 张待复扫标签未关联打印任务')
    expect(mocks.releaseApi).not.toHaveBeenCalled()
  }
  expect(mocks.okFn.mock.calls.at(-1)?.[0]).not.toContain('请打印贴标')
})

test('待作废标签从放行清单移除，恢复后只能放行原任务', async () => {
  useAuthStore.getState().updateUser({ permissions: [PERMISSIONS.PRINT_JOB_CREATE] })
  publishVerifiedItem('v1', 4)
  currentLabelJob(73)
  await openFirstItem()
  expect(host.textContent).toContain('打印新建期初条码标签（1 张）')
  await removeLabel()
  expect(host.textContent).not.toContain('打印新建期初条码标签')
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="恢复条码 I009920"]')!.click())
  await act(async () => button('打印新建期初条码标签（1 张）').click())
  expect(mocks.releaseApi).toHaveBeenCalledExactlyOnceWith([73], undefined)
})

test('复扫完成的标签未关联打印编号时不再提示处理打印', async () => {
  publishVerifiedItem('v1', 4, true)
  currentLabelJob(null)
  await openFirstItem()
  expect(host.textContent).not.toContain('待复扫标签未关联打印任务')
})

test.each([2, 5, 6])('只读明细使用记录标题，保留独立的打印放行权限，批次状态 %i', async status => {
  mocks.canExecute = false
  useAuthStore.getState().updateUser({ permissions: [PERMISSIONS.PRINT_JOB_CREATE] })
  Object.assign(mocks.batches[0], { status })
  publishVerifiedItem('v1', 4, true)
  currentLabelJob(73)
  await openFirstItem()
  expect(host.querySelector('h1')?.textContent).toBe('期初核实记录')
  expect(host.querySelector('input,textarea')).toBeNull()
  expect(host.textContent).toContain('打印新建期初条码标签（1 张）')
  expect(button('保存本商品逐箱核实')).toBeUndefined()
})

test('有核实权而无打印放行权时不提供打印按钮', async () => {
  publishVerifiedItem('v1', 4)
  currentLabelJob(73)
  await openFirstItem()
  expect(host.querySelector('h1')?.textContent).toBe('期初逐箱核实')
  expect(host.textContent).not.toContain('打印新建期初条码标签')
  expect(button('保存本商品逐箱核实')).toBeDefined()
})
