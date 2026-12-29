// @vitest-environment jsdom
import { waitForReact } from '@/test/waitForReact'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import type { SaleOrder } from '@/types/sale'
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

const creditLock = { customerId: 3, creditLimit: 100, used: 80.0001, thisOrder: 20, overAmount: 0.0001, willExceed: true, originalWarehouseOnly: true }
let creditOnSubmit = false
let previewOverride: typeof multiWhPreview & { credit?: typeof creditLock; warehouseChangesLocked?: boolean; reserveFingerprint?: string; reservationEventId?: number } = multiWhPreview
let capacityConflict = false
let deliveryHeld = 0
let freezeOnSubmit = false
let mixedFailure: 'shortage' | 'refresh-failure' | 'uncertain' | 'peer' | 'release-failure' | 'frozen' | null = null
let failNextRefresh = false
let afterRelease: 'matched' | 'quantity' | 'event' | 'warehouse' | 'credit' | 'unavailable' | undefined

const transport = async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = input instanceof Request ? input : new Request(input, init)
  const path = new URL(req.url).pathname
  const text = await req.clone().text()
  calls.push({ method: req.method, path, ...(text ? { body: JSON.parse(text) } : {}) })
  if (req.method === 'GET' && path === '/api/sale/31/reserve-preview' && failNextRefresh) {
    return new Response(JSON.stringify({ success: false, message: '暂时无法读取' }), { status: 500, headers: { 'Content-Type': 'application/json' } })
  }
  if (capacityConflict && req.method === 'POST') {
    if (path === '/api/sale/31/reserve') {
      return new Response(JSON.stringify({ success: false, message: '占用已变化', code: 'SALE_RESERVATION_PREVIEW_CONFLICT' }),
        { status: 409, headers: { 'Content-Type': 'application/json' } })
    }
    if (path === '/api/sale/31/release') {
      return new Response(JSON.stringify({ success: true, data: null }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
  }
  if (mixedFailure && req.method === 'POST') {
    if (path === '/api/sale/31/release') {
      if (mixedFailure === 'release-failure') {
        return new Response(JSON.stringify({ success: false, message: '释放数量已变化' }),
          { status: 400, headers: { 'Content-Type': 'application/json' } })
      }
      const released = Number(JSON.parse(text).items[0].qty)
      const row = previewOverride.items[0]
      previewOverride = { ...previewOverride, items: [{
        ...row, reservedQty: row.reservedQty - released, remainToReserve: row.remainToReserve + released,
      }] }
      if (afterRelease) {
        previewOverride.reserveFingerprint = 'b'.repeat(64)
        previewOverride.reservationEventId = afterRelease === 'event' ? 11 : 12
        if (afterRelease === 'quantity') {
          previewOverride.items[0].reservedQty++
          previewOverride.items[0].remainToReserve--
        }
        if (afterRelease === 'credit') previewOverride.credit = creditLock
        if (afterRelease === 'warehouse') previewOverride.items[0].currentWarehouseId = 2
        failNextRefresh = afterRelease === 'unavailable'
      }
      return new Response(JSON.stringify({ success: true, data: null }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (path === '/api/sale/31/reserve') {
      const row = previewOverride.items[0]
      if (mixedFailure === 'frozen') {
        previewOverride = { ...previewOverride, warehouseChangesLocked: true }
        return new Response(JSON.stringify({ success: false, message: '首批已发货', code: 'SALE_ADJUSTMENT_FROZEN_SOURCE_CONFLICT' }),
          { status: 409, headers: { 'Content-Type': 'application/json' } })
      }
      const additional = mixedFailure === 'peer' ? 2 : 0
      previewOverride = { ...previewOverride, items: [{
        ...row, reservedQty: row.reservedQty + additional, remainToReserve: row.remainToReserve - additional,
        warehouses: row.warehouses.map(w => w.warehouseId === 2 ? { ...w, available: 8, expectedAvailable: 0, expected: 0 } : w),
      }] }
      failNextRefresh = mixedFailure === 'refresh-failure'
      const uncertain = mixedFailure === 'uncertain'
      mixedFailure = null
      if (uncertain) throw new TypeError('连接中断')
      return new Response(JSON.stringify({ success: false, code: 'STOCK_SHORTAGE', message: '测试缺货', data: { shortages: [] } }),
        { status: 400, headers: { 'Content-Type': 'application/json' } })
    }
  }
  let data: unknown = null
  if (req.method === 'GET' && path === '/api/sale/31/reserve-preview') data = previewOverride
  else if (req.method === 'GET' && path === '/api/fulfillment/sale/31') data = capacityConflict
    ? { delivery: { items: [{ ...fulfillmentPayload.delivery.items[0], reservedQty: deliveryHeld, unreservedQty: 20 - deliveryHeld }] } }
    : fulfillmentPayload
  else if (req.method === 'POST' && path === '/api/sale/31/reserve') {
    if (creditOnSubmit) {
      creditOnSubmit = false
      previewOverride = { ...multiWhPreview, credit: creditLock }
      return new Response(JSON.stringify({
        success: false, message: '批准仅覆盖原始明细', code: 'CREDIT_APPROVAL_INVALID',
        data: { reasonCode: 'WAREHOUSE_CHANGE_NOT_APPROVED' },
      }), { status: 409, headers: { 'Content-Type': 'application/json' } })
    }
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
  capacityConflict = false
  freezeOnSubmit = false
  creditOnSubmit = false
  mixedFailure = null
  failNextRefresh = false
  afterRelease = undefined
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
  await waitForReact(() => expect(host.textContent).toContain('氮化镓快充头'))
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
  await waitForReact(() => expect(host.querySelector('input[type="number"]')).toBeTruthy())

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
  await waitForReact(() => expect(toasts.success).toHaveBeenCalledWith('库存已占用'))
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
  await waitForReact(() => expect(host.querySelector('input[type="number"]')).toBeTruthy())
  expect(host.textContent).toContain('只能按原明细在原仓补占')
  expect(host.textContent).not.toContain('释放后可换仓')
  expect(host.querySelector('[aria-label="氮化镓快充头发货仓库"]')).toBeNull()
  const button = (title: string) => [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === title)
  expect(button('分仓')).toBeUndefined()
  await act(async () => button('一键全占')!.click())
  await act(async () => button('保存')!.click())
  await waitForReact(() => expect(toasts.success).toHaveBeenCalledWith('库存已占用'))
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
  await waitForReact(() => expect(button('分仓')).toBeTruthy())
  const mainInput = host.querySelector<HTMLInputElement>('input[aria-label="氮化镓快充头占用库存数量"]')!
  await act(async () => setInputValue(mainInput, '6'))
  await act(async () => button('分仓')!.click())
  expect(host.querySelectorAll('input[type="number"]')).toHaveLength(2)
  await act(async () => button('保存')!.click())
  await waitForReact(() => expect(host.textContent).toContain('只能按原明细在原仓补占'))
  await waitForReact(() => expect(host.querySelectorAll('input[type="number"]')).toHaveLength(1))
  expect(button('分仓')).toBeUndefined()
  expect(button('保存')?.disabled).toBe(true)
  expect(calls.filter(c => c.method === 'POST')).toHaveLength(1)
  expect(toasts.success).not.toHaveBeenCalled()
  await act(async () => button('一键全占')!.click())
  await act(async () => button('保存')!.click())
  await waitForReact(() => expect(toasts.success).toHaveBeenCalledWith('库存已占用'))
  const requests = calls.filter(c => c.method === 'POST')
  expect(requests).toHaveLength(2)
  expect(requests[1].body).toEqual({ items: [{ id: 301, warehouseId: 1, warehouseName: '一号华南仓', qty: 6 }] })
})

test.each(['shortage', 'refresh-failure', 'uncertain', 'peer', 'release-failure', 'frozen'] as const)('释放和分仓连续办理遇到 %s，避免漏办和重复释放', async mode => {
  const onShortage = vi.fn()
  const protection = vi.fn()
  mixedFailure = mode
  previewOverride = { ...multiWhPreview, items: [{ ...multiWhPreview.items[0], reservedQty: 6, remainToReserve: 14 }] }
  await act(async () => root.render(
    <MemoryRouter><QueryClientProvider client={qc}>
      <SaleReservePanel orderId={31} canRelease canReserve defaultEditing onShortage={onShortage} onProtectionChange={protection} />
    </QueryClientProvider></MemoryRouter>,
  ))
  const btn = (title: string) => [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === title)
  const writes = () => calls.filter(c => c.method === 'POST').map(c => c.path.split('/').pop())
  await waitForReact(() => expect(btn('分仓')).toBeTruthy())
  await act(async () => btn('分仓')!.click())
  const inputs = () => [...host.querySelectorAll<HTMLInputElement>('input[type="number"]')]
  await act(async () => setInputValue(inputs()[0], '3'))
  expect(inputs()[1].value).toBe('14')
  await act(async () => btn('保存')!.click())
  if (mode === 'release-failure') {
    await waitForReact(() => expect(toasts.error).toHaveBeenCalledWith('释放数量已变化'))
    expect(writes()).toEqual(['release'])
    expect(previewOverride.items[0].reservedQty).toBe(6)
    expect(inputs().map(i => i.value)).toEqual(['3', '14'])
    expect(host.textContent).not.toContain('已释放调减')
    expect(onShortage).not.toHaveBeenCalled()
    return
  }
  await waitForReact(() => expect(writes()).toEqual(['release', 'reserve']))
  const latest = mode === 'peer' ? 5 : 3
  await waitForReact(() => expect(previewOverride.items[0].reservedQty).toBe(latest))
  if (mode === 'frozen') {
    await waitForReact(() => expect(host.textContent).toContain('只能按原明细在原仓补占'))
    expect(host.textContent).toContain('已释放调减')
    expect(inputs().map(i => i.value)).toEqual(['3'])
    expect(btn('分仓')).toBeUndefined()
    expect(btn('保存')?.disabled).toBe(true)
    expect(onShortage).not.toHaveBeenCalled()
    return
  }
  if (mode === 'uncertain') {
    await waitForReact(() => expect(host.textContent).toContain('占库结果待确认'))
    expect(onShortage).not.toHaveBeenCalled()
    expect(btn('保存')?.disabled).toBe(true)
    expect(host.textContent).toContain('已释放')
    return
  }
  await waitForReact(() => expect(onShortage).toHaveBeenCalledOnce())
  if (mode === 'refresh-failure') {
    await waitForReact(() => expect(host.textContent).toContain('加载失败'))
    expect(btn('保存')?.disabled).toBe(true)
    expect(inputs()).toHaveLength(0)
    expect(protection).toHaveBeenLastCalledWith(true)
    expect(host.textContent).toContain('未保存')
    failNextRefresh = false
    await act(async () => btn('重试')!.click())
  }
  await waitForReact(() => expect(host.textContent).toContain('已释放'))
  await waitForReact(() => expect(inputs().map(i => i.value)).toEqual([String(latest), '14']))
  expect(btn('保存')?.disabled).toBe(true)
  await act(async () => btn('保存')!.click())
  expect(writes()).toEqual(['release', 'reserve'])
  await act(async () => setInputValue(inputs()[1], '8'))
  expect(btn('保存')?.disabled).toBe(false)
  await act(async () => btn('保存')!.click())
  await waitForReact(() => expect(toasts.success).toHaveBeenCalledWith('库存已占用'))
  expect(writes()).toEqual(['release', 'reserve', 'reserve'])
  await waitForReact(() => expect(protection).toHaveBeenLastCalledWith(false))
  expect(calls.filter(c => c.method === 'POST').at(-1)?.body).toEqual({
    splits: [{ sourceItemId: 301, warehouseId: 2, warehouseName: '二号华东仓', qty: 8 }],
  })
  expect(previewOverride.items[0].reservedQty).toBe(latest)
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
  await waitForReact(() => expect(host.textContent).toContain('已有预占，释放后可换仓'))

  const splitBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('分仓'))!
  await act(async () => splitBtn.click())
  const splitInput = host.querySelector<HTMLInputElement>('input[aria-label="氮化镓快充头分仓1占用库存数量"]')!
  expect(splitInput.value).toBe('14')

  const saveBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === '保存')!
  expect(saveBtn.disabled).toBe(false)
  await act(async () => saveBtn.click())
  await waitForReact(() => expect(toasts.success).toHaveBeenCalledWith('库存已占用'))
  expect(calls.find(c => c.method === 'POST')).toEqual({
    method: 'POST',
    path: '/api/sale/31/reserve',
    body: {
      splits: [{ sourceItemId: 301, warehouseId: 2, warehouseName: '二号华东仓', qty: 14 }],
    },
  })
})

test.each(['matched', 'quantity', 'event', 'warehouse', 'credit', 'unavailable'] as const)(
  '分仓前只接受首步释放对应的最新占用，第二次核对为 %s', async stage => {
    const onShortage = vi.fn()
    mixedFailure = 'shortage'
    afterRelease = stage
    previewOverride = {
      ...multiWhPreview, reserveFingerprint: 'a'.repeat(64), reservationEventId: 11,
      items: [{ ...multiWhPreview.items[0], reservedQty: 6, remainToReserve: 14 }],
    }
    await act(async () => root.render(
      <MemoryRouter><QueryClientProvider client={qc}>
        <SaleReservePanel orderId={31} canRelease canReserve defaultEditing onShortage={onShortage} />
      </QueryClientProvider></MemoryRouter>,
    ))
    const btn = (title: string) => [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === title)
    const writes = () => calls.filter(c => c.method === 'POST')
    await waitForReact(() => expect(btn('分仓')).toBeTruthy())
    await act(async () => btn('分仓')!.click())
    const inputs = () => [...host.querySelectorAll<HTMLInputElement>('input[type="number"]')]
    await act(async () => setInputValue(inputs()[0], '3'))
    await act(async () => btn('保存')!.click())
    await waitForReact(() => expect(host.textContent).toContain('已释放'))
    expect(writes()[0]).toMatchObject({
      path: '/api/sale/31/release',
      body: { expectedReserveFingerprint: 'a'.repeat(64), expectedReservationEventId: 11, items: [{ id: 301, qty: 3 }] },
    })
    if (stage === 'matched') {
      expect(writes()).toHaveLength(2)
      expect(writes()[1]).toMatchObject({
        path: '/api/sale/31/reserve',
        body: { expectedReserveFingerprint: 'b'.repeat(64), expectedReservationEventId: 12,
          splits: [{ sourceItemId: 301, warehouseId: 2, qty: 14 }] },
      })
      expect(onShortage).toHaveBeenCalledOnce()
    } else {
      expect(writes()).toHaveLength(1)
      expect(onShortage).not.toHaveBeenCalled()
      if (stage === 'unavailable') expect(host.textContent).toContain('加载失败')
      else expect(btn('核对最新占用')).toBeTruthy()
    }
    expect(btn('保存')?.disabled).toBe(true)
  },
)

test.each(['normal', 'delivery', 'render'])('同事占满后先对齐详情和履约，再核对释放，刷新顺序 %s', async stage => {
  previewOverride = {
    ...multiWhPreview, reserveFingerprint: 'a'.repeat(64), reservationEventId: 11,
    items: [{ ...multiWhPreview.items[0], reservedQty: 6, remainToReserve: 14 }],
  }
  let reads = 0
  const detailKey = ['sale', 31, 'company', 2, true]
  function Detail({ displayed }: { displayed?: SaleOrder }) {
    const query = useQuery({
      queryKey: detailKey,
      queryFn: async (): Promise<SaleOrder> => {
        const full = ++reads > 1
        return {
          id: 31, orderNo: 'SO-31', customerId: 1, customerName: '合成客户', warehouseId: 1, warehouseName: '一号华南仓',
          status: full ? 2 : 6, statusName: full ? '已占库' : '部分占库', operatorId: 1, operatorName: '合成员工', createdAt: '',
          editFingerprint: (full ? 'b' : 'a').repeat(64), totalAmount: 100,
          items: [{ ...multiWhPreview.items[0], id: 301, reservedQty: full ? 20 : 6, unitPrice: 5, amount: 100 }],
        }
      },
    })
    if (!query.data) return null
    return <SaleReservePanel orderId={31} order={displayed ?? query.data} canRelease canReserve defaultEditing onShortage={vi.fn()} />
  }
  capacityConflict = true
  deliveryHeld = stage === 'delivery' ? 6 : 20
  const render = (displayed?: SaleOrder) => act(async () =>
    root.render(<MemoryRouter><QueryClientProvider client={qc}><Detail displayed={displayed} /></QueryClientProvider></MemoryRouter>))
  await render()
  const btn = (name: string) => [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === name)
  const input = () => host.querySelector<HTMLInputElement>('input[type="number"]')!
  await waitForReact(() => expect(input()?.value).toBe('6'))
  if (stage === 'render') await render(qc.getQueryData<SaleOrder>(detailKey))
  await act(async () => setInputValue(input(), '8'))
  await act(async () => btn('保存')!.click())
  if (stage === 'render') {
    await waitForReact(() => {
      expect(qc.getQueryData<SaleOrder>(detailKey)?.status).toBe(2)
      expect(btn('保存')).toBeDefined()
      expect(btn('核对最新占用')).toBeDefined()
    })
    expect(btn('核对最新占用')?.disabled).toBe(true)
    expect(input().value).toBe('8')
    await render()
  }
  if (stage === 'delivery') {
    await waitForReact(() => expect(host.textContent).toContain('订单与履约的占用明细不一致'))
    expect(btn('保存')?.disabled).toBe(true)
    deliveryHeld = 20
    await act(async () => btn('重新获取')!.click())
  }
  await waitForReact(() => expect(btn('核对最新占用')?.disabled).toBe(false))
  expect(input().value).toBe('8')
  expect(btn('保存')?.disabled).toBe(true)
  expect(calls.filter(c => c.path.endsWith('reserve-preview'))).toHaveLength(1)
  await act(async () => btn('核对最新占用')!.click())
  await waitForReact(() => expect(input().value).toBe('20'))
  expect(calls.filter(c => c.method === 'POST')).toHaveLength(1)
  await act(async () => setInputValue(input(), '16'))
  await waitForReact(() => expect(btn('保存')?.disabled).toBe(false))
  await act(async () => btn('保存')!.click())
  await waitForReact(() => expect(toasts.success).toHaveBeenCalledWith('库存已释放'))
  const writes = calls.filter(c => c.method === 'POST')
  expect(writes).toHaveLength(2)
  expect(writes[1]).toMatchObject({ path: '/api/sale/31/release', body: { expectedReserveFingerprint: 'b'.repeat(64), items: [{ id: 301, qty: 4 }] } })
  expect(writes[1].body).not.toHaveProperty('expectedReservationEventId')
})

test.each([false, true])('超额按原单发货仓占库，拒绝旧分仓后不把数量挪到原仓，保存时才超额=%s', async changed => {
  creditOnSubmit = changed
  if (!changed) previewOverride = { ...multiWhPreview, credit: creditLock }
  await act(async () => root.render(
    <MemoryRouter><QueryClientProvider client={qc}>
      <SaleReservePanel orderId={31} defaultEditing onShortage={vi.fn()} />
    </QueryClientProvider></MemoryRouter>,
  ))
  const button = (name: string) => [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === name)
  const writes = () => calls.filter(c => c.method === 'POST')
  if (changed) {
    await waitForReact(() => expect(button('分仓')).toBeTruthy())
    const main = host.querySelector<HTMLInputElement>('input[aria-label="氮化镓快充头占用库存数量"]')!
    await act(async () => setInputValue(main, '6'))
    await act(async () => button('分仓')!.click())
    expect(button('保存')?.disabled).toBe(false)
    await act(async () => button('保存')!.click())
  }
  await waitForReact(() => expect(host.textContent).toContain('按原明细在原仓占库'))
  expect(host.textContent).toContain('¥0.0001')
  expect(host.textContent).not.toContain('首批已发货')
  expect(button('分仓')).toBeUndefined()
  expect(host.querySelector('[aria-label="氮化镓快充头发货仓库"]')).toBeNull()
  expect(host.querySelectorAll('input[type="number"]')).toHaveLength(1)
  expect(button('保存')?.disabled).toBe(true)
  expect(writes()).toHaveLength(changed ? 1 : 0)
  if (changed) expect(writes()[0].body).toMatchObject({splits:[{sourceItemId:301,warehouseId:2,qty:14}]})
  await act(async () => button('一键全占')!.click())
  await act(async () => button('保存')!.click())
  await waitForReact(() => expect(toasts.success).toHaveBeenCalledWith('库存已占用'))
  expect(writes().at(-1)?.body).toEqual({items:[{id:301,warehouseId:1,warehouseName:'一号华南仓',qty:6}]})
})
