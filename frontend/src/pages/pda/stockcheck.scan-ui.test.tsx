// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import PdaStockcheckPage from './stockcheck'

const inventory = vi.hoisted(() => ({ container: vi.fn(), run: vi.fn(), history: [] as Array<Record<string, unknown>> }))
vi.mock('@/api/inventory', () => ({ getContainerByBarcodeApi: inventory.container }))
vi.mock('@tanstack/react-query', async (importOriginal) => ({
  ...await importOriginal<typeof import('@tanstack/react-query')>(),
  useQuery: () => ({
    data: {
      id: 1, checkNo: 'PD001', warehouseId: 1, warehouseName: '主仓',
      scopeLocations: [{
        id: 10, code: 'A01-01', name: 'A区1层',
        expectedContainers: [{
          containerId: 7, barcode: 'I000007', productId: 3, productCode: 'P000003',
          productName: '测试商品', unit: '个', remainingQty: 2, individual: false, containerKind: 'inventory',
        }],
      }],
      items: [{
        id: 7, productId: 3, productCode: 'P000003', productName: '测试商品',
        bookQty: 2, unit: '个', bookContainerCount: 1, actualQty: null,
        scans: inventory.history, scannedContainerCount: inventory.history.length,
      }],
    },
    isLoading: false,
    refetch: vi.fn(),
  }),
}))
vi.mock('@/hooks/useCriticalPdaAction', () => ({
  useCriticalPdaAction: () => ({ submitBlocked: false, phase: 'idle', run: inventory.run }),
}))
vi.mock('@/hooks/useProductQtyPolicies', () => ({ useProductQtyPolicies: () => () => false }))
vi.mock('@/hooks/usePdaFeedback', () => ({
  usePdaFeedback: () => ({ flash: null, ok: vi.fn(), err: vi.fn() }),
}))

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  inventory.history = []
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

async function openManualInput() {
  await act(async () => {
    root.render(<MemoryRouter initialEntries={['/pda/stockcheck/1']}>
      <Routes><Route path="/pda/stockcheck/:id" element={<PdaStockcheckPage />} /></Routes>
    </MemoryRouter>)
  })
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
})

test('按库位盘点模式：扫入系统记录在其它库位的条码自动标出「串位」并可提交', async () => {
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
  expect(meta.requestBody.scans).toEqual([{ barcode: 'I000077', countedQty: 2 }])
})
