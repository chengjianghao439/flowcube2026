// @vitest-environment jsdom
import { webcrypto } from 'node:crypto'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { beforeEach, afterEach, expect, test, vi } from 'vitest'
import { useAuthStore } from '@/store/authStore'
import { clearDeviceBinding, saveDeviceCredential, saveDeviceSession } from '@/lib/pdaDeviceBinding'
import { readOwnedCriticalPending } from '@/lib/pendingRequestStorage'
import { PERMISSIONS } from '@/lib/permission-codes'
import type { User } from '@/types'
import { useShortageReport } from '@/components/pda/useShortageReport'
import PreviousSkuShortages from '@/components/pda/PreviousSkuShortages'

const api = vi.hoisted(() => ({
  send: vi.fn(), status: vi.fn(), refresh: vi.fn(), ok: vi.fn(), err: vi.fn(),
}))
vi.mock('@/api/warehouse-tasks', () => ({ reportTaskShortageApi: api.send }))
vi.mock('@/api/operation-requests', () => ({ getOperationRequestStatusApi: api.status }))
vi.mock('@/hooks/useNetworkStatus', () => ({ useNetworkStatus: () => 'online' }))

const previousLocks = Object.getOwnPropertyDescriptor(navigator, 'locks')
let root: Root, host: HTMLDivElement
const warehouse = (warehouseId: number) => saveDeviceSession({ token: crypto.randomUUID(), warehouseId, scopes: [], expiresAt: null }, true)
const item = { productId: 4, productName: '测试把手', productCode: 'P-4', unit: '件' }
const input = { itemId: 35, shortageQty: 4, reasonType: 'missing' as const, remark: '现场缺货' }
const success = { id: 61, taskId: 12, taskNo: 'WT12', taskItemId: 35, productId: 4, warehouseId: 2,
  shortageQty: 4, reasonType: 'missing', remark: '现场缺货' }
const good = { status: 'success', data: success, resourceType: 'warehouse_task', resourceId: 12 }
const pending = () => readOwnedCriticalPending(1)
const button = (label: string) => [...host.querySelectorAll('button')].find(b => b.textContent?.includes(label))
const pause = async () => act(async () => { await new Promise(resolve => setTimeout(resolve, 12)) })
const until = async (condition: () => boolean) => {
  for (let i = 0; i < 75 && !condition(); i++) await pause()
  expect(condition()).toBe(true)
}
async function tap(label: string) {
  await until(() => button(label)?.disabled === false)
  await act(async () => { button(label)!.click() })
}

function Probe({ taskId, skuProductId, canPick }: { taskId: number; skuProductId?: number; canPick: boolean }) {
  const options = { taskId, taskNo: 'WT' + taskId, skuProductId, canPick, refresh: api.refresh, ok: api.ok, err: api.err }
  const report = useShortageReport(options)
  return <>
    {report.notice}
    {skuProductId && <PreviousSkuShortages {...options} />}
    <button disabled={report.blocked} onClick={() => void report.submit(item, input)}>报缺/破损</button>
  </>
}
const show = async (taskId = 12, skuProductId?: number, canPick = true) =>
  act(async () => root.render(<Probe key={taskId} taskId={taskId} skuProductId={skuProductId} canPick={canPick} />))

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
  api.send.mockRejectedValue(Error('模拟丢回包'))
  api.status.mockResolvedValue({ status: 'not_found', data: null })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  await clearDeviceBinding()
  useAuthStore.getState().logout()
  if (previousLocks) Object.defineProperty(navigator, 'locks', previousLocks)
  else Reflect.deleteProperty(navigator, 'locks')
  vi.unstubAllGlobals()
})

async function lost(sku?: number) {
  await show(12, sku)
  await tap('报缺/破损')
  await until(() => api.status.mock.calls.length > 0 && button('按原内容重试')?.disabled === false)
  const key = api.send.mock.calls[0][2]
  expect(api.send).toHaveBeenCalledTimes(1)
  expect(pending()).toMatchObject([{ requestKey: key, action: 'warehouse.shortage-report.12', deviceWarehouseId: 2,
    metadata: { itemId: 35, taskId: 12, requestBody: { body: input, productId: 4, taskNo: 'WT12', fromSku: !!sku } } }])
  expect(button('报缺/破损')?.disabled).toBe(true)
  expect(host.textContent).toContain('测试把手')
  expect(host.textContent).toContain('现场缺货')
  expect(api.ok).not.toHaveBeenCalled()
  return key
}

test.each([undefined, 4])('查不到时只由员工用原内容重试，重新核对后才发出，按商品 %s', async sku => {
  const key = await lost(sku)
  await act(async () => root.render(null))
  await show(sku ? 88 : 12, sku)
  await tap('确认上次结果')
  await pause()
  expect(api.send).toHaveBeenCalledTimes(1)
  const start = api.status.mock.calls.length
  api.send.mockResolvedValue(success)
  await tap('按原内容重试')
  await until(() => pending().length === 0)
  expect(api.status.mock.calls.length).toBeGreaterThan(start)
  expect(api.status.mock.calls.every(([k, action]) => k === key && action === 'warehouse.shortage-report.12')).toBe(true)
  expect(api.send.mock.invocationCallOrder[1]).toBeGreaterThan(api.status.mock.invocationCallOrder[start])
  expect(api.send).toHaveBeenCalledTimes(2)
  for (const args of api.send.mock.calls) {
    expect(args.slice(0, 3)).toEqual([12, input, key])
    expect(args[3]).toEqual(expect.objectContaining({ _pdaBindingGeneration: expect.any(Number) }))
  }
  expect(api.ok).toHaveBeenCalledTimes(1)
  expect(api.refresh).toHaveBeenCalledWith(12)
})

test('错仓、错行、原因不符或缺少任务的回执不能清除原记录。已成功不再补发', async () => {
  await lost()
  for (const receipt of [{ ...good, resourceId: 99 }, { ...good, data: { ...success, warehouseId: 7 } },
    { ...good, data: { ...success, taskItemId: 8 } }, { ...good, data: { ...success, reasonType: 'damaged' } },
    { status: 'success', data: success }, { ...good, data: { ...success, remark: null } }]) {
    api.status.mockResolvedValue(receipt)
    await tap('按原内容重试')
    await pause()
    expect(pending()).toHaveLength(1)
    expect(api.ok).not.toHaveBeenCalled()
    expect(api.send).toHaveBeenCalledTimes(1)
  }
  api.status.mockResolvedValue(good)
  await tap('按原内容重试')
  await until(() => pending().length === 0)
  expect(api.send).toHaveBeenCalledTimes(1)
  expect(api.ok).toHaveBeenCalledTimes(1)
})

test('原任务离开商品队列后仍可恢复，换商品、换仓或失去拣货权时隐藏原文', async () => {
  await lost(4)
  await act(async () => root.render(null))
  api.status.mockClear()
  await show(88, 9)
  await pause()
  expect(host.textContent).not.toContain('现场缺货')
  await show(88, 4, false)
  await pause()
  expect(host.textContent).not.toContain('现场缺货')
  await act(async () => root.render(null))
  await warehouse(5)
  await show(88, 4)
  await pause()
  expect(api.status).not.toHaveBeenCalled()
  expect(host.textContent).not.toContain('现场缺货')
  expect(button('按原内容重试')).toBeUndefined()
  await act(async () => root.render(null))
  await warehouse(2)
  await show(88, 4)
  await until(() => host.textContent?.includes('暂时查不到原提交') === true && button('确认上次结果')?.disabled === false)
  expect(api.status).toHaveBeenCalledTimes(1)
  expect(button('按原内容重试')?.disabled).toBe(false)
  expect(host.textContent).toContain('WT12')
  expect(button('报缺/破损')?.disabled).toBe(false)
  api.status.mockResolvedValue(good)
  await tap('确认上次结果')
  await until(() => pending().length === 0)
  expect(api.status).toHaveBeenCalledTimes(2)
  expect(api.send).toHaveBeenCalledTimes(1)
})

test('明确未登记不显示成功，异常后仍能重新填报', async () => {
  api.send.mockRejectedValueOnce(Object.assign(Error('商品已拣齐'), { status: 409 }))
  await show()
  await tap('报缺/破损')
  await until(() => api.err.mock.calls.length === 1)
  expect(pending()).toHaveLength(0)
  expect(api.ok).not.toHaveBeenCalled()
  expect(api.status).not.toHaveBeenCalled()
  expect(button('报缺/破损')?.disabled).toBe(false)
})
