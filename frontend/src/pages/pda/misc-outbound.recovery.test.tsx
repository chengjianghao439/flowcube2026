// @vitest-environment jsdom
import { webcrypto } from 'node:crypto'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { useAuthStore } from '@/store/authStore'
import { clearDeviceBinding, saveDeviceCredential, saveDeviceSession } from '@/lib/pdaDeviceBinding'
import { readOwnedCriticalPending } from '@/lib/pendingRequestStorage'
import { PERMISSIONS } from '@/lib/permission-codes'
import type { User } from '@/types'
import Page from './misc-outbound'

const api = vi.hoisted(() => ({
  execute: vi.fn(), dispose: vi.fn(), status: vi.fn(), lookup: vi.fn(), other: vi.fn(), scrap: vi.fn(),
}))
vi.mock('@/api/stock-outbound', () => ({ executeStockOutboundOrderApi: api.execute, getPendingStockOutboundOrdersApi: api.other }))
vi.mock('@/api/disposal', () => ({ disposeDisposalApi: api.dispose, getPendingPdaDisposalsApi: api.scrap }))
vi.mock('@/api/operation-requests', () => ({ getOperationRequestStatusApi: api.status }))
vi.mock('@/api/inventory', () => ({ getContainerByBarcodeApi: api.lookup }))
vi.mock('@/hooks/useNetworkStatus', () => ({ useNetworkStatus: () => 'online' }))
vi.mock('@/components/pda/PdaScanner', () => ({
  default: ({ onScan, disabled }: { onScan: (code: string) => Promise<unknown>; disabled: boolean }) =>
    <button disabled={disabled} onClick={() => void onScan('I012')}>测试扫码</button>,
}))
const previousLocks = Object.getOwnPropertyDescriptor(navigator, 'locks')
let root: Root, host: HTMLDivElement, cache: QueryClient
const empty = { total: 0, list: [] }
const doc = { id: 6, warehouseId: 2, warehouseName: '测试仓', items: [
  { id: 7, productId: 4, productName: '五金', requiredQty: 3, quantity: 3, unit: '件' },
] }
const success = { id: 6, orderNo: 'OUT06', status: 3, printJobIds: [] }
const disposed = { id: 6, disposalNo: 'SCR06', disposedValue: 9, printJobIds: [] }
const missing = { status: 'not_found', data: null }
const pending = () => readOwnedCriticalPending(1)
const button = (label: string) => [...host.querySelectorAll('button')].find(b => b.textContent?.includes(label))
const pause = async () => act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
const until = async (condition: () => boolean) => {
  for (let i = 0; i < 50 && !condition(); i++) await pause()
  expect(condition()).toBe(true)
}
const tap = async (label: string) => {
  await until(() => button(label)?.disabled === false)
  await act(async () => { button(label)!.click() })
}
const warehouse = (warehouseId: number) => saveDeviceSession({ token: crypto.randomUUID(), warehouseId, scopes: [], expiresAt: null }, true)
beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('crypto', webcrypto)
  Object.defineProperty(navigator, 'locks', { configurable: true, value: {
    request: async (_name: string, options: unknown, fn?: (lock: object) => unknown) =>
      (typeof options === 'function' ? options : fn!)({}),
  } })
  localStorage.clear()
  sessionStorage.clear()
  useAuthStore.getState().login(crypto.randomUUID(), null, { id: 1, roleId: 1, permissions: Object.values(PERMISSIONS) } as User)
  await saveDeviceCredential('PDA-TEST', crypto.randomUUID())
  await warehouse(2)
  for (const fn of Object.values(api)) fn.mockReset()
  api.other.mockResolvedValue({ total: 1, list: [{ ...doc, orderNo: 'OUT06', reasonLabel: '领用' }] })
  api.scrap.mockResolvedValue({ total: 1, list: [{ ...doc, disposalNo: 'SCR06' }] })
  api.lookup.mockResolvedValue({ containerId: 12, productId: 4, barcode: 'I012', warehouseId: 2, remainingQty: 4 })
  api.execute.mockRejectedValue(Error('模拟连接中断'))
  api.dispose.mockRejectedValue(Error('模拟连接中断'))
  api.status.mockResolvedValue(missing)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  cache = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  cache.clear()
  await clearDeviceBinding()
  useAuthStore.getState().logout()
  if (previousLocks) Object.defineProperty(navigator, 'locks', previousLocks)
  else Reflect.deleteProperty(navigator, 'locks')
  vi.unstubAllGlobals()
})
async function show(key = 1) {
  await act(async () => root.render(<QueryClientProvider client={cache}><MemoryRouter><Page key={key} /></MemoryRouter></QueryClientProvider>))
}
async function send(scrap = false) {
  await show()
  if (scrap) await tap('报废出库')
  await tap(scrap ? 'SCR06' : 'OUT06')
  await tap('测试扫码')
  await tap(scrap ? '确认报废出库' : '确认其他出库')
  await until(() => (scrap ? api.dispose : api.execute).mock.calls.length === 1)
  await pause()
}
test.each([false, true])('未送达时冻结并在重开后用原键、原行和原箱重试，报废 %s', async scrap => {
  await send(scrap)
  const write = scrap ? api.dispose : api.execute
  const keyIndex = scrap ? 1 : 2
  const key = write.mock.calls[0][keyIndex]
  const action = scrap ? 'disposal.dispose.6' : 'stock_outbound.execute.6'
  const scans = [{ itemId: 7, containerId: 12, qty: 3 }]
  expect(pending()).toMatchObject([{ action, requestKey: key, requestAction: action, metadata: { requestBody: { scans } } }])
  expect(host.textContent).toContain('结果待确认')
  for (const label of ['移除', '测试扫码', '确认报废出库', '确认其他出库']) expect(button(label)?.disabled).not.toBe(false)
  expect(host.querySelector<HTMLInputElement>('input[aria-label="I012 扣减数量"]')?.disabled).not.toBe(false)
  api.other.mockResolvedValue(empty)
  api.scrap.mockResolvedValue(empty)
  await show(2)
  await until(() => !!button('按原内容重试') && !button('按原内容重试')!.disabled)
  await tap('确认上次结果')
  await pause()
  expect(write).toHaveBeenCalledTimes(1)
  const start = api.status.mock.calls.length
  write.mockResolvedValue(scrap ? disposed : success)
  await tap('按原内容重试')
  await until(() => pending().length === 0)
  expect(api.status.mock.calls.length).toBeGreaterThan(start)
  expect(api.status.mock.calls.every(args => args[0] === key && args[1] === action)).toBe(true)
  expect(write).toHaveBeenCalledTimes(2)
  expect(write.mock.invocationCallOrder[1]).toBeGreaterThan(api.status.mock.invocationCallOrder[start])
  expect(write.mock.calls[1][keyIndex]).toBe(key)
  expect(write.mock.calls[1][scrap ? 3 : 1]).toEqual(scans)
  expect(host.textContent).toContain(scrap ? 'SCR06' : 'OUT06')
  expect(host.textContent).toContain('已按实扫来源箱')
})
test('原操作成功但断线，错单、错类别、错单号及缺少归属的查询不能清除回执', async () => {
  await send()
  const good = { status: 'success', data: success, resourceType: 'stock_outbound_order', resourceId: 6 }
  for (const receipt of [{ ...good, resourceId: 7 }, { ...good, resourceType: 'inventory_disposal' },
    { ...good, data: { ...success, id: 7 } }, { ...good, data: { ...success, orderNo: 'OUT07' } },
    { status: 'success', data: success }, { ...good, data: { ...success, status: 2 } }]) {
    api.status.mockResolvedValue(receipt)
    await tap('确认上次结果')
    await pause()
    expect(pending()).toHaveLength(1)
    expect(host.textContent).not.toContain('已按实扫来源箱')
  }
  api.status.mockResolvedValue(good)
  await tap('按原内容重试')
  await until(() => pending().length === 0)
  expect(api.execute).toHaveBeenCalledTimes(1)
  expect(host.textContent).toContain('已按实扫来源箱')
})
test('换仓后不读旧报废，回原仓撤销执行权后只能查询', async () => {
  await send(true)
  expect(pending()).toHaveLength(1)
  await act(async () => root.render(null))
  api.status.mockClear()
  await warehouse(7)
  await show(2)
  await pause()
  expect(api.status).not.toHaveBeenCalled()
  expect(button('按原内容重试')).toBeUndefined()
  expect(host.textContent).not.toContain('SCR06')
  await act(async () => root.render(null))
  await warehouse(2)
  useAuthStore.getState().updateUser({ roleId: 4, permissions: [PERMISSIONS.PDA_WAREHOUSE_EXECUTE, PERMISSIONS.INVENTORY_DISPOSAL_VIEW] })
  await show(3)
  await until(() => !!button('确认上次结果'))
  expect(button('按原内容重试')).toBeUndefined()
  api.status.mockResolvedValue({ status: 'success', data: disposed, resourceType: 'inventory_disposal', resourceId: 6 })
  await tap('确认上次结果')
  await until(() => pending().length === 0)
  expect(api.dispose).toHaveBeenCalledTimes(1)
})
test('首发明确拒绝后保留现场录入，可修改原数量', async () => {
  api.execute.mockRejectedValueOnce(Object.assign(Error('库存不足'), { status: 409 }))
  await send()
  expect(pending()).toHaveLength(0)
  expect(api.status).not.toHaveBeenCalled()
  expect(button('移除')?.disabled).toBe(false)
  expect(host.querySelector<HTMLInputElement>('input[aria-label="I012 扣减数量"]')?.disabled).toBe(false)
})

test('确认原键时失去报废权，稍后返回查无结果也不再发送', async () => {
  await send(true)
  await until(() => button('按原内容重试')?.disabled === false && api.status.mock.calls.length > 0)
  const initialReads = api.status.mock.calls.length
  let release!: (value: typeof missing) => void
  api.status.mockReturnValueOnce(new Promise(resolve => { release = resolve }))
  await tap('按原内容重试')
  await until(() => api.status.mock.calls.length > initialReads)
  await act(async () => {
    useAuthStore.getState().updateUser({ roleId: 4, permissions: [PERMISSIONS.PDA_WAREHOUSE_EXECUTE, PERMISSIONS.INVENTORY_DISPOSAL_VIEW] })
  })
  await act(async () => { release(missing) })
  await pause()
  expect(api.dispose).toHaveBeenCalledTimes(1)
  expect(pending()).toHaveLength(1)
  expect(button('按原内容重试')).toBeUndefined()
  expect(host.textContent).not.toContain('已按实扫来源箱')
})
test('重开时已完成的单据退出列表，原键返回成功仍展示原单结果一次', async () => {
  await send(true)
  const key = api.dispose.mock.calls[0][1]
  await act(async () => root.render(null))
  api.scrap.mockResolvedValue(empty)
  api.status.mockResolvedValue({ status: 'success', data: disposed, resourceType: 'inventory_disposal', resourceId: 6 })
  await show(2)
  await until(() => pending().length === 0)
  expect(api.status.mock.calls.at(-1)?.slice(0, 2)).toEqual([key, 'disposal.dispose.6'])
  expect(host.textContent?.match(/SCR06 已按实扫来源箱/g)).toHaveLength(1)
  expect(api.dispose).toHaveBeenCalledTimes(1)
  expect(button('确认报废出库')).toBeUndefined()
})
test('其他出库和报废编号相同也各查各的，不能串用回执', async () => {
  await send()
  await tap('返回')
  await tap('报废出库')
  await tap('SCR06')
  await tap('测试扫码')
  await tap('确认报废出库')
  await until(() => pending().length === 2)
  await act(async () => root.render(null))
  api.status.mockImplementation(async (_key: string, action: string) => action === 'stock_outbound.execute.6'
    ? { status: 'success', resourceType: 'stock_outbound_order', resourceId: 6, data: success } : missing)
  await show(2)
  await until(() => pending().length === 1)
  expect(pending()).toMatchObject([{ action: 'disposal.dispose.6' }])
  expect(host.textContent).toContain('OUT06 已按实扫来源箱')
  expect(host.textContent).not.toContain('SCR06 已按实扫来源箱')
  expect(api.dispose).toHaveBeenCalledTimes(1)
  expect(api.execute).toHaveBeenCalledTimes(1)
})
test('没有可靠的本机锁时阻断请求且保留扫码输入', async () => {
  Reflect.deleteProperty(navigator, 'locks')
  await show()
  await tap('OUT06')
  await tap('测试扫码')
  await tap('确认其他出库')
  await pause()
  expect(api.execute).not.toHaveBeenCalled()
  expect(pending()).toEqual([])
  expect(button('移除')?.disabled).toBe(false)
  expect(host.textContent).toContain('无法安全保存')
})
