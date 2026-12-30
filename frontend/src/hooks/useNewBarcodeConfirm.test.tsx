// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import * as api from '@/api/inventory'
import { setApiClientBaseURL } from '@/api/client'
import { useAuthStore } from '@/store/authStore'
import { PERMISSIONS } from '@/lib/permission-codes'
import type { User } from '@/types'
import { useNewBarcodeConfirm, type NewBarcodeConfirmState, type UseNewBarcodeConfirmOptions } from './useNewBarcodeConfirm'

const device = vi.hoisted(() => ({ warehouse: 8, generation: 1, listeners: new Set<() => void>() }))
vi.mock('@/lib/pdaDeviceBinding', () => ({
  getDeviceBindingGeneration: () => device.generation,
  getDeviceBindingSnapshot: () => device.generation,
  getDeviceSession: () => ({ warehouseId: device.warehouse }),
  subscribeDeviceBinding: (notify: () => void) => {
    device.listeners.add(notify)
    return () => device.listeners.delete(notify)
  },
}))

let root: Root, qc: QueryClient, state: NewBarcodeConfirmState
const receipt = (id: number): api.ConfirmSplitBarcodeResult => ({
  alreadyConfirmed: false, containerId: id, barcode: 'I' + id, productId: 7, warehouseId: 8,
  qty: 2, unit: '米', locationId: null, locationCode: null,
})
const one = { items: [receipt(1)] }
const two = { items: [receipt(1), receipt(2)] }
const scan = vi.fn<typeof api.confirmSplitBarcodeApi>()
const login = (id = 8) => useAuthStore.getState().login('offline', null, {
  id, roleId: 5, username: '合成测试', permissions: [PERMISSIONS.PDA_WAREHOUSE_EXECUTE, PERMISSIONS.INVENTORY_CONTAINER_SPLIT],
} as User)

function Page(props: UseNewBarcodeConfirmOptions) {
  state = useNewBarcodeConfirm(props)
  return null
}
const render = (props: UseNewBarcodeConfirmOptions) => act(() => {
  root.render(<QueryClientProvider client={qc}><Page {...props} /></QueryClientProvider>)
})
function pending() {
  let release!: (data: api.ConfirmSplitBarcodeResult) => void
  scan.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
  return (result: api.ConfirmSplitBarcodeResult) => release(result)
}
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  setApiClientBaseURL('https://synthetic.invalid/api')
  device.warehouse = 8
  login()
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  root = createRoot(document.createElement('div'))
  scan.mockReset().mockResolvedValue(receipt(1))
  vi.spyOn(api, 'confirmSplitBarcodeApi').mockImplementation(scan)
})
afterEach(() => {
  act(() => root.unmount())
  qc.clear()
  vi.restoreAllMocks()
  useAuthStore.getState().logout()
  setApiClientBaseURL('/api')
  expect(device.listeners.size).toBe(0)
})

test('同一个扫码帧的回调不能抢占尚未结束的确认请求', async () => {
  const release = pending()
  await render(two)
  const handle = state.handleScan
  let first!: Promise<unknown>
  act(() => { first = handle('I1'); void handle('I2') })
  await act(async () => { release(receipt(1)); await first })
  expect(scan).toHaveBeenCalledTimes(1)
  expect(state.confirmedCount).toBe(1)
  expect(state.busy).toBe(false)
  scan.mockResolvedValue(receipt(2))
  await act(async () => { await state.handleScan('i2') })
  expect(state.allConfirmed).toBe(true)
  expect(state.sessionConfirmedCount).toBe(2)
})

test.each(['隐藏重进', '换账号', '换设备仓', '服务切走再切回', '切换批次'])('%s后旧请求和旧回调不再更新当前进度', async action => {
  const release = pending()
  const done = vi.fn()
  const props = { ...one, onAllConfirmed: done }
  await render(props)
  const old = state.handleScan
  let result!: Promise<unknown>
  act(() => { result = old('I1') })
  if (action === '隐藏重进') {
    await render({ ...props, active: false })
    await render(props)
  }
  if (action === '换账号') act(() => login(12))
  if (action === '换设备仓') act(() => {
    device.warehouse = 9
    device.generation++
    device.listeners.forEach(fn => fn())
  })
  if (action === '服务切走再切回') act(() => {
    setApiClientBaseURL('https://changed.invalid/api')
    setApiClientBaseURL('https://synthetic.invalid/api')
  })
  if (action === '切换批次') await render({ items: [receipt(3)] })
  await act(async () => { release(receipt(1)); await result; await old('I1') })
  expect(scan).toHaveBeenCalledTimes(1)
  expect(done).not.toHaveBeenCalled()
  expect(state.confirmedCount).toBe(0)
  expect(state.sessionConfirmedCount).toBe(0)
  expect(state.notice).toBeNull()
  expect(state.busy).toBe(false)
})

test.each([
  { warehouseId: 9 }, { barcode: 'I3' }, { containerId: 7 }, { alreadyConfirmed: undefined },
  { qty: -2 }, { qty: 1.001 }, { qty: 0 }, { qty: 3 }, { productId: 0 }, { productId: 9 },
])('确认结果与当前扫描不符时拒绝记数 %o', async invalid => {
  scan.mockResolvedValue({ ...receipt(1), ...invalid } as api.ConfirmSplitBarcodeResult)
  await render(one)
  await act(async () => { expect(await state.handleScan('I1')).toBe('rejected') })
  expect(state.confirmedCount).toBe(0)
  expect(state.notice?.tone).toBe('err')
  expect(state.busy).toBe(false)
})

test('本批清单为空时不能按全仓模式提交', async () => {
  await render({ items: [] })
  await act(async () => { await state.handleScan('I1') })
  expect(scan).not.toHaveBeenCalled()
})

test('旧请求结束不应提早解锁当前批次的请求', async () => {
  const older = pending(), newer = pending()
  await render(one)
  let first!: Promise<unknown>, second!: Promise<unknown>
  act(() => { first = state.handleScan('I1') })
  await render({ items: [receipt(2)] })
  act(() => { second = state.handleScan('I2') })
  await act(async () => { older(receipt(1)); await first })
  expect(state.busy).toBe(true)
  await act(async () => { newer(receipt(2)); await second })
  expect(state.allConfirmed).toBe(true)
  expect(state.sessionConfirmedCount).toBe(1)
})

test('全仓未加载条码可确认，不能用旧清单总数提前宣布全仓已完成', async () => {
  const done = vi.fn()
  const props = { ...one, restrictToLoadedItems: false, onAllConfirmed: done }
  scan.mockResolvedValue(receipt(9))
  await render(props)
  const saved = state.handleScan
  await act(async () => { expect(await saved(' i9 ')).toBe('accepted') })
  expect(scan.mock.calls[0][1]).toMatchObject({
    baseURL: 'https://synthetic.invalid/api', _erpApiFallbackTried: true,
    _pdaBindingGeneration: device.generation, _hasPdaWarehouseSnapshot: true, _pdaWarehouseId: 8,
  })
  expect(done).not.toHaveBeenCalled()
  expect(state.notice?.text).not.toContain('全部')
  await act(async () => { await saved('I9') })
  expect(scan).toHaveBeenCalledTimes(1)
  await render({ ...props, items: [] })
  expect(state.allConfirmed).toBe(true)
  expect(state.sessionConfirmedCount).toBe(1)
})

test('同一批次等值重绘保持进度，回放余量已变化的条码不重复计算新增', async () => {
  await render(two)
  await act(async () => { await state.handleScan('I1') })
  await render({ items: [receipt(1), receipt(2)] })
  scan.mockResolvedValue({ ...receipt(2), alreadyConfirmed: true, qty: 0 })
  await act(async () => { expect(await state.handleScan('i2')).toBe('accepted') })
  expect(state.allConfirmed).toBe(true)
  expect(state.sessionConfirmedCount).toBe(1)
  await render({ items: [receipt(1), { ...receipt(2), productId: 9 }] })
  expect(state.confirmedCount).toBe(0)
  expect(state.sessionConfirmedCount).toBe(0)
  expect(state.notice).toBeNull()
})

test('仓库未确定时不发送，重扫前不能接受旧仓回调', async () => {
  device.warehouse = 0
  await render(one)
  const old = state.handleScan
  await act(async () => { expect(await old('I1')).toBe('rejected') })
  expect(state.notice?.text).toContain('作业仓')
  device.warehouse = 8
  await act(async () => { expect(await old('I1')).toBe('ignored') })
  expect(scan).not.toHaveBeenCalled()
})
