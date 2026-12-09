// @vitest-environment jsdom
/**
 * 待出库退货任务列表：**出库后 total 必须刷新**。
 *
 * 列表路径（ship.tsx:239 的「确认出库」）不切「出库完成」整页，只 `invalidateQueries(['return-out-pending'])`
 * 让 useInfiniteQuery 重取。若这一步失效，任务出库后仍留在列表里，操作员会对着已完成的单重复点——
 * 本测试把「点一次出库 → 列表重取 → 标题数字跟着变」整条链路钉死。
 *
 * 断言的是**重取行为**（getReturnOutPendingApi 被再次调用）而不只是最终文本：
 * 文本可能因其它原因变化，但「出库成功后重新拉过列表」才是刷新成立的必要条件。
 */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import Page from './ship'

const api = vi.hoisted(() => ({
  confirm: vi.fn(), pending: vi.fn(), ship: vi.fn(), task: vi.fn(), pkg: vi.fn(),
  getPhotos: vi.fn(), uploadPhoto: vi.fn(), deletePhoto: vi.fn(), fetchPhotoBlob: vi.fn(),
  ok: vi.fn(), err: vi.fn(), warn: vi.fn(),
}))

const samplePhoto = (taskId = 21, id = 901) => ({
  id,
  taskId,
  saleOrderId: null,
  warehouseId: 1,
  mimeType: 'image/jpeg',
  byteSize: 12345,
  sha256: `sha-${taskId}-${id}`,
  remark: null,
  uploadedBy: 1,
  uploadedByName: '仓库员',
  createdAt: '2026-12-09T00:00:00.000Z',
})

vi.mock('@/api/warehouse-tasks', () => ({
  getReturnOutPendingApi: api.pending,
  shipTaskApi: api.ship,
  getTaskByIdApi: api.task,
  getTaskShipPhotosApi: api.getPhotos,
  uploadTaskShipPhotoApi: api.uploadPhoto,
  deleteTaskShipPhotoApi: api.deletePhoto,
  fetchTaskShipPhotoBlobApi: api.fetchPhotoBlob,
}))
vi.mock('@/api/packages', () => ({
  getPackageByBarcodeApi: api.pkg,
  verifyPackageShipApi: vi.fn().mockResolvedValue({ verifiedCount: 1, totalActiveCount: 1, allVerified: true }),
}))
vi.mock('@/hooks/usePdaFeedback', () => ({
  usePdaFeedback: () => ({ flash: null, ok: api.ok, err: api.err, warn: api.warn }),
}))
vi.mock('@/hooks/useCriticalPdaAction', () => ({
  useCriticalPdaAction: ({ onConfirmed }: { onConfirmed: (result: unknown) => unknown }) => { api.confirm.mockImplementation(onConfirmed); return ({
    run: async (execute: (key: string) => Promise<unknown>) => {
      const data = await execute('stable-key')
      await onConfirmed(data)
      return { kind: 'success', data }
    },
    blockedReason: null, pendingRecord: null, confirming: false, phase: 'idle', phaseMessage: null,
    lastErrorMessage: null, submitBlocked: false,
    confirmPending: async () => null, clearPending: () => {}, clearError: () => {},
  }) },
}))

const task = (id: number, taskNo: string) => ({
  id, taskNo, taskType: 'sale_return_out' as const, returnId: id, partyName: `客户${id}`,
  warehouseId: 1, warehouseName: '主仓', priority: 1, itemCount: 1, totalRequired: 3,
  createdAt: '2026-09-27T00:00:00.000Z',
})

let root: Root
let host: HTMLDivElement
let qc: QueryClient

beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.resetAllMocks()
  // 首次：2 张待出库。之后（出库成功 → invalidate → 重取）：只剩 1 张，总数变 1。
  api.pending
    .mockResolvedValueOnce({ list: [task(1, 'WT-RET-A'), task(2, 'WT-RET-B')], total: 2, page: 1, pageSize: 100 })
    .mockResolvedValue({ list: [task(2, 'WT-RET-B')], total: 1, page: 1, pageSize: 100 })
  api.ship.mockImplementation(async (taskId: number) => ({ taskId }))
  api.task.mockResolvedValue({ id: 1, status: 6, statusName: '待出库', shipPhotos: [samplePhoto(1, 501)] })
  api.getPhotos.mockResolvedValue([])
  api.uploadPhoto.mockImplementation(async (taskId: number) => samplePhoto(taskId, 999))
  api.deletePhoto.mockResolvedValue({ deleted: true, id: 901 })
  api.fetchPhotoBlob.mockResolvedValue(new Blob(['img'], { type: 'image/jpeg' }))
  qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/pda/ship']}><Page /></MemoryRouter>
      </QueryClientProvider>,
    )
  })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
})
afterEach(async () => { await act(async () => { root.unmount(); qc.clear() }); host.remove() })

test('列表点「确认出库」后，待出库列表被重新拉取且 total 从 2 刷成 1', async () => {
  expect(host.textContent).toContain('待出库的退货任务（2）')
  expect(host.textContent).toContain('WT-RET-A')
  expect(api.pending).toHaveBeenCalledTimes(1)

  const shipButtons = [...host.querySelectorAll('button')].filter(b => b.textContent?.includes('确认出库'))
  expect(shipButtons).toHaveLength(2)

  await act(async () => { (shipButtons[0] as HTMLButtonElement).click() })
  // 点击后先弹出二次确认弹窗，等待退货明细加载完成前不得直接出库
  expect(api.ship).not.toHaveBeenCalled()
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
  const dialog = document.querySelector('[role="dialog"]')
  expect(dialog).not.toBeNull()
  const confirmBtn = [...dialog!.querySelectorAll('button')].find(b => b.textContent?.includes('确认出库'))!
  await act(async () => { (confirmBtn as HTMLButtonElement).click() })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })

  expect(api.ship).toHaveBeenCalledWith(1, 'stable-key')
  expect(api.pending.mock.calls.length).toBeGreaterThanOrEqual(2)   // invalidate 真的触发了重取
  expect(host.textContent).toContain('待出库的退货任务（1）')          // total 刷新
  expect(host.textContent).not.toContain('WT-RET-A')               // 已出库的单从列表消失
  expect(host.textContent).toContain('WT-RET-B')                   // 未出库的仍在
})

test('出库入口提示物流码、箱码及逐箱核对要求', () => {
  expect(host.textContent).toContain('扫描物流码或箱码')
  expect(host.textContent).toContain('请逐箱扫描本任务全部物流码或箱码')
})

async function scanBox(barcode = 'BOX1') {
  const manual=[...host.querySelectorAll('button')].find(b=>b.textContent==='手动输入')
  if (manual) await act(async()=>manual.click())
  const input=host.querySelector<HTMLInputElement>('[data-scanner-manual]')!
  await act(async()=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,barcode);input.dispatchEvent(new Event('input',{bubbles:true}))})
  await act(async()=>{input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));await new Promise(r=>setTimeout(r,10))})
}

const twoBoxShipInfo = (scannedBarcode: string) => ({
  packageId: scannedBarcode === 'L000001' ? 101 : 102,
  barcode: scannedBarcode,
  packageStatus: 2 as const,
  packageStatusName: '已打包',
  warehouseTaskId: 21,
  taskNo: 'WT-BATCH-2',
  customerName: '多批客户',
  warehouseName: '第二仓',
  warehouseTaskStatus: 6,
  taskStatus: 6,
  shipPhotos: [samplePhoto(21, 901)],
  packages: [
    {
      id: 101,
      barcode: 'L000001',
      status: 2 as const,
      statusName: '已打包',
      remark: null,
      createdAt: '2026-09-27T00:00:00.000Z',
      items: [{ id: 1, productId: 11, productCode: 'P001', productName: 'A型铰链', unit: '个', qty: 6, labelBarcode: 'I000101' }],
    },
    {
      id: 102,
      barcode: 'L000002',
      status: 2 as const,
      statusName: '已打包',
      remark: null,
      createdAt: '2026-09-27T00:01:00.000Z',
      items: [{ id: 2, productId: 12, productCode: 'P002', productName: 'B型底座', unit: '套', qty: 4, labelBarcode: 'I000102' }],
    },
  ],
})

test('多箱任务必须逐箱扫码核对每箱所装商品，未核全禁止出库，核全后点击确认出库', async () => {
  api.pkg.mockImplementation(async (barcode: string) => twoBoxShipInfo(barcode))

  await scanBox('L000001')
  expect(api.ship).not.toHaveBeenCalled()
  expect(host.textContent).toContain('已核对 1 / 2 箱')
  expect(host.textContent).toContain('A型铰链')
  expect(host.textContent).toContain('B型底座')
  const disabledBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('请先逐箱扫码核对')) as HTMLButtonElement | undefined
  expect(disabledBtn?.disabled).toBe(true)

  api.pkg.mockResolvedValueOnce({
    ...twoBoxShipInfo('L999999'),
    warehouseTaskId: 99,
    taskNo: 'WT-OTHER',
  })
  await scanBox('L999999')
  expect(api.err).toHaveBeenCalledWith(expect.stringContaining('与当前正在核对的任务 WT-BATCH-2 不一致'))
  expect(host.textContent).toContain('已核对 1 / 2 箱')

  await scanBox('L000002')
  expect(api.ship).not.toHaveBeenCalled()
  expect(host.textContent).toContain('全部 2 箱已核对')
  const confirmBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('确认本任务出库')) as HTMLButtonElement | undefined
  expect(confirmBtn?.disabled).toBe(false)

  await act(async () => { confirmBtn!.click() })
  await act(async () => { await new Promise(r => setTimeout(r, 10)) })
  expect(api.ship).toHaveBeenCalledWith(21, 'stable-key')
  expect(host.textContent).toContain('本任务出库完成')
  expect(host.textContent).toContain('仓库任务 WT-BATCH-2')
  expect(host.textContent).toContain('本批已发往 多批客户，整单进度请查看销售单')
  expect(host.textContent).not.toContain('多批客户 已完成发货')
})
test('库存码误扫不会查询包裹或发起出库', async () => {
  await scanBox('I000001')
  expect(api.err).toHaveBeenCalledWith(expect.stringContaining('扫描物流条码或箱码'))
  expect(api.pkg).not.toHaveBeenCalled()
  expect(api.ship).not.toHaveBeenCalled()
})
test('FE07 已出库包裹提示任务已完成，不重复发起出库',async()=>{
  api.pkg.mockResolvedValue({warehouseTaskId:21,taskNo:'WT-BATCH-2',customerName:'多批客户',warehouseTaskStatus:7,packages:[]})
  await scanBox()
  expect(api.err).toHaveBeenCalledWith('该任务已完成出库')
  expect(api.ship).not.toHaveBeenCalled()
})

test('核对旧任务出库后再扫待打包的新任务仍显示待打包', async () => {
  await act(async () => { await api.confirm({taskId: 99}) })
  api.pkg.mockResolvedValue({warehouseTaskId:21, taskNo:'WT21', customerName:'测试', warehouseTaskStatus:5, packages:[], barcode:'L000021'})
  await scanBox()
  expect(host.textContent).not.toContain('本任务出库完成')
  expect(api.ship).not.toHaveBeenCalled()
  expect(api.pending.mock.calls.length).toBeGreaterThan(1)
})

test('当前包裹不得用其它任务的成功回执显示完成页', async () => {
  api.ship.mockResolvedValue({taskId:199})
  api.pkg.mockResolvedValue({warehouseTaskId:21,taskNo:'WT21',customerName:'测试',warehouseTaskStatus:6,packages:[],shipPhotos:[samplePhoto(21,901)]})
  await scanBox()
  const confirmBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('确认本任务出库')) as HTMLButtonElement | undefined
  expect(confirmBtn?.disabled).toBe(false)
  await act(async () => { confirmBtn!.click() })
  await act(async () => { await new Promise(r => setTimeout(r, 10)) })
  expect(host.textContent).not.toContain('本任务出库完成')
})

test('未上传出库留证照片时禁止确认出库，上传照片后解锁确认按钮', async () => {
  const noPhotoInfo = {
    ...twoBoxShipInfo('L000001'),
    packages: [twoBoxShipInfo('L000001').packages[0]],
    shipPhotos: [],
  }
  api.pkg.mockResolvedValueOnce(noPhotoInfo)
  await scanBox('L000001')

  expect(host.textContent).toContain('必拍 · 至少 1 张')
  const blockedBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('请先拍照上传出库留证')) as HTMLButtonElement | undefined
  expect(blockedBtn).toBeDefined()
  expect(blockedBtn?.disabled).toBe(true)

  const cameraInput = host.querySelector<HTMLInputElement>('[data-testid="ship-photo-camera-input"]')!
  const fakeFile = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], 'proof.jpg', { type: 'image/jpeg' })
  Object.defineProperty(cameraInput, 'files', { value: [fakeFile], configurable: true })
  await act(async () => {
    cameraInput.dispatchEvent(new Event('change', { bubbles: true }))
    await new Promise(r => setTimeout(r, 20))
  })

  expect(api.uploadPhoto).toHaveBeenCalledTimes(1)
  const readyBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('确认本任务出库')) as HTMLButtonElement | undefined
  expect(readyBtn).toBeDefined()
  expect(readyBtn?.disabled).toBe(false)
})

test('直连电子面单未取号时禁用确认出库，点击刷新变为已取号后展示单号并允许出库', async () => {
  const singleBoxPending = {
    ...twoBoxShipInfo('L000001'),
    packages: [twoBoxShipInfo('L000001').packages[0]],
    directWaybillSummary: {
      isDirectCarrier: true,
      waybillEnabled: true,
      requiresClosure: true,
      carrierName: '顺丰直连',
      platformCode: 'sf',
      ready: false,
      status: 'pending' as const,
      totalCount: 1,
      fetchedCount: 0,
      pendingCount: 1,
      failedCount: 0,
      trackingNos: [],
      errorMessage: null,
      waybills: [],
    },
  }
  const singleBoxReady = {
    ...singleBoxPending,
    directWaybillSummary: {
      ...singleBoxPending.directWaybillSummary,
      ready: true,
      status: 'ready' as const,
      fetchedCount: 1,
      pendingCount: 0,
      trackingNos: ['SF88888888'],
    },
  }
  api.pkg
    .mockResolvedValueOnce(singleBoxPending)
    .mockResolvedValueOnce(singleBoxReady)

  await scanBox('L000001')
  expect(host.textContent).toContain('直连电子面单 · 顺丰直连')
  expect(host.textContent).toContain('仍在取号中')
  const blockedBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('直连面单未就绪')) as HTMLButtonElement | undefined
  expect(blockedBtn?.disabled).toBe(true)

  const refreshBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('刷新运单状态')) as HTMLButtonElement | undefined
  expect(refreshBtn).toBeDefined()
  await act(async () => { refreshBtn!.click() })
  await act(async () => { await new Promise(r => setTimeout(r, 10)) })

  expect(host.textContent).toContain('SF88888888')
  const confirmBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('确认本任务出库')) as HTMLButtonElement | undefined
  expect(confirmBtn?.disabled).toBe(false)
})
