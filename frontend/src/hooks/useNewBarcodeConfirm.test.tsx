// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import * as api from '@/api/inventory'
import * as locations from '@/api/locations'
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
const login = (id = 8, read: string[] = []) => useAuthStore.getState().login('offline', null, {
  id, roleId: 5, username: '合成测试', permissions: [PERMISSIONS.PDA_WAREHOUSE_EXECUTE, PERMISSIONS.INVENTORY_CONTAINER_SPLIT, ...read],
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

const conflict = (code = 'SPLIT_LOCATION_CHANGED') => Object.assign(new Error('请重新核对'), { status: 409, code })
const target = { id: 42, code: 'A-18', barcode: 'R42', warehouseId: 8, status: 1 }
const rebound = { ...receipt(1), locationId: 42, locationCode: 'A-18' }
const verify = { containerId: 1, qty: 2, productId: 7 }
const submit = async (value: string) => {
  let outcome
  await act(async () => { outcome = await state.handleScan(value) })
  return outcome
}
async function requireTarget() {
  login(8, [PERMISSIONS.LOCATION_VIEW])
  scan.mockRejectedValueOnce(conflict()).mockResolvedValue(rebound)
  const lookup = vi.spyOn(locations, 'getLocationByCodeApi').mockResolvedValue(target)
  await render(two)
  await submit('I1')
  return lookup
}

test('提交已加载码时带上容器与商品数量，在生效前供服务端比对', async () => {
  scan.mockRejectedValueOnce(conflict('SPLIT_CONTAINER_CHANGED'))
  const refresh = vi.spyOn(qc, 'invalidateQueries')
  await render(two)
  expect(await submit('I1')).toBe('rejected')
  expect(scan.mock.calls[0][0]).toEqual({ barcode: 'I1', expectedContainer: verify })
  expect(refresh).toHaveBeenCalledWith({ queryKey: ['pda-pending-confirm-containers'] })
  expect(state.replacement).toBeNull()
  expect(state.confirmedCount).toBe(0)
  expect(state.notice?.text).toContain('清单')
})

test('原库位失效后扫描目标仅核对，必须复扫原实物才可提交', async () => {
  const lookup = await requireTarget()
  expect(state.replacement?.barcode).toBe('I1')
  expect(state.confirmedCount).toBe(0)
  expect(await submit('r42')).toBe('accepted')
  expect(lookup.mock.calls[0][0]).toBe('r42')
  expect(lookup.mock.calls[0][1]).toMatchObject({ _pdaWarehouseId: 8, headers: { 'X-Client': 'pda' } })
  expect(state.replacement?.location?.id).toBe(42)
  expect(await submit('I2')).toBe('rejected')
  expect(scan).toHaveBeenCalledTimes(1)
  expect(await submit('i1')).toBe('accepted')
  expect(scan.mock.calls[1][0]).toEqual({
    barcode: 'I1', expectedContainer: verify, locationId: 42, expectedLocation: { code: 'A-18', scan: 'r42' },
  })
  expect(state.replacement).toBeNull()
  expect(state.confirmedCount).toBe(1)
  expect(state.sessionConfirmedCount).toBe(1)
})

test.each([{ warehouseId: 7 }, { code: '' }, { barcode: 'R43' }, { status: 2 }, { id: 0 }])('目标库位回包不匹配时不确认 %#', async bad => {
  const read = await requireTarget()
  read.mockResolvedValueOnce({ ...target, ...bad })
  await submit('R42')
  expect(read).toHaveBeenCalledTimes(1)
  expect(scan).toHaveBeenCalledTimes(1)
  expect(state.replacement?.location).toBeUndefined()
  expect(state.notice?.tone).toBe('err')
})

test('不能查库位的拆合岗位不绕过既有读权限', async () => {
  scan.mockRejectedValueOnce(conflict())
  const detail = vi.spyOn(locations, 'getLocationByCodeApi')
  const stock = vi.spyOn(api, 'queryInventoryByLocationApi')
  await render(two)
  await submit('I1')
  expect(state.replacement).toBeNull()
  expect(detail).not.toHaveBeenCalled()
  expect(stock).not.toHaveBeenCalled()
  expect(state.notice?.text).toContain('权限')
})

test('仅具库存读权限沿用找货入口，只读取一行，不猜测设备仓', async () => {
  login(8, [PERMISSIONS.INVENTORY_VIEW])
  scan.mockRejectedValueOnce(conflict()).mockResolvedValue(rebound)
  const read = vi.spyOn(api, 'queryInventoryByLocationApi').mockResolvedValue({
    location: { ...target, warehouseName: '样例仓' }, containers: [],
    summary: { containerCount: 0, skuCount: 0, totalQty: 0 },
  })
  await render(two)
  await submit('I1')
  await submit('A-18')
  expect(read).toHaveBeenCalledTimes(1)
  expect(read.mock.calls[0][2]).toEqual({ page: 1, pageSize: 1 })
  expect(scan).toHaveBeenCalledTimes(1)
  await submit('I1')
  expect(state.confirmedCount).toBe(1)
})

test('库位等锁变动时回到扫库位，绝不自动改投', async () => {
  await requireTarget()
  await submit('R42')
  scan.mockRejectedValueOnce(conflict('SPLIT_TARGET_CHANGED'))
  await submit('I1')
  expect(scan).toHaveBeenCalledTimes(2)
  expect(state.replacement).toMatchObject({ barcode: 'I1' })
  expect(state.replacement?.location).toBeUndefined()
  expect(state.confirmedCount).toBe(0)
  expect(state.notice?.text).toContain('重新扫描')
})

test.each(['取消', '隐藏后重进', '切仓'])('%s丢弃迟到的库位结果与旧回调', async kind => {
  const lookup = await requireTarget()
  let release!: (value: typeof target) => void
  lookup.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
  let first!: Promise<unknown>
  const stale = state.handleScan
  act(() => { first = stale('R42') })
  expect(lookup).toHaveBeenCalledTimes(1)
  if (kind === '取消') act(() => state.cancelReplacement())
  if (kind === '隐藏后重进') {
    await render({ ...two, active: false })
    await render(two)
  }
  if (kind === '切仓') act(() => { device.generation++; device.listeners.forEach(fn => fn()) })
  await act(async () => { release(target); await first; await stale('I1') })
  expect(lookup.mock.calls[0][1]?.signal?.aborted).toBe(true)
  expect(scan).toHaveBeenCalledTimes(1)
  expect(state.replacement).toBeNull()
  expect(state.busy).toBe(false)
})

test.each([false, true])('复扫原码回执不是刚核对的库位，不声称已放到该目标，回放 %s', async alreadyConfirmed => {
  await requireTarget()
  await submit('R42')
  scan.mockResolvedValue({ ...rebound, alreadyConfirmed, locationId: 43, locationCode: 'A-19' })
  expect(await submit('I1')).toBe('rejected')
  expect(state.notice?.text).toContain('库位')
  expect(state.confirmedCount).toBe(0)
  expect(state.sessionConfirmedCount).toBe(0)
})

test('仅有拆合菜单权限但没有 PDA 仓库执行资格时，新码回调不提交', async () => {
  useAuthStore.getState().updateUser({ permissions: [PERMISSIONS.INVENTORY_CONTAINER_SPLIT] })
  await render(one)
  expect(await submit('I1')).toBe('ignored')
  expect(scan).not.toHaveBeenCalled()
})

test('确认异常只允许复扫原码，失败后取消流程不会发送替代库位', async () => {
  await requireTarget()
  await submit('R42')
  const old = state.handleScan
  act(() => state.cancelReplacement())
  expect(state.replacement).toBeNull()
  await act(async () => { expect(await old('I1')).toBe('ignored') })
  expect(scan).toHaveBeenCalledTimes(1)
  scan.mockResolvedValue(receipt(2))
  expect(await submit('I2')).toBe('accepted')
  expect(scan.mock.calls[1][0].locationId).toBeUndefined()
})

test('全仓正在核对的码退出当前清单后，不保留旧替代库位', async () => {
  login(8, [PERMISSIONS.LOCATION_VIEW])
  vi.spyOn(locations, 'getLocationByCodeApi').mockResolvedValue(target)
  scan.mockRejectedValueOnce(conflict())
  await render({ ...two, restrictToLoadedItems: false })
  await submit('I1')
  await submit('R42')
  const stale = state.handleScan
  expect(state.replacement?.location?.id).toBe(42)
  await render({ items: [receipt(2)], restrictToLoadedItems: false })
  expect(state.replacement).toBeNull()
  await act(async () => { expect(await stale('I1')).toBe('ignored') })
  expect(scan).toHaveBeenCalledTimes(1)
})

test('替代库位提交时保留真正的业务拒绝，不用重新扫描提示覆盖商品精度错误', async () => {
  await requireTarget()
  await submit('R42')
  scan.mockRejectedValueOnce(Object.assign(new Error('该商品仅允许整数数量'), { status: 400, code: 'QTY_INTEGER_REQUIRED' }))
  await submit('I1')
  expect(state.notice?.text).toContain('仅允许整数')
  expect(state.replacement).toBeNull()
  expect(state.confirmedCount).toBe(0)
})
