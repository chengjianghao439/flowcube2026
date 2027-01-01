// @vitest-environment jsdom
/**
 * 待出库退货任务列表：**出库后 total 必须刷新**。
 *
 * 列表路径（先去核对再确认出库）不切「出库完成」整页，只 `invalidateQueries(['return-out-pending'])`
 * 让 useInfiniteQuery 重取。若这一步失效，任务出库后仍留在列表里，操作员会对着已完成的单重复点——
 * 本测试把「点一次出库 → 列表重取 → 标题数字跟着变」整条链路钉死。
 *
 * 断言的是**重取行为**（getReturnOutPendingApi 被再次调用）而不只是最终文本：
 * 文本可能因其它原因变化，但「出库成功后重新拉过列表」才是刷新成立的必要条件。
 */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useAuthStore } from '@/store/authStore'
import type { User } from '@/types'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import Page from './ship'

const api = vi.hoisted(() => ({
  confirm: vi.fn(), pending: vi.fn(), ship: vi.fn(), task: vi.fn(), pkg: vi.fn(), pkgs: vi.fn(),
  verifyReturnBarcode: vi.fn(),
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
  verifyReturnBarcodeApi: api.verifyReturnBarcode,
  getTaskShipPhotosApi: api.getPhotos,
  uploadTaskShipPhotoApi: api.uploadPhoto,
  deleteTaskShipPhotoApi: api.deletePhoto,
  fetchTaskShipPhotoBlobApi: api.fetchPhotoBlob,
}))
vi.mock('@/api/packages', () => ({
  getPackageByBarcodeApi: api.pkg,
  getPackagesApi: api.pkgs,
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

test('列表点「去核对实物」并确认出库后，待出库列表被重新拉取且 total 从 2 刷成 1', async () => {
  expect(host.textContent).toContain('待出库的退货任务（2）')
  expect(host.textContent).toContain('WT-RET-A')
  expect(api.pending).toHaveBeenCalledTimes(1)

  const shipButtons = [...host.querySelectorAll('button')].filter(b => b.textContent === '去核对实物')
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

test('出库入口提示物流码或箱码，无退货任务时在空态展示逐箱核对说明', async () => {
  expect(host.textContent).toContain('扫描物流码或箱码')
  expect(host.textContent).not.toContain('请逐箱扫描本任务全部物流码或箱码')

  await act(async () => { root.unmount(); qc.clear() })
  api.pending.mockResolvedValue({ list: [], total: 0, page: 1, pageSize: 100 })
  root = createRoot(host)
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/pda/ship']}><Page /></MemoryRouter>
      </QueryClientProvider>,
    )
  })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
  expect(host.textContent).toContain('请逐箱扫描本任务全部物流码或箱码')
})

test('作业权撤销时标题切到进度，扫码入口同时消失', async () => {
  const prev = useAuthStore.getState().user
  try {
    expect(host.querySelector('h1')?.textContent).toBe('出库确认')
    await act(async () => useAuthStore.setState({ user: { id: 10, roleId: 37, permissions: ['pda.warehouse.execute', 'warehouse.task.view'] } as User }))
    expect(host.querySelector('h1')?.textContent).toBe('出库进度')
    expect(host.textContent).not.toContain('扫描物流码或箱码出库')
    expect(api.ship).not.toHaveBeenCalled()
  } finally { await act(async () => useAuthStore.setState({ user: prev })) }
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

async function openShipment() {
  await act(async () => { root.unmount() })
  root = createRoot(host)
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/pda/ship/21']}>
          <Routes>
            <Route path="/pda/ship/:id" element={<Page />} />
            <Route path="/pda/ship" element={<Page />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    )
  })
}

const action = (label: string) => [...host.querySelectorAll('button')].find(b => b.textContent === label)

test.each(['切换', '继续出库'])('指定单据点%s后重新显示通用出库列表和扫码栏', async label => {
  api.pkgs.mockResolvedValue([{ barcode: 'L000001', status: 2 }])
  api.pkg.mockResolvedValue(twoBoxShipInfo('L000001'))
  await openShipment()
  expect(host.textContent).toContain('WT-BATCH-2')
  if (label === '继续出库') await act(async () => { await api.confirm({ taskId: 21 }) })
  await act(async () => { action(label)!.click() })
  await act(async () => { await new Promise(r => setTimeout(r, 10)) })
  expect(host.textContent).toContain('WT-RET-B')
  expect(host.textContent).not.toContain('WT-BATCH-2')
  expect(action('手动输入')).toBeDefined()
  expect(api.ship).not.toHaveBeenCalled()
})

test('刷新包裹期间不允许切换，避免旧响应重新占用出库页', async () => {
  api.pkgs.mockResolvedValue([{ barcode: 'L000001', status: 2 }])
  const details = twoBoxShipInfo('L000001')
  let finish!: (value: typeof details) => void
  const latest = new Promise<typeof details>(resolve => { finish = resolve })
  api.pkg.mockResolvedValueOnce(details).mockReturnValueOnce(latest)
  await openShipment()
  await act(async () => { action('刷新')!.click() })
  expect(action('切换')?.disabled).toBe(true)
  await act(async () => { finish(details) })
  expect(action('切换')?.disabled).toBe(false)
})

test('指定任务中箱码反查的单据不一致时留在原单重试', async () => {
  api.pkgs.mockResolvedValue([{ barcode: 'L000001', status: 2 }])
  api.pkg.mockResolvedValue({ ...twoBoxShipInfo('L000001'), warehouseTaskId: 99, taskNo: 'WT-OTHER' })
  await openShipment()
  expect(host.textContent).toContain('出库任务 #21 加载失败')
  expect(host.textContent).not.toContain('WT-OTHER')
  expect(action('手动输入')).toBeUndefined()
  expect(action('重试')).toBeDefined()
})

test('指定任务在第一箱之前也不能被其他单的箱码替换', async () => {
  api.pkgs.mockResolvedValue([{ barcode: 'L000001', status: 2 }])
  api.pkg.mockResolvedValueOnce(twoBoxShipInfo('L000001')).mockResolvedValueOnce({
    ...twoBoxShipInfo('L000099'), warehouseTaskId: 99, taskNo: 'WT-OTHER',
  })
  await openShipment()
  expect(host.textContent).toContain('已核对 0 / 2 箱')
  await scanBox('L000099')
  expect(host.textContent).toContain('WT-BATCH-2')
  expect(host.textContent).not.toContain('WT-OTHER')
  expect(api.err).toHaveBeenCalledWith(expect.stringContaining('切换'))
})

test.each([
  ['已出库', { warehouseTaskStatus: 7 }],
  ['拣货退回', { cancelRequestedAt: '2026-12-13T09:12:00Z' }],
  ['改单', { adjustmentPending: true }],
] as const)('指定单据%s时只展示状态，不能收箱码、拍照或确认出库', async (message, flags) => {
  api.pkgs.mockResolvedValue([{ barcode: 'L000001', status: 2 }])
  api.pkg.mockResolvedValue({ ...twoBoxShipInfo('L000001'), ...flags })
  await openShipment()
  expect(host.textContent).toContain(message)
  expect(action('手动输入')).toBeUndefined()
  expect(host.querySelector('input[type=file]')).toBeNull()
  expect(host.textContent).not.toContain('请先逐箱扫码核对')
  expect(action('切换')).toBeDefined()
})

test('无有效箱时不进入已作废的包裹，也不引导扫描其他任务', async () => {
  api.pkgs.mockResolvedValue([{ barcode: 'L000001', status: 3 }])
  api.task.mockResolvedValue({ id: 21, taskNo: 'WT-BATCH-2', taskType: 'sale', status: 5 })
  await openShipment()
  expect(host.textContent).toContain('暂无有效物流箱')
  expect(api.pkg).not.toHaveBeenCalled()
  expect(action('手动输入')).toBeUndefined()
  expect(action('返回出库列表')).toBeDefined()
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

test('按米管理的包裹出库与退货出库均沿用实际商品单位，不写死“件”', async () => {
  const meterShipInfo = {
    ...twoBoxShipInfo('L000901'),
    packages: [{
      id: 901,
      barcode: 'L000901',
      status: 2,
      items: [{ id: 1, productId: 10, productCode: 'P-M', productName: '铝型材导轨', qty: 12.5, unit: '米' }],
    }],
  }
  api.pkg.mockResolvedValueOnce(meterShipInfo)
  await scanBox('L000901')
  expect(host.textContent).toContain('1箱 / 12.5 米')
  expect(host.textContent).toContain('共 12.5 米')
  expect(host.textContent).not.toContain('12.5件')
  expect(host.textContent).not.toContain('12.5 件')
})

test('深链 /pda/ship/:id 读取包裹失败时停留在目标单号并提供重试，不串台展示其他退货任务', async () => {
  await act(async () => { root.unmount() })
  api.pkgs
    .mockRejectedValueOnce(new Error('服务暂时不可用 503'))
    .mockResolvedValueOnce([{ id: 501, barcode: 'L000501', status: 2 }])
  api.pkg.mockResolvedValueOnce({
    ...twoBoxShipInfo('L000501'),
    warehouseTaskId: 101,
    taskNo: 'WT-QA-ship',
    packages: [{
      id: 501,
      barcode: 'L000501',
      status: 2,
      items: [{ id: 1, productId: 10, productCode: 'P-M', productName: '导轨', qty: 12.5, unit: '米' }],
    }],
  })
  root = createRoot(host)
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/pda/ship/101']}>
          <Routes>
            <Route path="/pda/ship/:id" element={<Page />} />
            <Route path="/pda/ship" element={<Page />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    )
  })
  await act(async () => { await new Promise(r => setTimeout(r, 20)) })
  expect(host.textContent).toContain('出库任务 #101 加载失败')
  expect(action('手动输入')).toBeUndefined()
  expect(host.textContent).not.toContain('WT-RET-A')
  expect(host.textContent).not.toContain('待出库的退货任务')

  const retryBtn = [...host.querySelectorAll('button')].find(b => b.textContent === '重试')!
  expect(retryBtn).toBeTruthy()
  await act(async () => { retryBtn.click(); await new Promise(r => setTimeout(r, 20)) })
  expect(host.textContent).toContain('WT-QA-ship')
  expect(host.textContent).toContain('L000501')
})

test('指定退货任务深链 /pda/ship/:id 强制核对锁定实物条码，并与队列保持一致', async () => {
  await act(async () => { root.unmount() })
  api.pkgs.mockResolvedValueOnce([])
  api.task.mockResolvedValue({
    id: 301,
    taskNo: 'WT-QA-returnout',
    taskType: 'sale_return_out',
    status: 6,
    statusName: '待出库',
    customerName: '样例门店',
    warehouseName: '验收一仓',
    priority: 2,
    itemCount: 1,
    totalRequired: 12.5,
    lockedBarcodes: ['I000208'],
    shipPhotos: [samplePhoto(301, 701)],
    items: [{ id: 1, productId: 10, productCode: 'QA-AL-08', productName: '铝合金导轨', unit: '米', requiredQty: 12.5, pickedQty: 12.5 }],
  })
  root = createRoot(host)
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/pda/ship/301']}>
          <Routes>
            <Route path="/pda/ship/:id" element={<Page />} />
            <Route path="/pda/ship" element={<Page />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    )
  })
  await act(async () => { await new Promise(r => setTimeout(r, 20)) })
  expect(host.textContent).toContain('WT-QA-returnout')
  const openBtn = [...host.querySelectorAll('button')].find(b => b.textContent === '去核对实物')!
  expect(openBtn).toBeTruthy()
  await act(async () => { openBtn.click() })
  await act(async () => { await new Promise(r => setTimeout(r, 20)) })

  const dialog = document.querySelector('[role="dialog"]')!
  expect(dialog.textContent).toContain('I000208')
  const submitBtn = [...dialog.querySelectorAll('button')].find(b => b.textContent?.includes('请逐箱核对实物')) as HTMLButtonElement
  expect(submitBtn).toBeTruthy()
  expect(submitBtn.disabled).toBe(true)

  api.verifyReturnBarcode.mockResolvedValueOnce({
    taskId: 301,
    containerId: 208,
    barcode: 'I000208',
    lockedBarcodes: ['I000208'],
    verifiedBarcodes: ['I000208'],
    verifiedCount: 1,
    totalCount: 1,
    allVerified: true,
  })
  const input = dialog.querySelector('input[data-scanner-manual="true"]') as HTMLInputElement
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  await act(async () => {
    setter.call(input, 'I000208')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const verifyBtn = [...dialog.querySelectorAll('button')].find(b => b.textContent === '核对')!
  await act(async () => { verifyBtn.click(); await new Promise(r => setTimeout(r, 15)) })
  expect(api.verifyReturnBarcode).toHaveBeenCalledWith(301, 'I000208')
  expect(dialog.textContent).toContain('全部 1 箱实物已逐箱核对')
  const readySubmit = [...dialog.querySelectorAll('button')].find(b => b.textContent === '确认出库') as HTMLButtonElement
  expect(readySubmit.disabled).toBe(false)
})

test('多箱退货出库必须逐箱核对全部锁定条码，仅核对 1 箱仍禁止确认出库', async () => {
  await act(async () => { root.unmount() })
  api.pkgs.mockResolvedValueOnce([])
  api.task.mockResolvedValue({
    id: 304,
    taskNo: 'WT-QA-pr-2box',
    taskType: 'purchase_return',
    status: 6,
    statusName: '待出库',
    customerName: '某供应商',
    warehouseName: '验收一仓',
    priority: 2,
    itemCount: 1,
    totalRequired: 20,
    lockedBarcodes: ['I000301', 'I000302'],
    verifiedBarcodes: [],
    shipPhotos: [samplePhoto(304, 704)],
    items: [{ id: 1, productId: 10, productCode: 'QA-AL-08', productName: '铝合金导轨', unit: '米', requiredQty: 20, pickedQty: 20 }],
  })
  api.verifyReturnBarcode
    .mockResolvedValueOnce({
      taskId: 304, containerId: 301, barcode: 'I000301',
      lockedBarcodes: ['I000301', 'I000302'], verifiedBarcodes: ['I000301'],
      verifiedCount: 1, totalCount: 2, allVerified: false,
    })
    .mockResolvedValueOnce({
      taskId: 304, containerId: 302, barcode: 'I000302',
      lockedBarcodes: ['I000301', 'I000302'], verifiedBarcodes: ['I000301', 'I000302'],
      verifiedCount: 2, totalCount: 2, allVerified: true,
    })
  root = createRoot(host)
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/pda/ship/304']}>
          <Routes>
            <Route path="/pda/ship/:id" element={<Page />} />
            <Route path="/pda/ship" element={<Page />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    )
  })
  await act(async () => { await new Promise(r => setTimeout(r, 20)) })
  const openBtn = [...host.querySelectorAll('button')].find(b => b.textContent === '去核对实物')!
  await act(async () => { openBtn.click(); await new Promise(r => setTimeout(r, 20)) })

  const dialog = document.querySelector('[role="dialog"]')!
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  const input1 = dialog.querySelector('input[data-scanner-manual="true"]') as HTMLInputElement
  await act(async () => { setter.call(input1, 'I000301'); input1.dispatchEvent(new Event('input', { bubbles: true })) })
  await act(async () => {
    ;[...dialog.querySelectorAll('button')].find(b => b.textContent === '核对')!.click()
    await new Promise(r => setTimeout(r, 15))
  })
  expect(dialog.textContent).toContain('已核 1 / 应核 2')
  const partialBtn = [...dialog.querySelectorAll('button')].find(b => b.textContent?.includes('请逐箱核对实物（1/2）')) as HTMLButtonElement
  expect(partialBtn).toBeTruthy()
  expect(partialBtn.disabled).toBe(true)

  const input2 = dialog.querySelector('input[data-scanner-manual="true"]') as HTMLInputElement
  await act(async () => { setter.call(input2, 'I000302'); input2.dispatchEvent(new Event('input', { bubbles: true })) })
  await act(async () => {
    ;[...dialog.querySelectorAll('button')].find(b => b.textContent === '核对')!.click()
    await new Promise(r => setTimeout(r, 15))
  })
  const finalSubmit = [...dialog.querySelectorAll('button')].find(b => b.textContent === '确认出库') as HTMLButtonElement
  expect(finalSubmit).toBeTruthy()
  expect(finalSubmit.disabled).toBe(false)
})

test('已出库状态的指定退货深链不显示确认出库按钮，而是展示实际状态', async () => {
  await act(async () => { root.unmount() })
  api.pkgs.mockResolvedValueOnce([])
  api.task.mockResolvedValueOnce({
    id: 302,
    taskNo: 'WT-QA-shipped-ret',
    taskType: 'sale_return_out',
    status: 7,
    statusName: '已出库',
    customerName: '样例门店',
    warehouseName: '验收一仓',
    priority: 2,
    itemCount: 1,
    totalRequired: 12.5,
    lockedBarcodes: [],
    shipPhotos: [],
    items: [{ id: 1, productId: 10, productCode: 'QA-AL-08', productName: '铝合金导轨', unit: '米', requiredQty: 12.5, pickedQty: 12.5 }],
  })
  root = createRoot(host)
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/pda/ship/302']}>
          <Routes>
            <Route path="/pda/ship/:id" element={<Page />} />
            <Route path="/pda/ship" element={<Page />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    )
  })
  await act(async () => { await new Promise(r => setTimeout(r, 20)) })
  expect(host.textContent).toContain('WT-QA-shipped-ret')
  expect(host.textContent).toContain('已完成出库')
  expect([...host.querySelectorAll('button')].some(b => b.textContent === '确认出库')).toBe(false)
  expect([...host.querySelectorAll('button')].some(b => b.textContent === '去核对实物')).toBe(false)
})

test('改单挂起（真实后端字段 adjustmentPending=true）的指定退货深链隐藏确认出库按钮', async () => {
  await act(async () => { root.unmount() })
  api.pkgs.mockResolvedValueOnce([])
  api.task.mockResolvedValueOnce({
    id: 303,
    taskNo: 'WT-QA-adj-ret',
    taskType: 'sale_return_out',
    status: 6,
    statusName: '待出库',
    adjustmentPending: true,
    customerName: '样例门店',
    warehouseName: '验收一仓',
    priority: 2,
    itemCount: 1,
    totalRequired: 12.5,
    lockedBarcodes: ['I000208'],
    shipPhotos: [],
    items: [{ id: 1, productId: 10, productCode: 'QA-AL-08', productName: '铝合金导轨', unit: '米', requiredQty: 12.5, pickedQty: 12.5 }],
  })
  root = createRoot(host)
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/pda/ship/303']}>
          <Routes>
            <Route path="/pda/ship/:id" element={<Page />} />
            <Route path="/pda/ship" element={<Page />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    )
  })
  await act(async () => { await new Promise(r => setTimeout(r, 20)) })
  expect(host.textContent).toContain('WT-QA-adj-ret')
  expect(host.textContent).toContain('改单挂起中')
  expect([...host.querySelectorAll('button')].some(b => b.textContent === '确认出库')).toBe(false)
  expect([...host.querySelectorAll('button')].some(b => b.textContent === '去核对实物')).toBe(false)
})
