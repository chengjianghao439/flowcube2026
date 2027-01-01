// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import PdaInventoryQueryPage from './inventory-query'

const h = vi.hoisted(() => ({
  api: {
    queryInventoryByLocationApi: vi.fn(), queryInventoryByRackApi: vi.fn(),
    queryInventoryByProductKeywordApi: vi.fn(), queryInventoryByBarcodeApi: vi.fn(),
  },
  auth: { user: { id: 23, roleId: 1, permissions: [] }, sessionGeneration: 2 },
  warehouseId: 1,
  ok: vi.fn(), err: vi.fn(), clear: vi.fn(),
  scan: null as unknown as (code: string) => Promise<unknown>,
}))
vi.mock('@/api/inventory', () => h.api)
vi.mock('@/store/authStore', () => ({ useAuthStore: (select: (s: typeof h.auth) => unknown) => select(h.auth) }))
vi.mock('@/lib/pdaDeviceBinding', () => ({
  subscribeDeviceBinding: () => () => {}, getDeviceBindingSnapshot: () => h.warehouseId,
  getDeviceBindingGeneration: () => 8, getDeviceSession: () => ({ warehouseId: h.warehouseId }),
}))
vi.mock('@/hooks/usePdaFeedback', () => ({ usePdaFeedback: () => ({ flash: null, ok: h.ok, err: h.err, clear: h.clear }) }))
vi.mock('@/components/pda/PdaScanner', () => ({
  default: ({ onScan, busy }: { onScan: typeof h.scan; busy: boolean }) => {
    h.scan = onScan
    return <div data-busy={busy} />
  },
}))

const { queryInventoryByLocationApi: location, queryInventoryByRackApi: rack,
  queryInventoryByProductKeywordApi: product, queryInventoryByBarcodeApi: barcode } = h.api
const box = { containerId: 5, barcode: 'I000005', productId: 3, productCode: 'SKU-3', productName: '旧箱',
  remainingQty: 1, warehouseId: 1, warehouseName: '一仓', containerStatus: 'stored', containerKind: 'inventory' }
const group = { productId: 8, productName: '新商品', productCode: 'SKU-8', unit: '件',
  availableQty: 0, lockedQty: 0, totalQty: 0, bindings: [], containers: [] }
const noLocation = { status: 404, code: 'LOCATION_NOT_FOUND' }
const noRack = { status: 404, code: 'RACK_OR_LOCATION_NOT_FOUND' }
let host: HTMLDivElement
let root: ReturnType<typeof createRoot>
const render = () => act(async () => root.render(<MemoryRouter><PdaInventoryQueryPage /></MemoryRouter>))
function button(name: string) {
  const result = [...host.querySelectorAll('button')].find(b => b.textContent === name)
  expect(result).toBeTruthy()
  return result!
}
function type(text: string) {
  const input = host.querySelector('input[type=search]')!
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}
function pending() {
  let done!: (data: unknown) => void
  const promise = new Promise(resolve => { done = resolve })
  return { promise, done }
}

beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  h.warehouseId = 1
  h.auth.user.roleId = 1
  vi.resetAllMocks()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await render()
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
})

test('同帧扫码只查一次，切模式后立即可查，晚到旧箱、旧回调和旧反馈不生效', async () => {
  const slow = pending()
  barcode.mockReturnValue(slow.promise)
  product.mockResolvedValue([group])
  const previous = h.scan
  let first!: Promise<unknown>
  await act(async () => {
    first = previous('I000005')
    void previous('I000006')
  })
  expect(barcode).toHaveBeenCalledTimes(1)
  await act(async () => button('按商品找货').click())
  expect(barcode.mock.calls[0][1].aborted).toBe(true)
  await act(async () => {
    expect(await previous('I000007')).toBe('ignored')
    expect(await h.scan('P000008')).toBe('accepted')
    slow.done([box])
    expect(await first).toBe('ignored')
  })
  expect(host.textContent).toContain('新商品')
  expect(host.textContent).not.toContain('旧箱')
  expect(h.ok).toHaveBeenCalledTimes(1)
  expect(h.err).not.toHaveBeenCalled()
  expect(host.querySelector('[data-busy=false]')).toBeTruthy()
})

test('编辑查找词撤销旧请求，旧请求结束不能释放新请求的忙碌状态', async () => {
  const first = pending(), next = pending()
  product.mockReturnValueOnce(first.promise).mockReturnValueOnce(next.promise)
  await act(async () => button('按商品找货').click())
  await act(async () => { void h.scan('老词') })
  await act(async () => type('新词'))
  await act(async () => button('查找').click())
  expect(product).toHaveBeenCalledTimes(2)
  await act(async () => first.done([group]))
  expect(host.querySelector('[data-busy=true]')).toBeTruthy()
  expect(h.ok).not.toHaveBeenCalled()
  await act(async () => next.done([group]))
  expect(host.textContent).toContain('关键词「新词」')
  await act(async () => type('其他'))
  expect(host.textContent).not.toContain('新商品')
})

test.each(['账号', '设备仓', '权限', '退出页面'])('%s 变化后清屏并丢弃在途箱码', async kind => {
  product.mockResolvedValue([group])
  await act(async () => { await h.scan('P000008') })
  expect(host.textContent).toContain('新商品')
  const slow = pending()
  barcode.mockReturnValue(slow.promise)
  const previous = h.scan
  await act(async () => { void previous('I000005') })
  if (kind === '退出页面') await act(async () => root.render(null))
  else {
    if (kind === '账号') h.auth.sessionGeneration++
    if (kind === '设备仓') h.warehouseId++
    if (kind === '权限') h.auth.user.roleId = 4
    await render()
  }
  expect(host.textContent).not.toContain('新商品')
  await act(async () => slow.done([box]))
  expect(host.textContent).not.toContain('旧箱')
  expect(h.ok).toHaveBeenCalledTimes(1)
  expect(barcode.mock.calls[0][1].aborted).toBe(true)
  await act(async () => { expect(await previous('I000005')).toBe('ignored') })
  expect(barcode).toHaveBeenCalledTimes(1)
})

test.each([
  [location, 403, 'WAREHOUSE_FORBIDDEN'], [location, 409, 'LOCATION_CODE_AMBIGUOUS'],
  [location, 404, 'API_NOT_FOUND'], [location, 400, 'DISABLED'], [location, 503, 'OFFLINE'],
  [rack, 403, 'WAREHOUSE_FORBIDDEN'], [rack, 404, 'NOT_FOUND'], [rack, 400, 'RACK_AMBIGUOUS'],
  [product, 403, 'FORBIDDEN'], [product, 500, 'DATABASE_ERROR'], [product, 404, 'NOT_FOUND'],
])('未分类条码识别受阻时立即停止（用例 %#）', async (api, status, code) => {
  location.mockRejectedValue(noLocation)
  rack.mockRejectedValue(noRack)
  product.mockResolvedValue([])
  barcode.mockResolvedValue([box])
  api.mockRejectedValue({ status, code, message: '请核对当前请求' })
  await act(async () => { expect(await h.scan('TEST-5')).toBe('rejected') })
  expect(rack).toHaveBeenCalledTimes(api === location ? 0 : 1)
  expect(product).toHaveBeenCalledTimes(api === product ? 1 : 0)
  expect(barcode).not.toHaveBeenCalled()
  expect(h.err).toHaveBeenCalledExactlyOnceWith('请核对当前请求')
  expect(h.ok).not.toHaveBeenCalled()
})

test.each([noLocation, { status: 404, code: 'NOT_FOUND', message: '库位编码 TEST-5 不存在' }])(
  '新旧服务明确库位与货架不存在且无匹配商品才继续查历史库存码', async miss => {
    location.mockRejectedValue(miss)
    rack.mockRejectedValue(noRack)
    product.mockResolvedValue([])
    barcode.mockResolvedValue([box])
    await act(async () => { expect(await h.scan('TEST-5')).toBe('accepted') })
    expect(host.textContent).toContain('旧箱')
    const signal = location.mock.calls[0][1]
    expect(signal).toBeInstanceOf(AbortSignal)
    for (const stage of [rack, product, barcode]) expect(stage).toHaveBeenCalledExactlyOnceWith('TEST-5', signal)
  },
)

test('取消后即使收到合法未找到也不发起下一步', async () => {
  let reject!: (error: unknown) => void
  location.mockReturnValue(new Promise((_, fail) => { reject = fail }))
  await act(async () => { void h.scan('TEST-5') })
  await act(async () => button('按商品找货').click())
  await act(async () => reject(noLocation))
  expect(rack).not.toHaveBeenCalled()
  expect(h.err).not.toHaveBeenCalled()
})

test('库位响应异常不可越过继续匹配，同仓查询也不能显示别仓容器', async () => {
  location.mockResolvedValue(null)
  rack.mockRejectedValue(noRack)
  product.mockResolvedValue([group])
  barcode.mockResolvedValue([{ ...box, warehouseId: 2 }])
  await act(async () => { expect(await h.scan('TEST-5')).toBe('rejected') })
  expect(rack).not.toHaveBeenCalled()
  await act(async () => { expect(await h.scan('I000005')).toBe('rejected') })
  expect(host.textContent).not.toContain('旧箱')
  expect(h.err).toHaveBeenCalledTimes(2)
})
