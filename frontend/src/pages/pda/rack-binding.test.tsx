// @vitest-environment jsdom
import { act, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import PdaRackBindingPage from './rack-binding'

const mocks = vi.hoisted(() => ({
  resolveRackBindingTargetApi: vi.fn(),
  createRackBindingApi: vi.fn(),
  setPrimaryRackBindingApi: vi.fn(),
  deleteRackBindingApi: vi.fn(),
  ok: vi.fn(),
  clear: vi.fn(),
  warn: vi.fn(),
  err: vi.fn(),
  warehouseId: 1,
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

vi.mock('@/lib/pdaDeviceBinding', () => ({
  getDeviceSession: () => ({ warehouseId: mocks.warehouseId }),
  getDeviceBindingSnapshot: () => mocks.warehouseId,
  subscribeDeviceBinding: () => () => {},
}))

vi.mock('@/components/pda/PdaScanner', () => ({
  default: ({ onScan, placeholder, disabled }: { onScan: (code: string) => Promise<unknown>; placeholder?: string; disabled?: boolean }) => {
    mocks.onScanRef.current = onScan
    return <div data-testid="mock-scanner" aria-disabled={disabled}>{placeholder}</div>
  },
}))

vi.mock('@/hooks/usePdaFeedback', () => ({
  usePdaFeedback: () => ({
    flash: null,
    clear: mocks.clear,
    ok: mocks.ok,
    err: mocks.err,
    warn: mocks.warn,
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
  mocks.warehouseId = 1
  mocks.ok.mockReset()
  mocks.err.mockReset()
  mocks.clear.mockReset()
  mocks.warn.mockReset()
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

const row = {
  id: 31, productId: 101, productName: '导轨', productCode: 'GD-101', warehouseId: 1,
  rackId: 10, rackCode: 'A01', locationId: null, isPrimary: false,
}
const target = {
  targetType: 'rack', warehouseId: 1, warehouseName: '一号仓',
  rack: { id: 10, code: 'A01', name: '主架', barcode: 'H000010', activeLocationCount: 2 },
  location: null, bindings: [row],
}
const renderPage = () => act(async () => root.render(<MemoryRouter><PdaRackBindingPage /></MemoryRouter>))
const scan = (code: string) => act(async () => { await mocks.onScanRef.current?.(code) })
const button = (label: string) => {
  const found = Array.from(document.body.querySelectorAll('button')).find(b => b.textContent?.trim() === label || b.getAttribute('aria-label') === label)
  if (!found) throw Error('找不到按钮 ' + label)
  return found
}
const press = (label: string) => act(async () => { button(label).click() })
const scannerDisabled = () => host.querySelector('[data-testid="mock-scanner"]')?.getAttribute('aria-disabled')
async function openRack() {
  mocks.resolveRackBindingTargetApi.mockResolvedValue(target)
  mocks.createRackBindingApi.mockResolvedValue({ binding: row, alreadyBound: true, promotedToPrimary: false, targetBindings: [row] })
  await renderPage()
  await scan('H000010')
  mocks.ok.mockClear()
  mocks.clear.mockClear()
}

test('从库存查询带入位置时严格模式只读取一次且接受本次结果', async () => {
  mocks.resolveRackBindingTargetApi.mockResolvedValue(target)
  await act(async () => {
    root.render(<StrictMode><MemoryRouter initialEntries={['/pda/rack-binding?target=H000010']}><PdaRackBindingPage /></MemoryRouter></StrictMode>)
  })
  expect(mocks.resolveRackBindingTargetApi).toHaveBeenCalledTimes(1)
  expect(mocks.resolveRackBindingTargetApi).toHaveBeenCalledWith('H000010')
  expect(host.textContent).toContain('导轨')
})

test('设主等待时，同一帧连点和插入扫码只接受第一笔，不能换位置、刷新、改开关', async () => {
  await openRack()
  let finish!: (response: unknown) => void
  mocks.setPrimaryRackBindingApi.mockReturnValue(new Promise(resolve => { finish = resolve }))
  await act(async () => {
    const btn = button('设为主位')
    btn.click()
    btn.click()
    await mocks.onScanRef.current?.('P000101')
  })
  expect(mocks.setPrimaryRackBindingApi).toHaveBeenCalledTimes(1)
  expect(mocks.createRackBindingApi).not.toHaveBeenCalled()
  expect(scannerDisabled()).toBe('true')
  for (const label of ['刷新当前货架绑定', '切换位置', '未开启']) expect(button(label).disabled).toBe(true)
  expect(mocks.clear).toHaveBeenCalledTimes(1)
  expect(host.textContent).toContain('设置中')
  await act(async () => { finish({ ...row, isPrimary: true }) })
  expect(scannerDisabled()).toBe('false')
  expect([...host.querySelectorAll('button')].some(btn => btn.textContent?.trim() === '设为主位')).toBe(false)
  expect([...host.querySelectorAll('span')].some(tag => tag.textContent?.trim() === '主位')).toBe(true)
  expect(mocks.ok).toHaveBeenCalledTimes(1)
})

test('解绑确认期间阻断扫码，旧绑定编号的回包不能移除当前行', async () => {
  await openRack()
  await press('解除 导轨 绑定')
  expect(scannerDisabled()).toBe('true')
  await scan('P000101')
  expect(mocks.createRackBindingApi).not.toHaveBeenCalled()
  mocks.deleteRackBindingApi.mockResolvedValue({ unboundId: 48, promotedBindingId: null })
  await press('确认解绑')
  expect(mocks.ok).not.toHaveBeenCalled()
  expect(host.textContent).toContain('导轨')
  expect(host.textContent).toContain('结果未确认')
  expect(host.querySelector('[data-testid="mock-scanner"]')).toBeNull()
  expect(document.querySelector('[role=dialog]')).toBeNull()
})

test('切换位置清除覆盖主位选项，换仓和更换账号不带入原位置', async () => {
  await openRack()
  await press('未开启')
  await press('切换位置')
  await scan('H000010')
  expect(host.querySelector('[role=switch]')?.getAttribute('aria-checked')).toBe('false')
  mocks.user = { ...mocks.user, id: 9 }
  await renderPage()
  expect(host.textContent).not.toContain('导轨')
  await scan('H000010')
  expect(host.textContent).toContain('导轨')
  mocks.warehouseId = 2
  await renderPage()
  expect(host.textContent).not.toContain('导轨')
  await scan('H000010')
  expect(host.textContent).not.toContain('导轨')
})

test('设主断线保留当前商品，核对失败不放开写操作，成功只刷新原位置', async () => {
  await openRack()
  mocks.setPrimaryRackBindingApi.mockRejectedValue({ status: 503, message: '网络中断' })
  await press('设为主位')
  expect(mocks.warn).toHaveBeenCalledTimes(1)
  expect(host.textContent).toContain('结果未确认')
  expect(host.textContent).toContain('导轨')
  expect(host.querySelector('[data-testid="mock-scanner"]')).toBeNull()
  await press('设为主位')
  await scan('P000101')
  expect(mocks.setPrimaryRackBindingApi).toHaveBeenCalledTimes(1)
  expect(mocks.createRackBindingApi).not.toHaveBeenCalled()
  mocks.resolveRackBindingTargetApi.mockRejectedValueOnce(new Error('网络中断'))
  await press('核对绑定')
  expect(host.textContent).toContain('结果未确认')
  mocks.resolveRackBindingTargetApi.mockResolvedValueOnce({ ...target, bindings: [{ ...row, isPrimary: true }] })
  await press('核对绑定')
  expect(host.textContent).not.toContain('结果未确认')
  expect(scannerDisabled()).toBe('false')
  expect(mocks.setPrimaryRackBindingApi).toHaveBeenCalledTimes(1)
  expect([...host.querySelectorAll('button')].some(btn => btn.textContent?.trim() === '设为主位')).toBe(false)
  expect([...host.querySelectorAll('span')].some(tag => tag.textContent?.trim() === '主位')).toBe(true)
})

test('绑定回包不包含原位置的有效记录时不确认成功，明确拒绝时可直接扫下一件', async () => {
  await openRack()
  mocks.createRackBindingApi.mockRejectedValueOnce({ status: 409, code: 'PRODUCT_ARTICLE_AMBIGUOUS', message: '请扫具体商品条码' })
  await scan('9-5')
  expect(scannerDisabled()).toBe('false')
  expect(host.textContent).not.toContain('结果未确认')
  const foreign = { ...row, warehouseId: 2, productName: '错误仓商品' }
  mocks.createRackBindingApi.mockResolvedValue({ alreadyBound: false, promotedToPrimary: true, binding: foreign, targetBindings: [foreign] })
  await scan('P000101')
  expect(mocks.ok).not.toHaveBeenCalled()
  expect(host.textContent).toContain('结果未确认')
  expect(host.textContent).not.toContain('错误仓商品')
  expect(host.textContent).toContain('导轨')
})

test('核对原码时货架编号已变，不静默切到同码新架', async () => {
  await openRack()
  mocks.setPrimaryRackBindingApi.mockResolvedValue({ ...row, productId: 109, isPrimary: true })
  await press('设为主位')
  expect(host.textContent).toContain('结果未确认')
  expect(mocks.ok).not.toHaveBeenCalled()
  mocks.resolveRackBindingTargetApi.mockResolvedValueOnce({ ...target, rack: { ...target.rack, id: 11 }, bindings: [] })
  await press('刷新当前货架绑定')
  expect(host.textContent).toContain('先扫描货架码或库位码')
  expect(mocks.err).toHaveBeenCalled()
})

test('切换位置或切换人员后收到旧扫描监听的延迟回调时不发起绑定', async () => {
  await openRack()
  const first = mocks.onScanRef.current
  await press('切换位置')
  await act(async () => { await first?.('P000101') })
  expect(mocks.createRackBindingApi).not.toHaveBeenCalled()
  await scan('H000010')
  const second = mocks.onScanRef.current
  mocks.user = { ...mocks.user, id: 19 }
  await renderPage()
  await act(async () => { await second?.('P000101') })
  expect(mocks.createRackBindingApi).not.toHaveBeenCalled()
})

test('刷新时不能解除原绑定，换账号后旧响应不能显示位置或触发成功提示', async () => {
  await openRack()
  let finish!: (response: unknown) => void
  mocks.resolveRackBindingTargetApi.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  await press('刷新当前货架绑定')
  expect(button('解除 导轨 绑定').disabled).toBe(true)
  mocks.user = { ...mocks.user, id: 49 }
  await renderPage()
  await act(async () => { finish(target) })
  expect(mocks.ok).not.toHaveBeenCalled()
  expect(host.textContent).not.toContain('导轨')
})
