// @vitest-environment jsdom
import { act } from 'react'
import { getByRole } from '@testing-library/dom'
import { chooseSelectOption } from '@/test/chooseSelectOption'
import { MemoryRouter } from 'react-router-dom'
import { useAuthStore } from '@/store/authStore'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { AxiosError, CanceledError, type AxiosAdapter } from 'axios'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import client, { ApiClientError } from '@/api/client'
import SaleReservePanel from './SaleReservePanel'
import type { ReservePreview } from '@/types/sale'

vi.mock('@/hooks/useProductQtyPolicies', () => ({ useProductQtyPolicies: () => () => true }))
vi.mock('@/components/shared/WarehouseSelect', () => ({ WarehouseSelect: (props: { id?: string; value: number; disabled?: boolean; onChange: (id: number, name: string) => void }) => <select id={props.id} disabled={props.disabled} value={props.value} onChange={e => props.onChange(Number(e.target.value), '合成仓库')}><option value={1}>合成仓库</option><option value={2}>第二仓库</option></select> }))
const preview: ReservePreview = { orderId: 7, warehouseId: 1, warehouseName: '合成仓库', items: [{ itemId: 17, productId: 27, productCode: 'SYNTHETIC-P', productName: '合成商品', unit: '个', quantity: 2, reservedQty: 0, remainToReserve: 2, currentWarehouseId: 1, currentWarehouseName: '合成仓库', warehouses: [{ warehouseId: 1, warehouseName: '合成仓库', available: 2 }, { warehouseId: 2, warehouseName: '第二仓库', available: 2 }] }] }
let oldAuth:ReturnType<typeof useAuthStore.getState>
let host: HTMLDivElement, root: Root, qc: QueryClient, originalAdapter: typeof client.defaults.adapter, reads: string[]
let releasePendingRead: (() => void) | undefined

let holdReads: boolean, disposed: boolean
let unexpectedFetches: string[]
let pendingReads: Set<() => void>
let originalFetch: typeof fetch, originalBaseURL: typeof client.defaults.baseURL
let originalOrigins: Array<[string, string | null]>
function installReadTransport() {
  holdReads = false; disposed = false; unexpectedFetches = []; pendingReads = new Set()
  originalFetch = globalThis.fetch; originalBaseURL = client.defaults.baseURL
  originalOrigins = ['API_BASE_URL', 'flowcube:apiOrigin'].map(key => [key, localStorage.getItem(key)])
  for (const [key] of originalOrigins) localStorage.removeItem(key)
  // 保留与原配置不同的响应地址，核对失败不会探测其他地址，且清理会恢复原配置。
  client.defaults.baseURL = 'https://failed.invalid/api'
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    unexpectedFetches.push(String(input))
    throw new Error('读取失败不应发起候选地址探测')
  }))
}
function rejectRead(config: Parameters<AxiosAdapter>[0]): Promise<never> {
  const error = new AxiosError('本批占库预览读取中断', 'ERR_NETWORK', config)
  if (!holdReads) return Promise.reject(error)
  return new Promise((_resolve, reject) => {
    const release = () => { pendingReads.delete(release); reject(error) }
    pendingReads.add(release)
  })
}
function releaseReads() { holdReads = false; for (const release of pendingReads) release() }
async function until(assertion: () => void) {
  await vi.waitFor(async () => {
    // Yield one notification turn; the assertion, rather than a fixed sleep, decides readiness.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    assertion()
  }, { timeout: 1000, interval: 10 })
}

beforeEach(() => {
  installReadTransport(); releasePendingRead = undefined
  oldAuth=useAuthStore.getState();useAuthStore.getState().login('synthetic',null,{id:9,username:'synthetic',realName:'合成操作员',roleId:1,roleName:'测试'})
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); reads = []; originalAdapter = client.defaults.adapter
  qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } } })
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
})
async function cleanupFixture() {
  if (disposed) return
  const readsInFlight = qc.getQueryCache().getAll().map(query => query.promise)
  try {
    await act(async () => {
      root.unmount()
      releaseReads()
      releasePendingRead?.()
    })
    await Promise.allSettled(readsInFlight)
    await act(async () => qc.clear())
    expect(pendingReads.size).toBe(0)
    expect(unexpectedFetches).toEqual([])
  } finally {
    disposed = true; host.remove(); client.defaults.adapter = originalAdapter
    client.defaults.baseURL = originalBaseURL
    for (const [key, value] of originalOrigins) { if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value) }
    vi.unstubAllGlobals()
    useAuthStore.setState(oldAuth)
  }
}
afterEach(cleanupFixture)

async function mount() { await act(async () => root.render(<MemoryRouter><QueryClientProvider client={qc}><SaleReservePanel orderId={7} shipDate="2026-12-25" defaultEditing onShortage={vi.fn()} /></QueryClientProvider></MemoryRouter>)) }
const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === name)!

test('供需编辑态展示七列（商品信息/发货仓库/订单数量/库存总数/可用数量/占用库存数量/状态），可展开库存构成并一键全占', async () => {
  const item = {
    ...preview.items[0], quantity: 46, remainToReserve: 46,
    warehouses: [{ warehouseId: 1, warehouseName: '合成仓库', available: 45, quantity: 40, reserved: 5, expected: 10, pickableQuantity: 20 }],
  }
  client.defaults.adapter = (async config => {
    validateRead(config)
    return success(config, { ...preview, items: [item] })
  }) satisfies AxiosAdapter
  await mount()
  await until(() => expect(document.querySelector<HTMLInputElement>('input[type="number"]')?.value).toBe('0'))
  expect(document.querySelector('[data-reserve-status]')).toBeNull()
  const headers = [...document.querySelectorAll<HTMLElement>('table thead th')].map(th => th.textContent?.trim())
  expect(headers).toEqual(['商品信息', '发货仓库', '订单数量', '库存总数', '可用数量', '占用库存数量', '状态'])
  const text = document.body.textContent!
  expect(text).toContain('2026-12-25')
  expect(text).toContain('可拣 20')
  expect(button('保存').disabled).toBe(true)

  await act(async () => button('一键全占').click())
  expect(document.querySelector<HTMLInputElement>('input[type="number"]')?.value).toBe('45')
  expect(button('保存').disabled).toBe(false)

  const details = getByRole(document.body, 'button', { name: /查看合成商品库存参考/ })
  expect(details.textContent).toBe('35 个')
  expect(text).toContain('+ 在途可占 10')
  await act(async () => details.click())
  const stock = getByRole(document.body, 'dialog', { name: '合成商品库存参考' })
  expect([...stock.querySelectorAll('dd')].map(value => value.textContent)).toEqual(['40 个', '5 个', '35 个', '10 个', '10 个', '20 个', '45 个', '0 个'])
  expect(stock.textContent).toContain('可能无法立即拣货')
})

test('多行编辑初始显示各自当前已占数量，修改任意行后即可保存', async () => {
  const first = { ...preview.items[0], reservedQty: 1, remainToReserve: 1 }
  const second = { ...preview.items[0], itemId: 18, productId: 28, productName: '合成箱装', unit: '箱', reservedQty: 0, remainToReserve: 2 }
  client.defaults.adapter = (async config => {
    validateRead(config)
    return success(config, { ...preview, items: [first, second] })
  }) satisfies AxiosAdapter
  await mount()
  await until(() => expect(document.querySelectorAll<HTMLInputElement>('input[type="number"]')).toHaveLength(2))
  const inputs = [...document.querySelectorAll<HTMLInputElement>('input[type="number"]')]
  expect(inputs.map(i => i.value)).toEqual(['1', '0'])
  expect(button('保存').disabled).toBe(true)

  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(inputs[1], '2')
    inputs[1].dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(button('保存').disabled).toBe(false)
})

test.each([
  { available: 45, allowDecimalQty: false, expectedQty: '45' },
  { available: 45.75, allowDecimalQty: false, expectedQty: '45' },
  { available: 45.75, allowDecimalQty: true, expectedQty: '45.75' },
  { available: 0, allowDecimalQty: false, expectedQty: '0' },
])('一键全占只填入本仓可合法占用的最大量 %#', async ({ available, allowDecimalQty, expectedQty }) => {
  client.defaults.adapter = (async config => {
    validateRead(config)
    return success(config, { ...preview, items: preview.items.map(item => ({
      ...item, quantity: 46, remainToReserve: 46, allowDecimalQty,
      warehouses: item.warehouses.map(warehouse => ({ ...warehouse, available })),
    })) })
  }) satisfies AxiosAdapter
  await mount()
  await until(() => expect(document.querySelector<HTMLInputElement>('input[type="number"]')).toBeTruthy())
  await act(async () => button('一键全占').click())
  expect(document.querySelector<HTMLInputElement>('input[type="number"]')?.value).toBe(expectedQty)
  expect(button('保存').disabled).toBe(expectedQty === '0')
  expect(document.body.textContent?.includes('本仓暂无可增占量')).toBe(expectedQty === '0')
})

function validateRead(config: Parameters<AxiosAdapter>[0]) { expect(config.method).toBe('get'); expect(config.url).toBe('/sale/7/reserve-preview'); reads.push(String(config.url)) }
function success(config: Parameters<AxiosAdapter>[0], data = preview) { return { status: 200, statusText: 'OK', headers: {}, config, data: { success: true, data } } }

test('预览失败显示真实错误/重试，不冒充空表与0量，不提供可写来源；重试走原GET', async () => {
  let fail = true; holdReads = true
  client.defaults.adapter = (async config => { validateRead(config); return fail ? rejectRead(config) : success(config) }) satisfies AxiosAdapter
  await mount()
  await until(() => expect(pendingReads.size).toBeGreaterThan(0))
  expect(reads).toEqual(['/sale/7/reserve-preview'])
  expect(document.querySelector('[data-reserve-status]')?.textContent).toContain('加载商品与库存信息')
  expect(document.body.textContent?.split('加载商品与库存信息')).toHaveLength(2)
  expect(document.body.textContent).not.toContain('加载失败')
  expect(button('保存').disabled).toBe(true)
  await act(async () => releaseReads())
  await until(() => expect(document.body.textContent).toContain('加载失败'))
  expect(document.body.textContent).toContain('加载失败')
  // 真实 API client 将 ERR_NETWORK 统一为现行员工可读错误。
  expect(document.body.textContent).toContain('无法连接服务器')
  expect(document.body.textContent).not.toContain('暂无商品明细')
  expect(document.body.textContent).not.toContain('0 行')
  expect(document.querySelector('[data-sale-reserve-panel] table')).toBeNull()
  expect(button('保存').disabled).toBe(true)
  fail = false; await act(async () => button('重试').click())
  await until(() => expect(document.querySelector<HTMLInputElement>('input[type="number"]')?.value).toBe('0'))
  expect(reads).toEqual(['/sale/7/reserve-preview', '/sale/7/reserve-preview'])
  expect(document.body.textContent).not.toContain('加载失败')
  await act(async () => button('一键全占').click())
  expect(document.querySelector<HTMLInputElement>('input[type="number"]')?.value).toBe('2')
  expect(button('保存').disabled).toBe(false)
})

test('缓存读取失败封住表格，重试成功后保留原数量/仓库选择并按新来源校验', async () => {
  qc.setQueryData(['sale-reserve-preview', 7], preview)
  let reject!: (e: Error) => void, retry = false
  client.defaults.adapter = (async config => { validateRead(config); if (!retry) return await new Promise((_resolve, fail) => { reject = fail; releasePendingRead = () => fail(new CanceledError('synthetic fixture cleanup')) }); return success(config, { ...preview, items: preview.items.map(i => ({ ...i, warehouses: i.warehouses.map(w => ({ ...w, available: 1 })) })) }) }) satisfies AxiosAdapter
  await mount()
  await act(async () => {
    const qty = document.querySelector<HTMLInputElement>('input[type="number"]')!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(qty, '1.25'); qty.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await chooseWarehouse('第二仓库')
  await act(async () => reject(new AxiosError('本批刷新失败', 'ERR_NETWORK')))
  await until(() => expect(document.body.textContent).toContain('加载失败'))
  expect(document.body.textContent).toContain('加载失败')
  expect(document.querySelector('[data-sale-reserve-panel] table')).toBeNull()
  retry = true; await act(async () => button('重试').click())
  await until(() => expect(document.querySelector<HTMLInputElement>('input[type="number"]')?.value).toBe('1.25'))
  expect(document.querySelector<HTMLInputElement>('input[type="number"]')!.value).toBe('1.25')
  expect(warehouseTrigger().textContent).toContain('第二仓库')
  expect(button('保存').disabled).toBe(true)
  const field = document.querySelector<HTMLInputElement>('input[type="number"]')!
  expect(document.getElementById(field.getAttribute('aria-describedby')!)?.textContent).toBe('本仓最多可占 1 个')
})

test('占库仓库标签关联这一商品行的真实选择控件', async () => {
  client.defaults.adapter = (async config => { validateRead(config); return success(config, { ...preview, credit: { customerId: 1, creditLimit: 100, used: 90, thisOrder: 30, willExceed: true, overAmount: 20 } }) }) satisfies AxiosAdapter
  await mount()
  await until(() => expect(warehouseTrigger().tagName).toBe('BUTTON'))
  const caption = document.querySelector('[data-reserve-credit]')!
  expect(caption.textContent).toContain('额度 ¥100.00，已用 ¥90.00，本单 ¥30.00，超出约 ¥20.00')
  expect(caption.textContent).toContain('超额占库须先取得有效批准；原批准失效时可重新发起')
  expect(caption.querySelector('a')?.getAttribute('href')).toBe('#/credit-overrides')
  expect(document.body.textContent?.split('客户授信将超额')).toHaveLength(2)
  expect(document.body.textContent).not.toContain('核对商品身份，按明细选择发货仓库和本次占库数量')
  expect(warehouseTrigger().getAttribute('aria-label')).toBe('合成商品发货仓库')
})

test('首次正在读取不展示0量/空分配表', async () => {
  client.defaults.adapter = (async config => { validateRead(config); return await new Promise((_resolve, reject) => { releasePendingRead = () => reject(new CanceledError('synthetic fixture cleanup')) }) }) satisfies AxiosAdapter
  await mount()
  expect(document.querySelector('[data-reserve-status]')?.textContent).toContain('加载商品与库存信息')
  expect(document.body.textContent?.split('加载商品与库存信息')).toHaveLength(2)
  expect(document.body.textContent).not.toContain('核对商品身份，按明细选择发货仓库和本次占库数量')
  expect(document.body.textContent).not.toContain('0 行')
  expect(document.querySelector('[data-sale-reserve-panel] table')).toBeNull()
})


test('占库弹窗卸载时等待真实错误链结算后恢复原会话', async () => {
  holdReads = true
  client.defaults.adapter = (async config => { validateRead(config); return rejectRead(config) }) satisfies AxiosAdapter
  let reached = false, released = false, cleaned = false
  let release!: () => void
  const settled = new Promise<void>(resolve => { release = () => { released = true; resolve() } })
  // 保留真实 Axios 错误整形，在本轮请求最终结算前再次暂停。
  const interceptor = client.interceptors.response.use(undefined, async (error: unknown) => {
    expect(error).toBeInstanceOf(ApiClientError)
    expect((error as ApiClientError).code).toBe('NETWORK_ERROR')
    reached = true; await settled; throw error
  })
  let cleanup: Promise<void> | undefined
  try {
    await mount()
    await until(() => expect(pendingReads.size).toBeGreaterThan(0))
    cleanup = cleanupFixture().then(() => { cleaned = true })
    await vi.waitFor(() => expect(reached).toBe(true))
    expect(pendingReads.size).toBe(0); expect(released).toBe(false)
    expect(cleaned).toBe(false); expect(disposed).toBe(false)
    expect(globalThis.fetch).not.toBe(originalFetch)
    release(); await cleanup
    expect(cleaned).toBe(true); expect(pendingReads.size).toBe(0)
    expect(host.isConnected).toBe(false); expect(qc.getQueryCache().getAll()).toEqual([])
    expect(globalThis.fetch).toBe(originalFetch); expect(client.defaults.adapter).toBe(originalAdapter)
    expect(client.defaults.baseURL).toBe(originalBaseURL)
    expect(useAuthStore.getState().user).toEqual(oldAuth.user)
    for (const [key, value] of originalOrigins) expect(localStorage.getItem(key)).toBe(value)
  } finally {
    release()
    try { await cleanup } finally { client.interceptors.response.eject(interceptor) }
  }
})

function warehouseTrigger() {
  return getByRole(document.body, 'combobox', { name: '合成商品发货仓库' }) as HTMLButtonElement
}

async function chooseWarehouse(name: string) {
  await chooseSelectOption(warehouseTrigger(), name)
}

test('查看态切换编辑态后自由输入占用数量，点取消恢复只读', async () => {
  client.defaults.adapter = (async config => {
    if (config.url === '/fulfillment/sale/7') {
      return {
        status: 200, statusText: 'OK', headers: {}, config,
        data: {
          success: true,
          data: {
            type: 'sale', id: 7, canManage: false, owners: [], detectedCount: 0, expectedDate: null, commitments: [], impacts: [], issues: [],
            delivery: {
              shipDate: '2026-12-25', commitments: [], firstDate: null, allDate: null,
              items: [{ id: 17, productId: 27, productCode: 'SYNTHETIC-P', productName: '合成商品', unit: '个', warehouseId: 1, warehouseName: '合成仓库', orderedQty: 2, shippedQty: 0, reservedQty: 0, unreservedQty: 2, stockQty: 10, availableQty: 2, remaining: 2, physical: 2, boundQty: 0, shortage: 0, unknownQuantity: 0, promisedDate: null, processingDays: 1, firstDate: null, allDate: null, delayed: false, state: '有货待占库', sources: [] }],
            },
          },
        },
      }
    }
    validateRead(config)
    return success(config)
  }) satisfies AxiosAdapter
  await act(async () => root.render(
    <MemoryRouter><QueryClientProvider client={qc}>
      <SaleReservePanel orderId={7} shipDate="2026-12-25" onShortage={vi.fn()} />
    </QueryClientProvider></MemoryRouter>,
  ))
  await until(() => expect(document.body.textContent).toContain('10 个'))
  expect(document.querySelector('input[type="number"]')).toBeNull()
  expect(button('编辑占库')).toBeTruthy()
  await act(async () => button('编辑占库').click())
  await until(() => expect(document.querySelector<HTMLInputElement>('input[type="number"]')?.value).toBe('0'))
  await act(async () => button('取消').click())
  expect(document.querySelector('input[type="number"]')).toBeNull()
})

function peerPreview(...reserved: number[]): ReservePreview {
  return {
    ...preview,
    items: reserved.map((reservedQty, n) => ({
      ...preview.items[0], itemId: 17 + n, productId: 27 + n, productName: '合成商品' + (n + 1),
      quantity: 20, reservedQty, remainToReserve: 20 - reservedQty,
      warehouses: preview.items[0].warehouses.map(w => ({ ...w, available: 20 })),
    })),
  }
}
function peerInputs() { return [...host.querySelectorAll<HTMLInputElement>('input[type="number"]')] }
function peerValues() { return peerInputs().map(i => Number(i.value)) }
async function peerType(n: number, target: number) {
  const field = peerInputs()[n]
  expect(field.disabled).toBe(false)
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, String(target))
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
async function peerMount(...values: number[]) {
  client.defaults.adapter = (async config => {
    validateRead(config)
    return success(config, peerPreview(...values))
  }) satisfies AxiosAdapter
  await act(async () => root.render(
    <MemoryRouter><QueryClientProvider client={qc}>
      <SaleReservePanel orderId={7} canRelease canReserve defaultEditing onShortage={vi.fn()} />
    </QueryClientProvider></MemoryRouter>,
  ))
  await until(() => expect(peerValues()).toEqual(values))
}
async function peerRefresh(...values: number[]) {
  await act(async () => { qc.setQueryData(['sale-reserve-preview', 7], peerPreview(...values)) })
}

test.each([10, 3])('同事把未编辑行从 6 改为 %i 后，该行不得生成反向调整', async value => {
  await peerMount(6)
  await peerRefresh(value)
  await until(() => expect(peerValues()).toEqual([value]))
  expect(button('保存').disabled).toBe(true)
  expect(button('核对最新占用')).toBeUndefined()
})

test.each([[8, 10], [3, 2], [10, 7]])('目标 %i 与同事的新占用 %i 冲突时保留草稿，手工核对只重置受影响行', async (target, latest) => {
  await peerMount(6, 6)
  await peerType(0, target)
  await peerType(1, 9)
  await peerRefresh(latest, 6)
  await until(() => expect(button('核对最新占用')).toBeDefined())
  expect(peerValues()).toEqual([target, 9])
  expect(button('保存').disabled).toBe(true)
  expect(button('一键全占').disabled).toBe(true)
  await act(async () => button('核对最新占用').click())
  await until(() => expect(peerValues()).toEqual([latest, 9]))
  expect(button('保存').disabled).toBe(false)
  expect(reads).toEqual(['/sale/7/reserve-preview'])
})

test('同事已达到输入目标，后续刷新跟随最新占用，不再产生隐式释放', async () => {
  await peerMount(6)
  await peerType(0, 8)
  await peerRefresh(8)
  await until(() => expect(button('保存').disabled).toBe(true))
  await peerRefresh(10)
  await until(() => expect(peerValues()).toEqual([10]))
  expect(button('保存').disabled).toBe(true)
})

test('输入整行目标和分仓目标均不能冒充已经占齐', async () => {
  await peerMount(6)
  await peerType(0, 20)
  expect(host.querySelector('tbody')?.textContent).toContain('部分占用')
  expect(host.querySelector('tbody')?.textContent).not.toContain('已占齐')
  expect(host.querySelector('tbody')?.textContent).toContain('目标量')
  await peerType(0, 6)
  await act(async () => button('分仓').click())
  expect(peerValues()).toEqual([6, 14])
  expect(host.querySelector('[data-split-row]')?.textContent).toContain('待保存')
  expect(host.querySelector('tbody')?.textContent).not.toContain('已占齐')
})

test.each([false, true])('整单已满只读履约源，已有释放草稿为 %s 时同事先释放不得转成增占', async dirty => {
  const delivery = (reservedQty: number) => ({
    delivery: { items: [{
      id: 17, productId: 27, productCode: 'SYNTHETIC-P', productName: '合成商品', unit: '个',
      warehouseId: 1, warehouseName: '合成仓库', orderedQty: 20, shippedQty: 0,
      reservedQty, unreservedQty: 20 - reservedQty, stockQty: 40, availableQty: 20, remaining: 20,
      physical: 20, boundQty: 0, shortage: 0, sources: [],
    }] },
  })
  client.defaults.adapter = (async config => {
    reads.push(String(config.url))
    expect(config.method).toBe('get')
    expect(config.url).toBe('/fulfillment/sale/7')
    return { status: 200, statusText: 'OK', headers: {}, config, data: { success: true, data: delivery(20) } }
  }) satisfies AxiosAdapter
  await act(async () => root.render(
    <MemoryRouter><QueryClientProvider client={qc}>
      <SaleReservePanel orderId={7} order={{
        id: 7, orderNo: 'SYNTHETIC-SALE', customerId: 3, customerName: '合成客户',
        warehouseId: 1, warehouseName: '合成仓库', status: 2, statusName: '已占库',
        totalAmount: 200, operatorId: 9, operatorName: '合成员工', createdAt: '', items: [],
      }} canRelease canReserve defaultEditing onShortage={vi.fn()} />
    </QueryClientProvider></MemoryRouter>,
  ))
  await until(() => expect(peerValues()).toEqual([20]))
  if (dirty) await peerType(0, 18)
  await act(async () => { qc.setQueryData(['fulfillment', 'sale', 7], delivery(16)) })
  if (dirty) {
    await until(() => expect(button('核对最新占用')).toBeDefined())
    expect(peerValues()).toEqual([18])
    expect(button('保存').disabled).toBe(true)
    await act(async () => button('核对最新占用').click())
  }
  await until(() => expect(peerValues()).toEqual([16]))
  expect(button('保存').disabled).toBe(true)
  expect(button('一键全占')).toBeUndefined()
  expect(reads).toEqual(['/fulfillment/sale/7'])
})

test('原发货仓已不可选时，仍可改选唯一的可用仓，禁止悄悄替换原行', async () => {
  const item = { ...preview.items[0], warehouses: [preview.items[0].warehouses[1]] }
  client.defaults.adapter = (async config => { validateRead(config); return success(config, { ...preview, items: [item] }) }) satisfies AxiosAdapter
  await mount()
  await until(() => expect(document.body.textContent).toContain('原仓不可用，请另选仓库'))
  expect(warehouseTrigger().textContent).toContain('合成仓库')
  expect(button('保存').disabled).toBe(true)
  expect(button('一键全占').disabled).toBe(true)
  expect(button('分仓')).toBeUndefined()
  await chooseWarehouse('第二仓库')
  expect(warehouseTrigger().textContent).toContain('第二仓库')
  expect(document.body.textContent).not.toContain('原仓不可用')
  expect(button('一键全占').disabled).toBe(false)
  await act(async () => button('一键全占').click())
  expect(document.querySelector<HTMLInputElement>('input[type="number"]')?.value).toBe('2')
  expect(button('保存').disabled).toBe(false)
})

test('原仓不可用且已有预占时不给换仓入口，保留释放操作', async () => {
  const item = { ...preview.items[0], reservedQty: 1, remainToReserve: 1, warehouses: [preview.items[0].warehouses[1]] }
  client.defaults.adapter = (async config => { validateRead(config); return success(config, { ...preview, items: [item] }) }) satisfies AxiosAdapter
  await mount()
  await until(() => expect(document.body.textContent).toContain('原仓不可用，已有预占不能换仓'))
  expect(document.querySelector('button[aria-label="合成商品发货仓库"]:not(:disabled)')).toBeNull()
  expect(document.querySelector<HTMLInputElement>('input[type="number"]')?.value).toBe('1')
})

test('临时离开不重置分仓与其他行草稿，首发冻结只要求核对受影响行', async () => {
  await peerMount(6, 6)
  await act(async () => button('分仓').click())
  await peerType(2, 9)
  expect(peerValues()).toEqual([6, 14, 9])
  const switchPanel = (active: boolean) => act(async () => root.render(
    <MemoryRouter><QueryClientProvider client={qc}>
      <SaleReservePanel orderId={7} canRelease canReserve active={active} defaultEditing onShortage={vi.fn()} />
    </QueryClientProvider></MemoryRouter>,
  ))
  await switchPanel(false)
  await switchPanel(true)
  await until(() => expect(button('保存').disabled).toBe(false))
  expect(peerValues()).toEqual([6, 14, 9])
  await act(async () => { qc.setQueryData(['sale-reserve-preview', 7], { ...peerPreview(6, 6), warehouseChangesLocked: true }) })
  await until(() => expect(button('核对最新占用')).toBeDefined())
  expect(button('保存').disabled).toBe(true)
  await act(async () => button('核对最新占用').click())
  await until(() => expect(peerValues()).toEqual([6, 9]))
  expect(button('保存').disabled).toBe(false)
})
