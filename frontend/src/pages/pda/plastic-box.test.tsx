// @vitest-environment jsdom
import { webcrypto } from 'node:crypto'
import { act, useEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { AxiosError } from 'axios'
import type { AxiosResponse, InternalAxiosRequestConfig } from 'axios'
import api, { setApiClientBaseURL } from '@/api/client'
import { useAuthStore } from '@/store/authStore'
import { PERMISSIONS } from '@/lib/permission-codes'
import type { User } from '@/types'
import PdaPlasticBoxPage from './plastic-box'
import PdaCaseOpsPage from './case-ops'
import PdaSplitRecoveryPage from './split-recovery'
import PdaWorkbench from './index'
import PdaFillPage from './fill'
vi.mock('@/hooks/useNetworkStatus', () => ({ useNetworkStatus: () => 'online' }))
vi.mock('@/hooks/usePdaTodoCounts', () => ({ usePdaTodoCounts: () => ({ data: {} }) }))
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), warning: vi.fn(), success: vi.fn() } }))
const binding = vi.hoisted(() => ({ warehouse: 8, generation: 0, subscribers: new Set<() => void>() }))
vi.mock('@/lib/pdaDeviceBinding', () => ({
  getDeviceBindingSnapshot: () => binding.generation,
  subscribeDeviceBinding: (fn: () => void) => { binding.subscribers.add(fn); return () => binding.subscribers.delete(fn) },
  getDeviceCredential: () => ({ deviceCode: 'offline-device' }), getDeviceBindingGeneration: () => binding.generation, getPendingWarehouseChoice: () => null, getDeviceSession: () => ({ token: 'offline-ticket', warehouseId: binding.warehouse, warehouseName: '测试仓' }) }))
const scans = new Set<(barcode: string) => void>()
vi.mock('@/components/pda/PdaScanner', () => ({ default: function OfflineScanner({ onScan, disabled, placeholder }: { placeholder: string; onScan: (code: string) => void; disabled?: boolean }) {
  useEffect(() => { scans.add(onScan); return () => { scans.delete(onScan) } }, [onScan])
  return <button title={placeholder} disabled={disabled} onClick={() => onScan('I11')}>测试扫码</button>
} }))
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
let root: Root, host: HTMLDivElement, qc: QueryClient, owner = 78900
let postResult: (() => Promise<unknown>) | null
const originalAdapter = api.defaults.adapter
const requests: InternalAxiosRequestConfig[] = []
const body = { qty: 3, printLabel: true, remark: '原载荷', targetContainerId: 12 }
const key = () => `flowcube_pda_split_v1:${owner}`
const seed = () => localStorage.setItem(key(), JSON.stringify({ version: 1, records: [{ accountId: owner, endpoint: 'https://plastic.invalid/api', sourceContainerId: 11, sourceBarcode: 'I11', productId: 3, warehouseId: 8, remaining: 10, action: 'inventory.container.split.11', requestKey: 'original-key', createdAt: new Date().toISOString(), body }] }))
beforeEach(() => {
 Object.defineProperty(globalThis, 'crypto', { configurable: true, value: webcrypto }); Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: async (_name: string, options: unknown, fn?: (lock: object) => unknown) => (typeof options === 'function' ? options : fn!)({}) } })

  binding.warehouse = 8
  owner++; localStorage.clear(); requests.length = 0; scans.clear(); postResult = null
  setApiClientBaseURL('https://plastic.invalid/api')
  useAuthStore.getState().login('offline', null, { id: owner, roleId: 5, username: 'offline', permissions: [PERMISSIONS.PDA_WAREHOUSE_EXECUTE, PERMISSIONS.INVENTORY_VIEW, PERMISSIONS.INVENTORY_CONTAINER_SPLIT] } as User)
  api.defaults.adapter = async config => {
    requests.push(config); let data: unknown
    if (config.url?.startsWith('/inventory/containers/barcode/')) {
      const box = config.url.endsWith('B12')
      const individual = config.url.endsWith('I13')
      const secondCase = config.url.endsWith('I14')
      data = {
        containerId: box ? 12 : individual ? 13 : secondCase ? 14 : 11,
        barcode: box ? 'B12' : individual ? 'I13' : secondCase ? 'I14' : 'I11',
        individual,
        allowDecimalQty: box,
        containerKind: box ? 'plastic_box' : 'inventory',
        containerStatus: 'stored',
        productId: 3,
        warehouseId: 8,
        warehouseName: '测试仓',
        locationId: secondCase ? 22 : 21,
        locationCode: secondCase ? 'A02-01' : 'A01-01',
        productName: '离线商品',
        productCode: 'P3',
        unit: '盒',
        remainingQty: individual ? 1 : secondCase ? 6 : 10,
      }
    }
    else if (config.url === '/inventory/containers/pending-confirm') data = []
    else if (config.url === '/plastic-boxes/replenish-alerts') data = { lowThreshold: 5, total: 0, emptyCount: 0, lowCount: 0, items: [] }
    else if (config.url === '/inventory/containers/confirm-barcode') {
      const payload = typeof config.data === 'string' ? JSON.parse(config.data) : config.data
      data = { alreadyConfirmed: false, containerId: 301, barcode: payload.barcode, qty: 16, unit: '盒', productId: 3, warehouseId: 8, locationId: 21, locationCode: 'A01-01', stockAfter: 16 }
    }
    else if (config.url?.startsWith('/system/request-status/')) data = { status: 'not_found', data: null }
    else if (config.method === 'post') data = postResult ? await postResult() : { ...body }
    else throw new Error(`禁止未stub网络端点 ${config.url}`)
    return { data: { success: true, data }, status: 200, statusText: 'OK', headers: {}, config }
  }
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } }); host = document.createElement('div'); document.body.append(host); root = createRoot(host)
})
afterEach(() => { act(() => root.unmount()); qc.clear(); host.remove(); api.defaults.adapter = originalAdapter; useAuthStore.getState().logout(); vi.restoreAllMocks() })
const visible = (e: Element) => !e.closest('[hidden]')
async function draw(page = <PdaPlasticBoxPage />) { await act(async () => root.render(<QueryClientProvider client={qc}><MemoryRouter>{page}</MemoryRouter></QueryClientProvider>)) }
async function click(label: string) { const b = [...host.querySelectorAll('button')].find(b => visible(b) && b.textContent?.startsWith(label)); expect(b, label).toBeTruthy(); await act(async () => { b!.click() }) }
async function scan(code: string) { await act(async () => { for (const callback of [...scans]) callback(code); await new Promise(resolve => setTimeout(resolve, 10)) }) }
async function setQty(value: string) { const input = [...host.querySelectorAll<HTMLInputElement>('input[type="number"]')].find(visible)!; await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })) }) }
test('三动作固定方向，返回选择/切换保留实际实例输入；隐藏广播只发当前一次GET', async () => {
  await draw(); expect(scans.size).toBe(0); expect(requests.filter(r => r.url !== '/inventory/containers/pending-confirm' && r.url !== '/plastic-boxes/replenish-alerts')).toHaveLength(0)
  const scannerLabel = () => [...host.querySelectorAll('button')].find(b => visible(b) && b.textContent === '测试扫码')?.title
  await click('盒还原整件')
  expect(scannerLabel()).toBe('扫散件盒码（B）')
  await click('← 返回'); await click('整件拆出散件盒')
  expect(scannerLabel()).toBe('扫整件库存码（I）')
  await scan('B12'); expect(host.querySelector('input[type="number"]')).toBeNull(); expect(host.textContent).toContain('须扫整件库存I码')
  const before = requests.length; await scan('I11'); expect(requests).toHaveLength(before + 1)
  const input = [...host.querySelectorAll<HTMLInputElement>('input[type="number"]')].find(visible)!; await setQty('3')
  const checkbox = [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(visible)!; act(() => checkbox.click())
  await click('← 返回'); expect(host.textContent).toContain('原动作的输入和待确认记录已保留')
  await click('盒还原整件'); await scan('I11'); expect([...host.querySelectorAll('input')].filter(visible)).toHaveLength(0)
  await click('← 返回'); await click('整件拆出散件盒')
  expect([...host.querySelectorAll<HTMLInputElement>('input[type="number"]')].find(visible)).toBe(input); expect(input.value).toBe('3'); expect(checkbox.checked).toBe(false)
  expect(requests.filter(r => r.method === 'post')).toHaveLength(0)
})
test('放入盒保留整件全量与expectedQty；未完成的来源输入切换后仍是同来源', async () => {
  await draw(); await click('整件放入盒'); await scan('I11'); await click('← 返回'); await click('整件放入盒')
  expect(host.textContent).toContain('I11'); await scan('B12'); await click('确认放货')
  await act(async () => { await vi.waitFor(() => expect(requests.some(r => r.method === 'post')).toBe(true)) })
  const submitted = requests.find(r => r.method === 'post')!
  expect(submitted.url).toBe('/plastic-boxes/12/fill'); expect(JSON.parse(submitted.data)).toEqual({ sourceContainerId: 11, expectedSourceQty: 10 })
})
test('扫描一件一码在来源步骤被拒，仍可继续扫描合法整件', async () => {
  await draw(<PdaFillPage />)
  await scan('I13')
  expect(host.textContent).toContain('一件一码不可放入散件盒')
  expect(host.querySelector('[aria-current="step"]')?.textContent).toContain('扫整件来源')
  expect(host.textContent).not.toContain('当前步骤')
  expect(requests.some(r => r.method === 'post')).toBe(false)
  await scan('I11')
  expect(host.querySelector('[aria-current="step"]')?.textContent).toContain('扫目标盒')
})
test('旧fill深链无需外部render即隔离A→B→A后的原来源，不能沿旧输入提交', async () => {
  await draw(<PdaFillPage />); await scan('I11')
  act(() => { setApiClientBaseURL('https://plastic-b.invalid/api'); setApiClientBaseURL('https://plastic.invalid/api') })
  expect([...host.querySelectorAll('p')].filter(visible).map(p => p.textContent).join(' ')).toContain('账号、服务器或权限已变')
  expect([...host.querySelectorAll('button')].filter(visible).some(b => b.textContent === '测试扫码')).toBe(false)
  await scan('B12'); expect(requests.filter(r => r.method === 'post')).toHaveLength(0)
})
test('隐藏的放货实例不消费迟到成功或自动核对；回原实例后原回执继续可见', async () => {
  let resolve!: (data: unknown) => void
  postResult = () => new Promise(r => { resolve = r })
  await draw(); await click('整件放入盒'); await scan('I11'); await scan('B12')
  act(() => [...host.querySelectorAll('button')].find(b => visible(b) && b.textContent === '确认放货')!.click())
  await act(async () => { await new Promise(r => setTimeout(r, 10)) }); await click('← 返回')
  await act(async () => { resolve({ sourceBarcode: 'I11', targetBarcode: 'B12', targetQtyAfter: 10 }); await new Promise(r => setTimeout(r, 10)) })
  expect(requests.filter(r => r.url?.startsWith('/system/request-status/'))).toHaveLength(0)
  expect(host.textContent).not.toContain('已放入 I11'); await click('整件放入盒')
  expect(host.textContent).toContain('I11'); expect(host.textContent).toContain('B12')
  expect(requests.filter(r => r.method === 'post')).toHaveLength(1)
})
test('本人原拆分恢复入口撤写权仍可查；无扫码/普通表单，retry双守当前权限与完整原body', async () => {
  seed(); act(() => useAuthStore.getState().updateUser({ permissions: [] })); await draw(<PdaSplitRecoveryPage />)
  expect(scans.size).toBe(0); expect(host.querySelector('input')).toBeNull(); expect(requests).toHaveLength(0)
  await click('查询原拆分结果'); expect(requests.at(-1)?.headers.get('X-Client')).toBe('pda')
  expect(host.textContent).not.toContain('按原内容重试')
  act(() => useAuthStore.getState().updateUser({ permissions: [PERMISSIONS.PDA_WAREHOUSE_EXECUTE, PERMISSIONS.INVENTORY_CONTAINER_SPLIT] })); await click('查询原拆分结果'); await click('按原内容重试')
  const submitted = requests.find(r => r.method === 'post')!
  expect(submitted.headers.get('X-Request-Key')).toBe('original-key'); expect(JSON.parse(submitted.data)).toEqual(body)
})
test('首页拆分为整件拆合与散件盒两个入口；无SPLIT仅当前账号/原服务器有记录时显示独立核对入口', async () => {
  await draw(<PdaWorkbench />); await click('库内作业')
  const groups = host.querySelector('section[aria-label="按业务分类"]')!
  expect([...groups.querySelectorAll('button')].filter(b => b.textContent?.includes('整件拆合'))).toHaveLength(1)
  expect([...groups.querySelectorAll('button')].filter(b => b.textContent?.includes('散件盒'))).toHaveLength(1)
  expect(host.textContent).not.toContain('散件盒放货')
  seed(); act(() => useAuthStore.getState().updateUser({ permissions: [] })); await draw(<PdaSplitRecoveryPage />); await draw(<PdaWorkbench />)
  expect(host.textContent).toContain('拆分结果待确认'); expect(host.textContent).not.toContain('整件拆合'); expect(host.textContent).not.toContain('散件盒')
  act(() => setApiClientBaseURL('https://other.invalid/api')); expect(host.textContent).not.toContain('拆分结果待确认')
})
test('已持久化的未决拆分可返回工作台，核对入口仍可见且不封锁库存查询', async () => {
  seed()
  await act(async () => root.render(<QueryClientProvider client={qc}><MemoryRouter initialEntries={['/pda/plastic-box']}><Routes><Route path="/pda/plastic-box" element={<PdaPlasticBoxPage />} /><Route path="/pda" element={<PdaWorkbench />} /></Routes></MemoryRouter></QueryClientProvider>))
  await click('← 返回')
  expect([...host.querySelectorAll('button')].some(b => b.textContent?.startsWith('拆分结果待确认'))).toBe(true)
  expect(localStorage.getItem(key())).toBeTruthy(); await click('库内作业')
  expect(host.textContent).toContain('库存查询'); expect(requests.filter(r => r.method === 'post')).toHaveLength(0)
})

test.each([['fill','整件放入盒','https://plastic.invalid/api'],['repack','盒还原整件','https://plastic.invalid/api'],['fill','整件放入盒','/api']])('冷启动按原 %s 作业提供核对入口 %s %s', async (operation, label, apiBase) => {
  setApiClientBaseURL(apiBase)
  const action = `plastic_box.${operation}.12`
  const requestKey = 'cold-fixture'
  localStorage.setItem(`pda_owned_request_v3:${owner}:${requestKey}`,JSON.stringify({
    requestKey,action,requestAction:action,label,createdAt:new Date().toISOString(),
    endpoint:new URL(apiBase, window.location.origin).href,deviceCode:'offline-device',deviceWarehouseId:null,
    metadata:{boxId:12,barcode:'B12',boxBarcode:'B12',sourceContainerId:11,sourceBarcode:'I11',expectedSourceQty:3},
  }))
  await draw()
  const buttons = [...host.querySelectorAll('button')].filter(visible)
  expect(buttons.find(b => b.textContent?.startsWith('整件拆出散件盒'))?.disabled).toBe(true)
  expect(buttons.find(b => b.textContent?.startsWith(label))?.disabled).toBe(false)
  await click(label)
  if (operation === 'repack') {
    await act(async () => { setApiClientBaseURL('https://plastic-b.invalid/api'); setApiClientBaseURL('https://plastic.invalid/api') })
    await vi.waitFor(() => expect([...host.querySelectorAll('button')].find(b => visible(b) && b.textContent === '确认上次结果')).toBeDefined())
  }
  expect(requests.some(r => r.method === 'post')).toBe(false)
})

test('异服的旧拆分回执不会锁住当前服务器的散件盒入口', async () => {
  seed()
  const original = localStorage.getItem(key())
  setApiClientBaseURL('https://plastic-b.invalid/api')
  await draw()
  const button = (label:string) => [...host.querySelectorAll('button')].find(b => visible(b) && b.textContent?.startsWith(label))
  expect(button('整件放入盒')?.disabled).toBe(false)
  await act(async () => setApiClientBaseURL('https://plastic.invalid/api'))
  expect(button('整件放入盒')?.disabled).toBe(true)
  expect(button('整件拆出散件盒')?.disabled).toBe(false)
  expect(localStorage.getItem(key())).toBe(original)
})

test('整件拆成多小箱支持将一大箱等量拆成多个小/中箱 I 码，且整件拆合页不混入散件盒作业', async () => {
  postResult = async () => ({
    sourceContainerId: 11,
    sourceBarcode: 'I11',
    sourceRemainingAfter: 0,
    created: [
      { containerId: 201, barcode: 'I201', qty: 5 },
      { containerId: 202, barcode: 'I202', qty: 5 },
    ],
    productId: 3,
    warehouseId: 8,
    printJobIds: [901, 902],
    noPrinterCount: 0,
    renderFailedCount: 0,
  })
  await draw(<PdaCaseOpsPage />)
  expect(host.textContent).toContain('整件拆合')
  expect(host.textContent).toContain('整件拆成多小箱')
  expect(host.textContent).toContain('多箱合并整件')
  expect(host.textContent).not.toContain('整件放入盒')
  expect(host.textContent).not.toContain('盒还原整件')
  await click('整件拆成多小箱')
  await scan('I11')
  const numInputs = [...host.querySelectorAll<HTMLInputElement>('input[type="number"]')].filter(visible)
  expect(numInputs).toHaveLength(2)
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(numInputs[0], '5')
    numInputs[0].dispatchEvent(new Event('input', { bubbles: true }))
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(numInputs[1], '2')
    numInputs[1].dispatchEvent(new Event('input', { bubbles: true }))
  })
  await click('确认拆箱')
  await act(async () => { await vi.waitFor(() => expect(requests.some(r => r.url === '/inventory/containers/11/split-cases')).toBe(true)) })
  const submitted = requests.find(r => r.url === '/inventory/containers/11/split-cases')!
  expect(JSON.parse(submitted.data)).toEqual({ perBoxQty: 5, boxCount: 2, printLabel: true })
})

test('多箱合并整件支持扫入两个同商品整件 I 码合并并展示新整件条码', async () => {
  postResult = async () => ({
    newContainerId: 301,
    newBarcode: 'I000301',
    totalQty: 16,
    productId: 3,
    warehouseId: 8,
    locationId: 21,
    sources: [
      { containerId: 11, barcode: 'I11', qty: 10 },
      { containerId: 14, barcode: 'I14', qty: 6 },
    ],
    printJobIds: [950],
    noPrinterCount: 0,
    renderFailedCount: 0,
  })
  await draw(<PdaCaseOpsPage />)
  expect(host.textContent).toContain('整件拆合')
  expect(host.textContent).not.toContain('整件放入盒')
  await click('多箱合并整件')
  await scan('I11')
  await scan('I14')
  expect(host.textContent).toContain('16 盒')
  await click('确认合并')
  await act(async () => { await vi.waitFor(() => expect(requests.some(r => r.url === '/inventory/containers/merge-cases')).toBe(true)) })
  const submitted = requests.find(r => r.url === '/inventory/containers/merge-cases')!
  expect(JSON.parse(submitted.data)).toEqual({
    sourceContainerIds: [11, 14],
    locationId: 21,
    printLabel: true,
  })
  expect(host.textContent).toContain('I000301')
  // 扫描已失效旧条码 I11 应直接拦截，不发送 confirm-barcode 请求
  await scan('I11')
  expect(host.textContent).toContain('已失效无法识别')
  expect(requests.some(r => r.url === '/inventory/containers/confirm-barcode')).toBe(false)
  // 扫描刚贴好的新条码 I000301，应调用 confirm-barcode 并展示全部确认完成
  await scan('I000301')
  await act(async () => { await vi.waitFor(() => expect(requests.some(r => r.url === '/inventory/containers/confirm-barcode')).toBe(true)) })
  expect(host.textContent).toContain('全部新条码已扫码确认生效')
})

test('存在空散件盒或低水位散件盒时展示待补提醒并可一键进入补盒作业', async () => {
  const prevAdapter = api.defaults.adapter as (config: InternalAxiosRequestConfig) => Promise<AxiosResponse>
  api.defaults.adapter = async (config) => {
    if (config.url === '/plastic-boxes/replenish-alerts') {
      return {
        data: {
          success: true,
          data: {
            lowThreshold: 5,
            total: 1,
            emptyCount: 1,
            lowCount: 0,
            items: [{
              warehouseId: 8,
              warehouseName: '测试仓',
              productId: 3,
              productCode: 'P3',
              productName: '低水位测试商品',
              articleNumber: null,
              spec: null,
              color: null,
              unit: '盒',
              alertType: 'empty_box',
              looseBoxQty: 0,
              emptyBoxes: [{ containerId: 12, barcode: 'B12', locationCode: 'A01-01' }],
              activeLooseBoxes: [],
              wholeCaseCount: 2,
              wholeCaseTotalQty: 20,
              wholeCaseLocations: ['A02-01'],
            }],
          },
        },
        status: 200,
        statusText: 'OK',
        headers: {},
        config,
      }
    }
    return prevAdapter(config)
  }
  await draw()
  await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
  expect(host.textContent).toContain('待补散件盒提醒（1 项）')
  await click('待补散件盒提醒')
  expect(host.textContent).toContain('低水位测试商品')
  expect(host.textContent).toContain('B12(A01-01)')
  expect(host.textContent).toContain('A02-01')
  await click('整件放入盒')
  expect(host.textContent).toContain('扫整件来源')
})

test('补盒提醒接口报错时显示失败提示与重试，不再静默隐藏入口', async () => {
  let failOnce = true
  const prevAdapter = api.defaults.adapter as (config: InternalAxiosRequestConfig) => Promise<AxiosResponse>
  api.defaults.adapter = async (config) => {
    if (config.url === '/plastic-boxes/replenish-alerts') {
      if (failOnce) {
        failOnce = false
        throw Object.assign(new Error('500 Internal Server Error'), { response: { status: 500, data: { message: '查询失败' } } })
      }
      return {
        data: {
          success: true,
          data: {
            lowThreshold: 5,
            total: 1,
            emptyCount: 0,
            lowCount: 1,
            items: [{
              warehouseId: 8, warehouseName: '测试仓', productId: 3, productCode: 'P3', productName: '补盒重试商品',
              articleNumber: null, spec: null, color: null, unit: '米', alertType: 'low_box', looseBoxQty: 2,
              emptyBoxes: [], activeLooseBoxes: [{ containerId: 12, barcode: 'B12', remainingQty: 2, locationCode: 'A01' }],
              wholeCaseCount: 1, wholeCaseTotalQty: 12, wholeCaseLocations: ['A02'],
            }],
          },
        },
        status: 200, statusText: 'OK', headers: {}, config,
      }
    }
    return prevAdapter(config)
  }
  await draw()
  await act(async () => { await new Promise((r) => setTimeout(r, 15)) })
  expect(host.textContent).toContain('待补散件盒提醒加载失败')
  const retryBtn = [...host.querySelectorAll('button')].find(b => visible(b) && b.textContent === '重试')
  expect(retryBtn).toBeTruthy()
  await act(async () => { retryBtn!.click(); await new Promise((r) => setTimeout(r, 15)) })
  expect(host.textContent).toContain('待补散件盒提醒（1 项）')
})

test('全仓待确认新条码超过首页时显示总数 201，且可直接扫描第 201 个清单外有效新码确认', async () => {
  const prevAdapter = api.defaults.adapter as (config: InternalAxiosRequestConfig) => Promise<AxiosResponse>
  api.defaults.adapter = async (config) => {
    if (config.url === '/inventory/containers/pending-confirm') {
      return {
        data: {
          success: true,
          data: {
            list: [{
              containerId: 501, barcode: 'I000501', containerKind: 'inventory', productId: 3,
              productCode: 'P3', productName: '导轨', unit: '米', qty: 5, warehouseId: 8,
              warehouseName: '测试仓', locationId: 21, locationCode: 'A01', sourceRefType: 'container_split',
              parentBarcode: 'I000100', latestPrintJobId: null, latestPrintStatus: null, createdAt: '2026-12-09T00:00:00Z',
            }],
            total: 201,
            page: 1,
            pageSize: 100,
          },
        },
        status: 200, statusText: 'OK', headers: {}, config,
      }
    }
    return prevAdapter(config)
  }
  await draw()
  await act(async () => { await new Promise((r) => setTimeout(r, 15)) })
  expect(host.textContent).toContain('有 201 个拆合新条码待扫码确认')
  await click('有 201 个拆合新条码待扫码确认')
  expect(host.textContent).toContain('加载更多（已显示 1 / 共 201）')
  await scan('I000103')
  const confirmReq = requests.find(r => r.url === '/inventory/containers/confirm-barcode')
  expect(confirmReq).toBeTruthy()
  expect(JSON.parse(confirmReq!.data)).toEqual({ barcode: 'I000103' })
  expect(host.textContent).toContain('已确认 I000103')
  expect(host.textContent).not.toContain('不在本次待确认的新条码清单中')
})

test('全仓新码重复扫描返回 alreadyConfirmed 时提示此前已确认未新增，且分页打印标明已加载范围与全仓总数', async () => {
  let confirmCalls = 0
  const prevAdapter = api.defaults.adapter as (config: InternalAxiosRequestConfig) => Promise<AxiosResponse>
  api.defaults.adapter = async (config) => {
    if (config.url === '/inventory/containers/pending-confirm') {
      return {
        data: {
          success: true,
          data: {
            list: [{
              containerId: 601, barcode: 'I000601', containerKind: 'inventory', productId: 3,
              productCode: 'P3', productName: '导轨', unit: '米', qty: 1, warehouseId: 8,
              warehouseName: '测试仓', locationId: 21, locationCode: 'A01', sourceRefType: 'container_split',
              parentBarcode: 'I000100', latestPrintJobId: 901, latestPrintStatus: 4, createdAt: '2026-12-09T00:00:00Z',
            }],
            total: 200,
            awaitingPrintTotal: 200,
            page: 1,
            pageSize: 100,
          },
        },
        status: 200, statusText: 'OK', headers: {}, config,
      }
    }
    if (config.url === '/inventory/containers/confirm-barcode') {
      confirmCalls += 1
      const payload = typeof config.data === 'string' ? JSON.parse(config.data) : config.data
      return {
        data: {
          success: true,
          data: {
            alreadyConfirmed: confirmCalls > 1,
            containerId: 602,
            barcode: payload.barcode,
            qty: 1,
            unit: '米',
            productId: 3,
            warehouseId: 8,
            locationId: 21,
            locationCode: 'A01',
            stockAfter: 1,
          },
        },
        status: 200, statusText: 'OK', headers: {}, config,
      }
    }
    return prevAdapter(config)
  }
  await draw()
  await act(async () => { await new Promise((r) => setTimeout(r, 15)) })
  await click('有 200 个拆合新条码待扫码确认')
  expect(host.textContent).toContain('打印已加载的未打新条码（1 张）')
  expect(host.textContent).toContain('全仓待打共 200 张')

  await scan('I000103')
  expect(host.textContent).toContain('已确认 I000103')
  expect(host.textContent).toContain('本次 +1')

  // 本次重复扫同码（本地命中）与跨会话服务端返回 alreadyConfirmed 均提示此前已确认未新增
  await scan('I000103')
  expect(host.textContent).toContain('此前已确认，本次未新增')

  await scan('I000999')
  expect(host.textContent).toContain('条码 I000999 此前已确认，本次未新增')
  expect(host.textContent).toContain('本次 +1')
})

test('全仓待确认扫码后首页补位（首尾 ID 同时变化）仍保留本次 +1 计数与绿色确认提示', async () => {
  let pendingFetches = 0
  const prevAdapter = api.defaults.adapter as (config: InternalAxiosRequestConfig) => Promise<AxiosResponse>
  api.defaults.adapter = async (config) => {
    if (config.url === '/inventory/containers/pending-confirm') {
      pendingFetches += 1
      const item = pendingFetches === 1
        ? {
            containerId: 701, barcode: 'I000701', containerKind: 'inventory', productId: 3,
            productCode: 'P3', productName: '导轨', unit: '米', qty: 1, warehouseId: 8,
            warehouseName: '测试仓', locationId: 21, locationCode: 'A01', sourceRefType: 'container_split',
            parentBarcode: 'I000100', latestPrintJobId: 911, latestPrintStatus: 4, createdAt: '2026-12-09T00:00:00Z',
          }
        : {
            // 模拟扫完 I000701 后第 101 条 I000801 顶进第 1 页，新旧 ID 集合互不为子集
            containerId: 801, barcode: 'I000801', containerKind: 'inventory', productId: 3,
            productCode: 'P3', productName: '导轨', unit: '米', qty: 1, warehouseId: 8,
            warehouseName: '测试仓', locationId: 21, locationCode: 'A01', sourceRefType: 'container_split',
            parentBarcode: 'I000100', latestPrintJobId: 912, latestPrintStatus: 4, createdAt: '2026-12-09T00:01:00Z',
          }
      return {
        data: {
          success: true,
          data: {
            list: [item],
            total: pendingFetches === 1 ? 200 : 199,
            awaitingPrintTotal: pendingFetches === 1 ? 200 : 199,
            page: 1,
            pageSize: 100,
          },
        },
        status: 200, statusText: 'OK', headers: {}, config,
      }
    }
    if (config.url === '/inventory/containers/confirm-barcode') {
      const payload = typeof config.data === 'string' ? JSON.parse(config.data) : config.data
      return {
        data: {
          success: true,
          data: {
            alreadyConfirmed: false,
            containerId: 701,
            barcode: payload.barcode,
            qty: 1,
            unit: '米',
            productId: 3,
            warehouseId: 8,
            locationId: 21,
            locationCode: 'A01',
            stockAfter: 1,
          },
        },
        status: 200, statusText: 'OK', headers: {}, config,
      }
    }
    return prevAdapter(config)
  }
  await draw()
  await act(async () => { await new Promise((r) => setTimeout(r, 15)) })
  await click('有 200 个拆合新条码待扫码确认')
  expect(host.textContent).toContain('I000701')

  await scan('I000701')
  await act(async () => { await new Promise((r) => setTimeout(r, 25)) })
  expect(host.textContent).toContain('I000801')
  expect(host.textContent).toContain('本次 +1 · 剩余 199')
  expect(host.textContent).toContain('已确认 I000701')
})

test('单笔拆箱回执页遇到丢包重扫返回 alreadyConfirmed=true 时计入本批确认，不卡在 1/2', async () => {
  postResult = async () => ({
    sourceContainerId: 11,
    sourceBarcode: 'I11',
    sourceRemainingAfter: 0,
    created: [
      { containerId: 201, barcode: 'I201', qty: 5 },
      { containerId: 202, barcode: 'I202', qty: 5 },
    ],
    productId: 3,
    warehouseId: 8,
    printJobIds: [901, 902],
    noPrinterCount: 0,
    renderFailedCount: 0,
  })
  const prevAdapter = api.defaults.adapter as (config: InternalAxiosRequestConfig) => Promise<AxiosResponse>
  api.defaults.adapter = async (config) => {
    if (config.url === '/inventory/containers/confirm-barcode') {
      const payload = typeof config.data === 'string' ? JSON.parse(config.data) : config.data
      const isAlready = payload.barcode === 'I201'
      return {
        data: {
          success: true,
          data: {
            alreadyConfirmed: isAlready,
            containerId: isAlready ? 201 : 202,
            barcode: payload.barcode,
            qty: 5,
            unit: '盒',
            productId: 3,
            warehouseId: 8,
            locationId: 21,
            locationCode: 'A01-01',
            stockAfter: 10,
          },
        },
        status: 200, statusText: 'OK', headers: {}, config,
      }
    }
    return prevAdapter(config)
  }
  await draw(<PdaCaseOpsPage />)
  await click('整件拆成多小箱')
  await scan('I11')
  const numInputs = [...host.querySelectorAll<HTMLInputElement>('input[type="number"]')].filter(visible)
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(numInputs[0], '5')
    numInputs[0].dispatchEvent(new Event('input', { bubbles: true }))
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(numInputs[1], '2')
    numInputs[1].dispatchEvent(new Event('input', { bubbles: true }))
  })
  await click('确认拆箱')
  await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
  expect(host.textContent).toContain('0 / 2')

  await scan('I201')
  expect(host.textContent).toContain('1 / 2')
  expect(host.textContent).toContain('此前已确认并已生效')

  await scan('I202')
  expect(host.textContent).toContain('2 / 2')
  expect(host.textContent).toContain('全部新条码已扫码确认生效')
  expect([...host.querySelectorAll('button')].some(b => visible(b) && b.textContent?.includes('完成并继续下一笔'))).toBe(true)
})

test('散件盒放货保留来源商品计量单位，不写死“件”', async () => {
  await draw(<PdaFillPage />)
  await scan('I11')
  expect(host.textContent).toContain('10 盒')
  expect(host.textContent).not.toContain('10 件')
  await scan('B12')
  expect(host.textContent).toContain('共 10 盒')
  expect(host.textContent).not.toContain('共 10 件')
})

test('整件拆分和还原按商品选键盘，逐箱清单用下一箱或回车分隔并保留粘贴格式', async () => {
  await draw()
  await click('整件拆出散件盒')
  await scan('I11')
  const find = (suffix: string) => [...host.querySelectorAll<HTMLInputElement>(`input[id$="-${suffix}"]`)].find(visible)!
  expect(find('split-qty').inputMode).toBe('numeric')
  await click('← 返回')
  await click('盒还原整件')
  await scan('B12')
  expect(find('per-box').inputMode).toBe('decimal')
  expect(find('box-count').inputMode).toBe('numeric')
  await click('逐箱清单')
  const list = find('box-list')
  expect(list.inputMode).toBe('decimal')
  const fill = async (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(list, value)
    list.dispatchEvent(new Event('input', { bubbles: true }))
  })
  list.focus()
  await fill('2.5')
  await click('下一箱')
  expect(list.value).toBe('2.5 ')
  expect(document.activeElement).toBe(list)
  await fill('2.5 3，4')
  await act(async () => { list.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
  expect(list.value).toBe('2.5 3，4 ')
  expect(requests.filter(r => r.method === 'post')).toHaveLength(0)
})

test('切仓立即隔离待确认条码、打印任务和旧扫码回调，不能复用原仓缓存', async () => {
  const post = vi.fn()
  const original = api.defaults.adapter as (config: InternalAxiosRequestConfig) => Promise<AxiosResponse>
  api.defaults.adapter = async config => {
    if (config.url === '/inventory/containers/confirm-barcode') post()
    if (config.url !== '/inventory/containers/pending-confirm') return original(config)
    const warehouseId = binding.warehouse
    const list = [{ containerId: 300 + warehouseId, barcode: 'IX' + warehouseId, productId: 3,
      productName: '测试商品', warehouseId, unit: '米', qty: 2, latestPrintJobId: 700 + warehouseId, latestPrintStatus: 4 }]
    return { status: 200, statusText: 'OK', headers: {}, config, data: {
      success: true, data: { list, total: 1, awaitingPrintTotal: 1, page: 1, pageSize: 100 },
    } }
  }
  await draw(<PdaCaseOpsPage />)
  await vi.waitFor(() => expect(host.textContent).toContain('有 1 个拆合新条码'))
  await click('有 1 个拆合新条码')
  expect(host.textContent).toContain('IX8')
  const previous = [...scans]
  expect(previous).toHaveLength(1)
  await act(async () => {
    binding.generation++
    binding.warehouse = 9
    binding.subscribers.forEach(fn => fn())
    previous[0]('IX8')
  })
  expect(post).not.toHaveBeenCalled()
  expect(host.textContent).not.toContain('IX8')
  await vi.waitFor(() => expect(host.textContent).toContain('有 1 个拆合新条码'))
  await click('有 1 个拆合新条码')
  expect(host.textContent).toContain('IX9')
  expect(host.textContent).not.toContain('IX8')
})

const visibleText = (prefix: string) => [...host.querySelectorAll('button')].some(el => visible(el) && el.textContent?.startsWith(prefix))
const pendingBox = (n: number) => ({
  containerId: n, barcode: 'I' + n, productId: 3, productName: '样品', containerKind: 'inventory',
  warehouseId: 8, unit: '米', qty: 2, latestPrintJobId: 1000 + n, latestPrintStatus: 4,
})
const pendingPage = (page = 1, rev = 'A', total = 101) => ({
  page, pageSize: 100, total, awaitingPrintTotal: total, revision: rev.repeat(64),
  list: Array.from({ length: Math.min(100, Math.max(0, total - (page - 1) * 100)) },
    (_, i) => pendingBox((rev === 'C' ? 800 : 500) - i - (page - 1) * 100)),
})

async function openPending(reply: (page: number) => unknown) {
  const seen: number[] = []
  const adapter = api.defaults.adapter as (config: InternalAxiosRequestConfig) => Promise<AxiosResponse>
  api.defaults.adapter = async config => {
    if (config.url !== '/inventory/containers/pending-confirm') return adapter(config)
    const page = config.params.page
    seen.push(page)
    const raw = reply(page)
    if (typeof raw === 'number') {
      const data = { success: false, code: raw === 403 ? 'WAREHOUSE_SCOPE_DENIED' : 'UNAVAILABLE', message: '读取失败' }
      throw new AxiosError('Request failed', 'ERR_BAD_REQUEST', config, undefined, { config, status: raw, statusText: 'Rejected', headers: {}, data })
    }
    return { status: 200, statusText: 'OK', headers: {}, config, data: { success: true, data: raw } }
  }
  await draw(<PdaCaseOpsPage />)
  await flushPending()
  await click('有 ')
  await flushPending()
  return seen
}

async function flushPending() {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 12)) })
}

test.each(['换码', '总数', '待打印', '重复容器', '重复条码', '重复打印', '漏页', '旧版改版'])('续页出现%s时不拼接、不打印旧页，刷新回到首页', async action => {
  let refreshed = false
  const seen = await openPending(page => {
    if (refreshed) return pendingPage(page, 'C', 1)
    const chunk = pendingPage(page)
    if (action === '旧版改版' && page === 1) return { ...chunk, revision: undefined }
    if (page === 1) return chunk
    if (action === '换码') return pendingPage(page, 'B')
    if (action === '总数') return pendingPage(page, 'A', 102)
    if (action === '待打印') return { ...chunk, awaitingPrintTotal: 100 }
    if (action === '重复容器') chunk.list[0].containerId = 500
    if (action === '重复条码') chunk.list[0].barcode = 'i500'
    if (action === '重复打印') chunk.list[0].latestPrintJobId = 1500
    if (action === '漏页') return { ...chunk, page: 3 }
    return chunk
  })
  expect(visibleText('打印已加载')).toBe(true)
  await click('加载更多')
  await flushPending()
  expect(host.textContent).toMatch(/清单已变化|不完整/)
  expect(host.textContent).not.toContain('I400')
  expect(visibleText('打印')).toBe(false)
  expect(visibleText('加载更多')).toBe(false)
  refreshed = true
  await click('刷新清单')
  await flushPending()
  expect(seen).toEqual([1, 2, 1])
  expect(host.textContent).toContain('I800')
  expect(host.textContent).not.toContain('I500')
  expect(visibleText('打印')).toBe(true)
})

test.each(['刷新', '续页'])('%s被拒后清除上一批容器与打印操作，重试失败也不再带出旧仓', async action => {
  let denied = 0
  const seen = await openPending(page => denied || pendingPage(page))
  const original = [...scans]
  expect(original).toHaveLength(1)
  denied = 403
  await click(action === '刷新' ? '刷新' : '加载更多')
  await flushPending()
  expect(host.textContent).toContain('无权')
  expect(host.textContent).not.toContain('I500')
  expect(host.textContent).not.toContain('101 个')
  expect(visibleText('打印')).toBe(false)
  expect(scans.size).toBe(0)
  act(() => { original[0]('I500') })
  expect(requests.some(r => r.method === 'post')).toBe(false)
  denied = 503
  await click('刷新')
  await flushPending()
  expect(host.textContent).not.toContain('I500')
  expect(visibleText('打印')).toBe(false)
  expect(seen.at(-1)).toBe(1)
})

test('临时网络失败保留已读内容，续页和刷新分别重试，刷新失败不能点旧打印任务', async () => {
  let offline = false
  const seen = await openPending(page => offline ? 503 : pendingPage(page))
  offline = true
  await click('加载更多')
  await flushPending()
  expect(host.textContent).toContain('下一页加载失败')
  expect(host.textContent).toContain('I500')
  offline = false
  await click('重试下一页')
  await flushPending()
  expect(host.textContent).toContain('I400')
  expect(seen).toEqual([1, 2, 2])
  offline = true
  await click('刷新')
  await flushPending()
  expect(host.textContent).toContain('刷新失败')
  expect(host.textContent).toContain('I400')
  expect(visibleText('打印')).toBe(false)
  offline = false
  await click('重新刷新')
  await flushPending()
  expect(seen.slice(-2)).toEqual([1, 2])
  expect(visibleText('打印')).toBe(true)
})

test('旧接口达到 200 条提醒上限，不能显示全仓剩余或打印全部', async () => {
  await openPending(() => Array.from({ length: 200 }, (_, i) => pendingBox(700 - i)))
  expect(host.textContent).toContain('仅显示前 200')
  expect(host.textContent).not.toContain('剩余 200')
  expect(visibleText('打印全部')).toBe(false)
  expect(visibleText('打印已加载')).toBe(true)
})

test('最后一个确认后以重新读取的空清单显式收尾，保留本次确认数量', async () => {
  let reads = 0
  const start = api.defaults.adapter as (config: InternalAxiosRequestConfig) => Promise<AxiosResponse>
  api.defaults.adapter = async config => config.url === '/inventory/containers/confirm-barcode'
    ? { status: 200, statusText: 'OK', headers: {}, config, data: {
        success: true, data: { ...pendingBox(500), alreadyConfirmed: false, locationId: null, locationCode: null },
      } } : start(config)
  await openPending(page => ++reads === 1 ? pendingPage(page, 'A', 1) : pendingPage(page, 'B', 0))
  await scan('I500')
  await flushPending()
  expect(reads).toBe(2)
  expect(host.textContent).toContain('本次确认 1 个')
  expect(host.textContent).toContain('当前仓库没有待扫码确认的新条码')
  expect(scans.size).toBe(0)
  expect(visibleText('完成并返回')).toBe(true)
})

test('权限拒绝后遇到后台自动重读失败，不能重新显示旧页或扫码入口', async () => {
  let status = 0
  await openPending(page => status || pendingPage(page, 'A', 1))
  status = 403
  await click('刷新')
  await flushPending()
  expect(host.textContent).toContain('无权')
  status = 503
  await act(async () => { await qc.invalidateQueries({ queryKey: ['pda-pending-confirm-containers'] }) })
  await flushPending()
  expect(host.textContent).not.toContain('I500')
  expect(scans.size).toBe(0)
  expect(visibleText('打印')).toBe(false)
  status = 0
  await click('刷新清单')
  await flushPending()
  expect(host.textContent).toContain('I500')
  expect(scans.size).toBe(1)
})

test('打印入口和码表同页变化时，仅允许操作与当前清单匹配的打印任务', async () => {
  let calls = 0
  const start = api.defaults.adapter as (config: InternalAxiosRequestConfig) => Promise<AxiosResponse>
  api.defaults.adapter = async config => config.url === '/inventory/containers/confirm-barcode'
    ? { status: 200, statusText: 'OK', headers: {}, config, data: {
        success: true, data: { ...pendingBox(500), alreadyConfirmed: false, locationId: null, locationCode: null },
      } } : start(config)
  await openPending(page => pendingPage(page, ++calls < 3 ? 'A' : 'C', 1))
  await scan('I500')
  await flushPending()
  expect(host.textContent).toContain('本次 +1')
  expect(visibleText('打印')).toBe(false)
  await click('刷新')
  await flushPending()
  expect(host.textContent).toContain('I800')
  expect(visibleText('打印')).toBe(true)
})

test.each(['warehouse', 'server'])('拆合入口切换后提示核对并重新扫码，下一次扫描清除提示 %s', async kind => {
  await draw()
  await click('整件拆出散件盒')
  await scan('I11')
  await setQty('3')
  act(() => {
    if (kind === 'warehouse') {
      binding.generation++
      binding.warehouse = 9
      binding.subscribers.forEach(fn => fn())
    } else {
      setApiClientBaseURL('https://plastic-b.invalid/api')
      setApiClientBaseURL('https://plastic.invalid/api')
    }
  })
  const reset = () => [...host.querySelectorAll('[role="status"]')].filter(visible)
    .some(node => node.textContent?.includes('请先核对原作业，再重新扫码'))
  expect(reset()).toBe(true)
  expect(host.textContent).not.toContain('离线商品')
  expect(host.querySelector('input[type="number"]')).toBeNull()
  expect(requests.some(r => r.method === 'post')).toBe(false)
  if (kind === 'warehouse') return
  await scan('I11')
  expect(reset()).toBe(false)
  const number = [...host.querySelectorAll<HTMLInputElement>('input[type="number"]')].find(visible)
  expect(number).toBeDefined()
  expect(number?.value).not.toBe('3')
})
