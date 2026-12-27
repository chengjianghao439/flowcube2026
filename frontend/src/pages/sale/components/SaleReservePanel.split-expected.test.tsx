// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { webcrypto } from 'node:crypto'
import api, { getApiClientBaseURL, setApiClientBaseURL } from '@/api/client'
import { useAuthStore } from '@/store/authStore'
import SaleReservePanel from './SaleReservePanel'

const toasts = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), warning: vi.fn() }))
vi.mock('@/lib/toast', () => ({ toast: toasts }))

let root: Root, host: HTMLDivElement, qc: QueryClient, oldAuth: ReturnType<typeof useAuthStore.getState>
let oldLocks: PropertyDescriptor | undefined
const oldAdapter = api.defaults.adapter, oldEnv = api.defaults.env, oldBase = getApiClientBaseURL()
const calls: Array<{ method: string; path: string; body?: unknown }> = []

const multiWhPreview = {
  orderId: 31,
  warehouseId: 1,
  warehouseName: '一号华南仓',
  items: [
    {
      itemId: 301,
      productId: 501,
      productCode: 'P000501',
      productName: '氮化镓快充头',
      unit: '个',
      quantity: 20,
      reservedQty: 0,
      remainToReserve: 20,
      boundQty: 0,
      boundExpectedDate: null,
      currentWarehouseId: 1,
      currentWarehouseName: '一号华南仓',
      warehouses: [
        {
          warehouseId: 1,
          warehouseName: '一号华南仓',
          quantity: 10,
          reserved: 4,
          expected: 0,
          physicalAvailable: 6,
          expectedAvailable: 0,
          available: 6,
          earliestExpectedDate: null,
          pickableQuantity: 6,
        },
        {
          warehouseId: 2,
          warehouseName: '二号华东仓',
          quantity: 8,
          reserved: 0,
          expected: 30,
          physicalAvailable: 8,
          expectedAvailable: 30,
          available: 38,
          earliestExpectedDate: '2026-12-28',
          pickableQuantity: 8,
        },
      ],
    },
  ],
}

const fulfillmentPayload = {
  delivery: {
    shipDate: '2026-12-25',
    commitments: [],
    firstDate: null,
    allDate: null,
    items: [
      {
        id: 301,
        productId: 501,
        productCode: 'P000501',
        productName: '氮化镓快充头',
        unit: '个',
        warehouseId: 1,
        warehouseName: '一号华南仓',
        orderedQty: 20,
        shippedQty: 0,
        reservedQty: 6,
        unreservedQty: 14,
        stockQty: 10,
        expectedQty: 30,
        physicalAvailable: 6,
        expectedAvailable: 20,
        availableQty: 26,
        earliestExpectedDate: '2026-12-28',
        boundExpectedDate: '2026-12-28',
        remaining: 20,
        physical: 6,
        boundQty: 4,
        shortage: 0,
        unknownQuantity: 0,
        promisedDate: '2026-12-25',
        processingDays: 1,
        firstDate: null,
        allDate: null,
        delayed: false,
        state: '依赖采购',
        sources: [],
      },
    ],
  },
  issues: [],
  canManage: true,
}

let previewOverride: typeof multiWhPreview & { warehouseChangesLocked?: boolean } = multiWhPreview
let freezeOnSubmit = false

const transport = async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = input instanceof Request ? input : new Request(input, init)
  const path = new URL(req.url).pathname
  const text = await req.clone().text()
  calls.push({ method: req.method, path, ...(text ? { body: JSON.parse(text) } : {}) })
  let data: unknown = null
  if (req.method === 'GET' && path === '/api/sale/31/reserve-preview') data = previewOverride
  else if (req.method === 'GET' && path === '/api/fulfillment/sale/31') data = fulfillmentPayload
  else if (req.method === 'POST' && path === '/api/sale/31/reserve') {
    if (freezeOnSubmit) {
      freezeOnSubmit = false
      previewOverride = { ...multiWhPreview, warehouseChangesLocked: true }
      return new Response(JSON.stringify({ success: false, message: '首批已发货', code: 'SALE_ADJUSTMENT_FROZEN_SOURCE_CONFLICT' }),
        { status: 409, headers: { 'Content-Type': 'application/json' } })
    }
    data = null
  }
  else throw new Error(`未登记的请求: ${req.method} ${path}`)
  return new Response(JSON.stringify({ success: true, data }), { status: 200, headers: { 'Content-Type': 'application/json' } })
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.stubGlobal('crypto', webcrypto)
  oldLocks = Object.getOwnPropertyDescriptor(navigator, 'locks')
  Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: async (_n: string, task: () => unknown) => task() } })
  oldAuth = useAuthStore.getState()
  localStorage.clear(); sessionStorage.clear()
  calls.length = 0
  previewOverride = multiWhPreview
  freezeOnSubmit = false
  Object.values(toasts).forEach(fn => fn.mockClear())
  setApiClientBaseURL('http://reserve-split.test/api')
  api.defaults.adapter = 'fetch'
  api.defaults.env = { ...oldEnv, fetch: transport }
  useAuthStore.getState().login('t', null, { id: 1, username: 'admin', realName: '管理员', roleId: 1, roleName: '管理员', permissions: [] })
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } } })
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  qc.clear(); host.remove()
  api.defaults.adapter = oldAdapter; api.defaults.env = oldEnv
  useAuthStore.setState(oldAuth); setApiClientBaseURL(oldBase)
  if (oldLocks) Object.defineProperty(navigator, 'locks', oldLocks)
  else Reflect.deleteProperty(navigator, 'locks')
  vi.restoreAllMocks(); vi.unstubAllGlobals()
  localStorage.clear(); sessionStorage.clear()
})

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  setter.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
  input.dispatchEvent(new Event('change', { bubbles: true }))
}

test('查看态口径统一展示现货总数、采购在途、现货可用与在途可占', async () => {
  await act(async () => root.render(
    <MemoryRouter><QueryClientProvider client={qc}>
      <SaleReservePanel orderId={31} shipDate="2026-12-25" onShortage={vi.fn()} />
    </QueryClientProvider></MemoryRouter>,
  ))
  await vi.waitFor(() => expect(host.textContent).toContain('氮化镓快充头'))
  expect(host.textContent).toContain('采购在途 30')
  expect(host.textContent).toContain('+ 在途可占 20（预计 12-28）')
  expect(host.textContent).toContain('含采购在途 4（预计 12-28）')
})

test('编辑态支持点击+分仓拆出多仓占用，且超出现货但未超可用库存时提示采购在途并正常提交', async () => {
  await act(async () => root.render(
    <MemoryRouter><QueryClientProvider client={qc}>
      <SaleReservePanel orderId={31} shipDate="2026-12-25" defaultEditing onShortage={vi.fn()} />
    </QueryClientProvider></MemoryRouter>,
  ))
  await vi.waitFor(() => expect(host.querySelector('input[type="number"]')).toBeTruthy())

  // 主行一号华南仓可用库存为 6，先输入超过可用库存的 7 → 必须拦截并禁用保存
  const mainInput = host.querySelector<HTMLInputElement>('input[aria-label="氮化镓快充头占用库存数量"]')!
  await act(async () => setInputValue(mainInput, '7'))
  expect(host.textContent).toContain('本仓最多可占 6 个')
  const saveBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === '保存')!
  expect(saveBtn.disabled).toBe(true)

  // 改为合法值 6，再点「分仓」拆出二号华东仓占用剩余 14（现货 8 + 采购在途 6）
  await act(async () => setInputValue(mainInput, '6'))
  const splitBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('分仓'))!
  await act(async () => splitBtn.click())

  const splitInput = host.querySelector<HTMLInputElement>('input[aria-label="氮化镓快充头分仓1占用库存数量"]')!
  expect(splitInput).toBeTruthy()
  expect(splitInput.value).toBe('14')
  // 二号仓现货可用 8 + 在途可占 30，占 14 时提示占现货 8 + 采购在途 6（预计 12-28 · 晚于发货日）
  expect(host.textContent).toContain('占现货 8 + 采购在途 6 个（预计 12-28） · 晚于发货日')
  expect(saveBtn.disabled).toBe(false)

  await act(async () => saveBtn.click())
  await vi.waitFor(() => expect(toasts.success).toHaveBeenCalledWith('库存已占用'))
  expect(calls.find(c => c.method === 'POST')).toEqual({
    method: 'POST',
    path: '/api/sale/31/reserve',
    body: {
      items: [{ id: 301, warehouseId: 1, warehouseName: '一号华南仓', qty: 6 }],
      splits: [{ sourceItemId: 301, warehouseId: 2, warehouseName: '二号华东仓', qty: 14 }],
    },
  })
})

test('冻结成交后禁止分仓和未占行换仓，仍可一键补占原仓', async () => {
  previewOverride = { ...multiWhPreview, warehouseChangesLocked: true }
  await act(async () => root.render(
    <MemoryRouter><QueryClientProvider client={qc}>
      <SaleReservePanel orderId={31} defaultEditing onShortage={vi.fn()} />
    </QueryClientProvider></MemoryRouter>,
  ))
  await vi.waitFor(() => expect(host.querySelector('input[type="number"]')).toBeTruthy())
  expect(host.textContent).toContain('只能按原明细在原仓补占')
  expect(host.textContent).not.toContain('释放后可换仓')
  expect(host.querySelector('[aria-label="氮化镓快充头发货仓库"]')).toBeNull()
  const button = (title: string) => [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === title)
  expect(button('分仓')).toBeUndefined()
  await act(async () => button('一键全占')!.click())
  await act(async () => button('保存')!.click())
  await vi.waitFor(() => expect(toasts.success).toHaveBeenCalledWith('库存已占用'))
  expect(calls.filter(c => c.method === 'POST')).toEqual([{
    method: 'POST', path: '/api/sale/31/reserve',
    body: { items: [{ id: 301, warehouseId: 1, warehouseName: '一号华南仓', qty: 6 }] },
  }])
})

test('编辑时首发冻结，保存明确拒绝后重新读取，旧分仓不能带入原仓补占', async () => {
  freezeOnSubmit = true
  await act(async () => root.render(
    <MemoryRouter><QueryClientProvider client={qc}>
      <SaleReservePanel orderId={31} defaultEditing onShortage={vi.fn()} />
    </QueryClientProvider></MemoryRouter>,
  ))
  const button = (title: string) => [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === title)
  await vi.waitFor(() => expect(button('分仓')).toBeTruthy())
  const mainInput = host.querySelector<HTMLInputElement>('input[aria-label="氮化镓快充头占用库存数量"]')!
  await act(async () => setInputValue(mainInput, '6'))
  await act(async () => button('分仓')!.click())
  expect(host.querySelectorAll('input[type="number"]')).toHaveLength(2)
  await act(async () => button('保存')!.click())
  await vi.waitFor(() => expect(host.textContent).toContain('只能按原明细在原仓补占'))
  await vi.waitFor(() => expect(host.querySelectorAll('input[type="number"]')).toHaveLength(1))
  expect(button('分仓')).toBeUndefined()
  expect(button('保存')?.disabled).toBe(true)
  expect(calls.filter(c => c.method === 'POST')).toHaveLength(1)
  expect(toasts.success).not.toHaveBeenCalled()
  await act(async () => button('一键全占')!.click())
  await act(async () => button('保存')!.click())
  await vi.waitFor(() => expect(toasts.success).toHaveBeenCalledWith('库存已占用'))
  const requests = calls.filter(c => c.method === 'POST')
  expect(requests).toHaveLength(2)
  expect(requests[1].body).toEqual({ items: [{ id: 301, warehouseId: 1, warehouseName: '一号华南仓', qty: 6 }] })
})

test('已有部分预占的原行锁定原仓，但仍可通过+分仓把未占余量分到其他仓库并仅提交splits', async () => {
  previewOverride = {
    ...multiWhPreview,
    items: [
      {
        ...multiWhPreview.items[0],
        reservedQty: 6,
        remainToReserve: 14,
      },
    ],
  }
  await act(async () => root.render(
    <MemoryRouter><QueryClientProvider client={qc}>
      <SaleReservePanel orderId={31} shipDate="2026-12-25" defaultEditing onShortage={vi.fn()} />
    </QueryClientProvider></MemoryRouter>,
  ))
  await vi.waitFor(() => expect(host.textContent).toContain('已有预占，释放后可换仓'))

  const splitBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('分仓'))!
  await act(async () => splitBtn.click())
  const splitInput = host.querySelector<HTMLInputElement>('input[aria-label="氮化镓快充头分仓1占用库存数量"]')!
  expect(splitInput.value).toBe('14')

  const saveBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === '保存')!
  expect(saveBtn.disabled).toBe(false)
  await act(async () => saveBtn.click())
  await vi.waitFor(() => expect(toasts.success).toHaveBeenCalledWith('库存已占用'))
  expect(calls.find(c => c.method === 'POST')).toEqual({
    method: 'POST',
    path: '/api/sale/31/reserve',
    body: {
      splits: [{ sourceItemId: 301, warehouseId: 2, warehouseName: '二号华东仓', qty: 14 }],
    },
  })
})
