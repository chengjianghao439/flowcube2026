// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import PdaStockcheckPage from './stockcheck'
import { useAuthStore } from '@/store/authStore'
import { getApiClientBaseURL, setApiClientBaseURL } from '@/api/client'
import { clearDeviceBinding, saveDeviceCredential, saveDeviceSession } from '@/lib/pdaDeviceBinding'
import type { User } from '@/types'

const inventory = vi.hoisted(() => ({
  container: vi.fn(), run: vi.fn(), refetch: vi.fn(), warn: vi.fn(), err: vi.fn(), location: vi.fn(),
  byLocation: false, locked: false, counted: false,
  history: [] as Array<Record<string, unknown>>, surplus: [] as Array<Record<string, unknown>>,
  countedLocationIds: [] as number[],
  actualQty: null as number | null, itemVersion: 'item-start', locVersion: 'loc-start',
  lastError: '', readError: false, readStatus: 0, queryKey: [] as unknown[],
}))
vi.mock('@/api/inventory', () => ({ getContainerByBarcodeApi: inventory.container }))
vi.mock('@/api/locations', () => ({ getLocationByCodeApi: inventory.location }))
function currentDetail() {
  return {
    id: 1, checkNo: 'PD001', warehouseId: 1, warehouseName: '主仓',
    scopeType: inventory.byLocation ? 'location' : 'manual', status: 1, emptyLocationVersion: 'empty-after-refresh',
    scopeLocations: [{
      counted: inventory.counted, hasLockedContainers: inventory.locked,
      id: 10, code: 'A01-01', name: 'A区1层', formalVersion: inventory.locVersion,
      expectedContainers: [{
        containerId: 7, barcode: 'I000007', productId: 3, productCode: 'P000003',
        productName: '测试商品', unit: '个', remainingQty: 2, individual: false, containerKind: 'inventory',
      }],
    }],
    items: [{
      hasLockedContainers: inventory.locked,
      countedLocationIds: inventory.countedLocationIds,
      id: 7, formalVersion: inventory.itemVersion, productId: 3, productCode: 'P000003', productName: '测试商品',
      bookQty: 2, unit: '个', bookContainerCount: 1, actualQty: inventory.actualQty, surplusEntries: inventory.surplus,
      scans: inventory.history, scannedContainerCount: inventory.history.length,
    }],
  }
}
vi.mock('@tanstack/react-query', async (importOriginal) => ({
  ...await importOriginal<typeof import('@tanstack/react-query')>(),
  useQuery: ({ queryKey }: { queryKey: unknown[] }) => {
    inventory.queryKey = queryKey
    if (queryKey[0] === 'pda-stockcheck-pending') return { data: [], refetch: inventory.refetch }
    return { data: currentDetail(), isLoading: false, isError: inventory.readError, error: { status: inventory.readStatus }, refetch: inventory.refetch }
  },
}))
vi.mock('@/hooks/useCriticalPdaAction', () => ({
  useCriticalPdaAction: () => ({
    submitBlocked: false, phase: inventory.lastError ? 'failed' : 'idle', run: inventory.run,
    lastErrorMessage: inventory.lastError, clearError: () => { inventory.lastError = '' },
  }),
}))
vi.mock('@/hooks/useProductQtyPolicies', () => ({ useProductQtyPolicies: () => () => false }))
vi.mock('@/hooks/usePdaFeedback', () => ({
  usePdaFeedback: () => ({ flash: null, ok: vi.fn(), err: inventory.err, warn: inventory.warn, clear: vi.fn() }),
}))

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  inventory.history = []
  inventory.surplus = []
  inventory.countedLocationIds = []
  inventory.actualQty = null
  inventory.byLocation = inventory.locked = inventory.counted = false
  inventory.err.mockReset()
  inventory.location.mockReset()
  inventory.itemVersion = 'item-start'
  inventory.locVersion = 'loc-start'
  inventory.lastError = ''
  inventory.readError = false
  inventory.readStatus = 0
  inventory.warn.mockReset()
  inventory.refetch.mockReset().mockImplementation(async () => ({ data: currentDetail(), isError: inventory.readError }))
  inventory.run.mockReset().mockResolvedValue(undefined)
  inventory.container.mockReset().mockResolvedValue({
    barcode: 'I000007', productId: 3, containerStatus: 'stored', individual: false, remainingQty: 2, containerKind: 'inventory',
  })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => { root.unmount() })
  host.remove()
})

test.each([
  [[], '盘点进度'],
  [['stockcheck.update'], '扫码盘点'],
  [['stockcheck.approve'], '盘点审批'],
  [['stockcheck.submit'], '盘点任务'],
] as const)('盘点列表用实际岗位标题 %j', async (permissions, title) => {
  const prev = useAuthStore.getState().user
  try {
    useAuthStore.setState({ user: { id: 5, roleId: 4, permissions: ['stockcheck.view', 'pda.warehouse.execute', ...permissions] } as User })
    await act(async () => { root.render(<MemoryRouter initialEntries={['/pda/stockcheck']}><PdaStockcheckPage /></MemoryRouter>) })
    expect(host.querySelector('h1')?.textContent).toBe(title)
  } finally {
    await act(async () => useAuthStore.setState({ user: prev }))
  }
})

async function openCheckDetail() {
  await act(async () => {
    root.render(<MemoryRouter initialEntries={['/pda/stockcheck/1']}>
      <Routes><Route path="/pda/stockcheck/:id" element={<PdaStockcheckPage />} /></Routes>
    </MemoryRouter>)
  })
}

async function openManualInput() {
  await openCheckDetail()
  await act(async () => { [...host.querySelectorAll('button')].find(button => button.textContent?.includes('测试商品'))!.click() })
  expect(host.querySelector('[data-scanner-manual="true"]')).toBeNull()
  const manualButton = [...host.querySelectorAll('button')].find(button => button.textContent === '手动输入')
  expect(manualButton).not.toBeUndefined()
  await act(async () => { manualButton!.click() })
  const input = host.querySelector<HTMLInputElement>('[data-scanner-manual="true"]')!
  expect(input).not.toBeNull()
  return input
}

async function submitManualBarcode(input: HTMLInputElement, barcode: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, barcode)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
}

test.each(['商品', '库位'])('只读账号按%s查看盘点进度时不提示执行扫码', async mode => {
  const prev = useAuthStore.getState().user
  useAuthStore.setState({ user: { id: 5, roleId: 4, permissions: ['stockcheck.view', 'pda.warehouse.execute'] } as User })
  const click = async (text: string) => act(async () => { [...host.querySelectorAll('button')].find(b => b.textContent?.includes(text))!.click() })
  try {
    await openCheckDetail()
    if (mode === '库位') await click('按库位')
    expect(host.textContent).toContain('查看进度')
    await click(mode === '商品' ? '测试商品' : 'A01-01')
    expect(host.textContent).toContain('只读')
    if (mode === '商品') {
      expect(host.textContent).toContain('待盘')
      expect(host.textContent).toContain('待核')
      expect(host.textContent).not.toContain('差异-2')
    }
    inventory.history = [{ barcode: 'I000017', productId: 3, scannedLocationId: 10, countedQty: 1, containerBookQty: 2 }]
    inventory.actualQty = 1
    await openCheckDetail()
    expect(host.textContent).toContain('I000017')
    if (mode === '商品') expect(host.textContent).toContain('差异-1')
    expect(host.textContent).not.toMatch(/去扫码|请用扫码枪|请扫描本库位|请扫齐|登记盘盈建标|手动输入|核对零实盘/)
    await click(mode === '商品' ? '商品列表' : '库位列表')
    expect(host.textContent).toContain('按商品')
    expect(document.body.textContent).not.toContain('放弃并返回')
    expect(inventory.run).not.toHaveBeenCalled()
  } finally {
    useAuthStore.setState({ user: prev })
  }
})

test('零扫码时提前说明条码数和账面数量，仍需二次确认', async () => {
  await openCheckDetail()
  await act(async () => { [...host.querySelectorAll('button')].find(b => b.textContent?.includes('测试商品'))!.click() })
  expect(host.textContent).toContain('未扫 1 个条码，账面 2 个')
  await act(async () => { [...host.querySelectorAll('button')].find(b => b.textContent?.includes('核对零实盘'))!.click() })
  expect(document.body.textContent).toContain('确认按 0 实盘提交')
  expect(inventory.run).not.toHaveBeenCalled()
})

test('已登记盘盈且在架条码为空时，保留实盘和正常提交', async () => {
  inventory.surplus = [{ id: 3, barcode: 'I000099', locationCode: 'A01-01', qty: 4, labelConfirmedAt: '2026-12-12' }]
  await openCheckDetail()
  await act(async () => { [...host.querySelectorAll('button')].find(b => b.textContent?.includes('测试商品'))!.click() })
  expect(host.textContent).toContain('提交本商品（0 个条码 / 实盘 4）')
  expect(host.textContent).not.toMatch(/核对零实盘|按 0 提交将计入盘亏/)
})

test('盘点条码入口与拣货一致，选商品后点手动输入才出现条码框', async () => {
  const input = await openManualInput()
  await submitManualBarcode(input, 'I000007')
  expect(inventory.container).toHaveBeenCalledWith('I000007', { skipGlobalError: true })
  expect(host.textContent).toContain('已扫条码（1）')
  expect(input.isConnected).toBe(false)
})

test('手输盘点条码查找失败时保留输入及纠错焦点，修正后可以继续扫码', async () => {
  inventory.container.mockRejectedValueOnce(new Error('库存条码不存在'))
  const input = await openManualInput()
  await submitManualBarcode(input, 'I000099')
  expect(input.isConnected).toBe(true)
  expect(input.value).toBe('I000099')
  await vi.waitFor(() => expect(document.activeElement).toBe(input))
  expect(host.textContent).toContain('已扫条码（0）')

  await submitManualBarcode(input, 'I000007')
  expect(inventory.container).toHaveBeenCalledTimes(2)
  expect(host.textContent).toContain('已扫条码（1）')
  expect(input.isConnected).toBe(false)
})

test('续扫数量容器按当前账面上限恢复，上次实盘可重新修正', async () => {
  inventory.history = [{barcode:'B17',individual:false,countedQty:0,containerBookQty:9}]
  await act(async () => { root.render(<MemoryRouter initialEntries={['/pda/stockcheck/1']}><Routes>
    <Route path="/pda/stockcheck/:id" element={<PdaStockcheckPage />} /></Routes></MemoryRouter>) })
  await act(async () => { [...host.querySelectorAll('button')].find(b => b.textContent?.includes('测试商品'))!.click() })
  const field = host.querySelector<HTMLInputElement>('[aria-label="B17 实盘数量"]')!
  expect(field.value).toBe('0')
  expect(field.max).toBe('9')
  expect(host.textContent).toContain('账面 9')
})

test('扫到散件盒不预填账面数，弹出清点输入且未填写实盘前禁止直接提交', async () => {
  inventory.container.mockResolvedValueOnce({
    barcode: 'B000018', productId: 3, containerStatus: 'stored', individual: false,
    containerKind: 'plastic_box', remainingQty: 6, locationCode: 'A01-01',
  })
  const input = await openManualInput()
  await submitManualBarcode(input, 'B000018')

  // 立即弹出散件盒清点输入弹窗（PdaDialog 经 Portal 挂在 document.body），且不预填账面数 6
  const dialogInput = document.body.querySelector<HTMLInputElement>('[aria-label="清点散件盒 B000018 实盘数量"]')!
  expect(dialogInput).not.toBeNull()
  expect(dialogInput.value).toBe('')

  // 点「稍后填写」后列表里该散件盒保持空白待填，直接点提交应被拦下并重新唤起清点弹窗
  const laterBtn = [...document.body.querySelectorAll('button')].find(b => b.textContent === '稍后填写')!
  await act(async () => { laterBtn.click() })
  expect(host.textContent).toContain('待清点输入')
  expect(host.textContent).toContain('还有 1 个散件盒待输入实盘数')

  const submitBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('待输入实盘数'))!
  await act(async () => { submitBtn.click() })
  expect(inventory.run).not.toHaveBeenCalled()

  // 在重新弹出的弹窗中手动输入实盘 4 并确认，随后可正常提交
  const retryInput = document.body.querySelector<HTMLInputElement>('[aria-label="清点散件盒 B000018 实盘数量"]')!
  expect(retryInput).not.toBeNull()
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(retryInput, '4')
    retryInput.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const confirmBtn = [...document.body.querySelectorAll('button')].find(b => b.textContent === '确认实盘数')!
  await act(async () => { confirmBtn.click() })

  expect(host.querySelector<HTMLInputElement>('[aria-label="B000018 实盘数量"]')?.value).toBe('4')
  const finalSubmitBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('提交本商品'))!
  await act(async () => { finalSubmitBtn.click() })
  expect(inventory.run).toHaveBeenCalledTimes(1)
  const meta = inventory.run.mock.calls[0][1] as { requestBody: { scans: Array<{ barcode: string; countedQty?: number }> } }
  expect(meta.requestBody.scans).toEqual([{ barcode: 'B000018', countedQty: 4 }])
  expect(meta).toMatchObject({ expectedFormalVersion: 'item-start' })
})

test('按库位盘点模式：扫入系统记录在其它库位的条码自动标出「串位」并可提交', async () => {
  inventory.history = [{ containerId: 77, barcode: 'I000077', scannedLocationId: 22, formalVersion: 'original-box', countedQty: 1 }]
  inventory.container.mockResolvedValueOnce({
    barcode: 'I000077', productId: 3, productCode: 'P000003', productName: '测试商品', unit: '个',
    warehouseId: 1, locationId: 22, locationCode: 'B02-03',
    containerStatus: 'stored', individual: false, remainingQty: 2, containerKind: 'inventory',
  })
  await act(async () => {
    root.render(<MemoryRouter initialEntries={['/pda/stockcheck/1']}>
      <Routes><Route path="/pda/stockcheck/:id" element={<PdaStockcheckPage />} /></Routes>
    </MemoryRouter>)
  })

  // 切到「按库位」并点击库位 A01-01
  const locModeBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('按库位'))!
  await act(async () => { locModeBtn.click() })
  const locCard = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('A01-01'))!
  await act(async () => { locCard.click() })
  // 模拟轮询更新，提交必须沿用打开库位时的原箱版本。
  inventory.history[0].formalVersion = 'colleague-edit'

  const manualBtn = [...host.querySelectorAll('button')].find(b => b.textContent === '手动输入')!
  await act(async () => { manualBtn.click() })
  const input = host.querySelector<HTMLInputElement>('[data-scanner-manual="true"]')!
  await submitManualBarcode(input, 'I000077')

  expect(host.textContent).toContain('串位（系统 B02-03）')
  expect(host.textContent).toContain('发现串位 1')

  const submitBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('提交库位 A01-01'))!
  await act(async () => { submitBtn.click() })
  expect(inventory.run).toHaveBeenCalledTimes(1)
  const meta = inventory.run.mock.calls[0][1] as { locationId: number; requestBody: { scans: Array<{ barcode: string; countedQty?: number }> } }
  expect(meta.locationId).toBe(10)
  expect(meta).toMatchObject({ expectedFormalVersion: 'loc-start' })
  expect(meta.requestBody.scans).toEqual([{ barcode: 'I000077', countedQty: 2, expectedScanVersion: 'original-box' }])
})

const submittedBox = (barcode: string, countedQty: number, scannedLocationId = 10) => ({
  barcode, countedQty, scannedLocationId, scannedLocationCode: scannedLocationId === 10 ? 'A01-01' : 'B02-03',
  individual: false, containerBookQty: 8, formalVersion: `box-${countedQty}`,
})

function rejectVersion() {
  inventory.run.mockImplementationOnce(async () => {
    inventory.lastError = '同事已更新正式盘点结果'
    throw Object.assign(new Error(inventory.lastError), { status: 409, code: 'FORMAL_SCANS_CHANGED' })
  })
}

function button(label: string) {
  const match = [...host.querySelectorAll('button')].find(b => b.textContent?.includes(label))
  expect(match, label).toBeDefined()
  return match!
}

async function click(label: string) {
  await act(async () => { button(label).click() })
}

test.each(['商品', '库位'])('库位抽盘按%s录入时拒绝范围外的同商品条码', async mode => {
  inventory.byLocation = true
  await openCheckDetail()
  if (mode === '商品') await click('按商品')
  await click(mode === '商品' ? '测试商品' : 'A01-01')
  inventory.container.mockResolvedValueOnce({
    barcode: 'I000077', productId: 3, warehouseId: 1, locationId: 22, locationCode: 'B02-03',
    containerStatus: 'stored', individual: false, remainingQty: 7, containerKind: 'inventory',
  })
  await click('手动输入')
  await submitManualBarcode(host.querySelector<HTMLInputElement>('[data-scanner-manual="true"]')!, 'I000077')
  expect(inventory.err).toHaveBeenCalledWith(expect.stringContaining('不在本次抽盘范围'))
  expect(inventory.run).not.toHaveBeenCalled()
})

test('库位抽盘只允许进入所选库位，明确空盘显示已核对', async () => {
  inventory.byLocation = inventory.counted = true
  inventory.location.mockResolvedValueOnce({ id: 22, code: 'B02-03', warehouseId: 1 })
  await openCheckDetail()
  expect(button('A01-01').textContent).toContain('已核对')
  await click('手动输入')
  await submitManualBarcode(host.querySelector<HTMLInputElement>('[data-scanner-manual="true"]')!, 'B02-03')
  expect(inventory.err).toHaveBeenCalledWith(expect.stringContaining('不在本次抽盘范围'))
  expect(host.textContent).not.toContain('提交库位 B02-03')
})

test('扫码进入列表外空库位，串位提交沿用本单刷新后的空位版本', async () => {
  inventory.location.mockResolvedValueOnce({ id: 22, code: 'B02-03', warehouseId: 1 })
  inventory.container.mockResolvedValueOnce({
    barcode: 'I000007', productId: 3, warehouseId: 1, locationId: 10, locationCode: 'A01-01',
    containerStatus: 'stored', individual: false, remainingQty: 2, containerKind: 'inventory',
  })
  await openCheckDetail()
  await click('按库位')
  for (const code of ['B02-03', 'I000007']) {
    await click('手动输入')
    await submitManualBarcode(host.querySelector<HTMLInputElement>('[data-scanner-manual="true"]')!, code)
  }
  await click('提交库位 B02-03')
  expect(inventory.run.mock.calls[0][1]).toMatchObject({ locationId: 22, expectedFormalVersion: 'empty-after-refresh' })
})

test('锁箱提示暂缓送审，不能用未扫数量预告盘亏', async () => {
  inventory.locked = true
  await openCheckDetail()
  expect(host.textContent).toContain('拣货占用')
  await click('测试商品')
  expect(button('核对零实盘').disabled).toBe(true)
  expect(host.textContent).not.toContain('按 0 提交将计入盘亏')
})

function qtyField(mode: string, barcode = 'I000007') {
  return host.querySelector<HTMLInputElement>(`[aria-label="${barcode} ${mode === '库位' ? '库位' : ''}实盘数量"]`)!
}

async function startDraft(mode: string) {
  inventory.history = [submittedBox('I000007', 4), submittedBox('I000009', 3)]
  await openCheckDetail()
  if (mode === '库位') await click('按库位')
  await click(mode === '商品' ? '测试商品' : 'A01-01')
  await act(async () => {
    const input = qtyField(mode)
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '5')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

test.each(['商品', '库位'])('按%s轮询后仍以打开时版本提交，冲突时展示本机与正式值，经核对才更新版本', async mode => {
  await startDraft(mode)
  inventory.history = [submittedBox('I000007', 6), submittedBox('I000008', 1), submittedBox('I000009', 2)]
  inventory.itemVersion = inventory.locVersion = 'reviewed'
  await openCheckDetail()
  expect(qtyField(mode).value).toBe('5')
  rejectVersion()
  const submit = mode === '商品' ? '提交本商品' : '提交库位'
  await click(submit)
  expect(inventory.run.mock.calls[0][1].expectedFormalVersion).toBe(mode === '商品' ? 'item-start' : 'loc-start')
  expect(qtyField(mode).value).toBe('5')
  expect(button(submit).disabled).toBe(true)
  expect(host.textContent).toContain('已提交 6')
  expect(host.textContent).toContain('本机 5')
  expect(host.textContent).toContain('I000008')
  expect(host.textContent).not.toContain('本次提交失败')
  expect(inventory.warn).not.toHaveBeenCalled()
  inventory.itemVersion = inventory.locVersion = 'after-review'
  inventory.history = [submittedBox('I000007', 7)]
  await openCheckDetail()
  await click('继续本机')
  expect(qtyField(mode).value).toBe('5')
  expect(qtyField(mode, 'I000008').value).toBe('1')
  expect(inventory.run).toHaveBeenCalledTimes(1)
  await click(submit)
  expect(inventory.run.mock.calls[1][1]).toMatchObject({
    expectedFormalVersion: 'reviewed',
    requestBody: { scans: [
      { barcode: 'I000007', countedQty: 5, ...(mode === '库位' ? { expectedScanVersion: 'box-6' } : {}) },
      { barcode: 'I000009', countedQty: 2 },
      { barcode: 'I000008', countedQty: 1 },
    ] },
  })
})

test.each(['商品', '库位'])('按%s冲突后读取失败仍保留输入，重试只读取，载入最新不自动提交', async mode => {
  await startDraft(mode)
  rejectVersion()
  inventory.readError = true
  inventory.history = [submittedBox('I000007', 6)]
  const submit = mode === '商品' ? '提交本商品' : '提交库位'
  await click(submit)
  expect(qtyField(mode)?.value).toBe('5')
  expect(button(submit).disabled).toBe(true)
  inventory.readError = false
  await click('重新读取')
  expect(inventory.refetch).toHaveBeenCalledTimes(2)
  expect(qtyField(mode).value).toBe('5')
  await click('载入最新')
  expect(qtyField(mode).value).toBe('6')
  expect(inventory.run).toHaveBeenCalledTimes(1)
})

test.each(['整品已盘零', '原箱已盘零', '异位已扫'])('跨库位冲突后只在核对后采用新版本（%s）', async mode => {
  await openCheckDetail()
  await click('按库位')
  await click('A01-01')
  inventory.container.mockResolvedValueOnce({
    barcode: 'I000077', productId: 3, warehouseId: 1, locationId: 22, locationCode: 'B02-03',
    containerStatus: 'stored', individual: false, remainingQty: 2, containerKind: 'inventory',
  })
  await click('手动输入')
  await submitManualBarcode(host.querySelector<HTMLInputElement>('[data-scanner-manual="true"]')!, 'I000077')
  inventory.actualQty = mode === '整品已盘零' ? 0 : 1
  inventory.history = mode === '异位已扫' ? [submittedBox('i000077', 1, 22)] : []
  if (mode === '原箱已盘零') {
    inventory.countedLocationIds = [22]
    inventory.surplus = [{ id: 1, barcode: 'I000088', qty: 1, locationId: 22, locationCode: 'B02-03' }]
  }
  rejectVersion()
  await click('提交库位')
  expect(inventory.run.mock.calls[0][1].requestBody.scans[0].expectedScanVersion).toBeUndefined()
  expect(qtyField('库位', 'I000077')?.value).toBe('2')
  const notice = host.querySelector('[role="alert"]')
  expect(notice?.textContent).toContain(mode === '异位已扫' ? 'B02-03' : mode)
  await click('继续本机')
  await click('提交库位')
  expect(inventory.run.mock.calls[1][1].requestBody.scans).toEqual([
    { barcode: 'I000077', countedQty: 2, expectedScanVersion: mode === '异位已扫' ? 'box-1' : 'zero' },
  ])
})

const deviceSession = (warehouseId: number) => saveDeviceSession({
  token: crypto.randomUUID(), warehouseId, expiresAt: null, scopes: [],
})

test.each(['账号', '重新登录', '切服', '切服后切回', '设备重新绑定', '换仓', '撤回作业权'])(
  '%s后清除未提交盘点并隔离同号盘点详情，同仓心跳保留原稿',
  async change => {
    const { user, sessionGeneration } = useAuthStore.getState()
    const base = getApiClientBaseURL()
    useAuthStore.setState({ user: { id: 1, roleId: 1 } as User })
    await saveDeviceCredential('SYNTHETIC', crypto.randomUUID())
    await deviceSession(1)
    try {
      await startDraft('商品')
      const key = inventory.queryKey
      await act(async () => { await deviceSession(1) })
      expect(qtyField('商品').value).toBe('5')
      expect(inventory.queryKey).toEqual(key)
      await act(async () => {
        if (change === '账号') useAuthStore.getState().updateUser({ id: 2 })
        if (change === '重新登录') useAuthStore.setState({ sessionGeneration: sessionGeneration + 1 })
        if (change === '切服' || change === '切服后切回') setApiClientBaseURL('https://other.invalid/api')
        if (change === '切服后切回') setApiClientBaseURL(base)
        if (change === '设备重新绑定') {
          await saveDeviceCredential('SYNTHETIC', crypto.randomUUID())
          await deviceSession(1)
        }
        if (change === '换仓') await deviceSession(2)
        if (change === '撤回作业权') useAuthStore.getState().updateUser({ roleId: 4, permissions: ['stockcheck.view', 'pda.warehouse.execute'] })
      })
      expect(qtyField('商品')).toBeNull()
      expect(inventory.queryKey).not.toEqual(key)
      expect(inventory.run).not.toHaveBeenCalled()
    } finally {
      await act(async () => {
        useAuthStore.setState({ user, sessionGeneration })
        setApiClientBaseURL(base)
        await clearDeviceBinding()
      })
    }
  },
)

test('放弃后重新进入同一商品，前一次冲突读取的迟到回包不覆盖新输入', async () => {
  await startDraft('商品')
  let release!: () => void
  inventory.refetch.mockImplementationOnce(() => new Promise(resolve => {
    release = () => resolve({ data: currentDetail(), isError: false })
  }))
  rejectVersion()
  await click('提交本商品')
  await click('商品列表')
  await act(async () => {
    const leave = [...document.body.querySelectorAll('button')].find(b => b.textContent === '放弃并返回')!
    leave.click()
  })
  await click('测试商品')
  inventory.history = [submittedBox('I000007', 6)]
  await act(async () => { release() })
  expect(qtyField('商品').value).toBe('4')
  expect(host.textContent).not.toContain('继续本机')
})

test('后台读取明确拒绝仓库权限后，重新获准时不能恢复撤权前的草稿', async () => {
  await startDraft('商品')
  inventory.readStatus = 403
  inventory.readError = true
  await openCheckDetail()
  expect(host.textContent).not.toContain('测试商品')
  inventory.readError = false
  await openCheckDetail()
  expect(qtyField('商品')).toBeNull()
  await click('测试商品')
  expect(qtyField('商品').value).toBe('4')
})

test('非版本冲突的 409 保留原失败提示，不自动替换清单或刷新', async () => {
  await startDraft('商品')
  inventory.run.mockImplementationOnce(async () => {
    inventory.lastError = '数量超过账面'
    throw Object.assign(new Error(inventory.lastError), { status: 409, code: 'SCAN_OVER_COUNT' })
  })
  await click('提交本商品')
  await openCheckDetail()
  expect(host.textContent).toContain('本次提交失败')
  expect(host.textContent).toContain('数量超过账面')
  expect(host.textContent).not.toContain('继续本机')
  expect(inventory.refetch).not.toHaveBeenCalled()
  expect(qtyField('商品').value).toBe('5')
})
