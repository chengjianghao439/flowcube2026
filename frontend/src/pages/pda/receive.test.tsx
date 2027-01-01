// @vitest-environment jsdom
//
// PDA 收货页交互回归（2026-09-14 用户决定：去掉扫码框）。
//
// 背景：来货没有条码、商品资料也不再维护条码，收货页那个「扫描商品条码」框
// 没有任何可匹配的值（只认商品编码 Pxxxxxx / P<商品ID>），现场永远扫不出结果；
// 配套的「未经扫码核对→再点一次」闸门于是变成每次收货都多一次的固定摩擦。
// 因此收货改为：点选商品 → 填箱数 → 点一次「打印并登记」即提交。
//
// 2026-09-16 追加：能否继续收货只看任务状态（< 3），不看「有没有容器在等上架」。
// 后者每收一箱就成立，多商品单收到一半会被误判成已收完而整页锁死。夹具的
// putawayStatus 必须带 key（真实响应有），否则这组回归在单测里永远不会被触发。
import { act } from 'react'
import { webcrypto } from 'node:crypto'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { AxiosAdapter } from 'axios'
import apiClient from '@/api/client'
import Page from './receive'
import { useAuthStore } from '@/store/authStore'
import { PERMISSIONS } from '@/lib/permission-codes'
import type { User } from '@/types'

const api = vi.hoisted(() => ({ task: vi.fn(), receive: vi.fn(), warn: vi.fn() }))

vi.mock('@/api/inbound-tasks', () => ({
  getInboundTaskByIdApi: api.task,
  receiveInboundApi: api.receive,
}))
vi.mock('@/hooks/usePdaFeedback', () => ({
  usePdaFeedback: () => ({ flash: null, ok: vi.fn(), err: vi.fn(), warn: api.warn }),
}))
// 隔离 localStorage 依赖：本测试只关心页面交互，不关心待确认记录的持久化。
vi.mock('@/hooks/usePendingRequests', () => ({
  usePendingRequests: () => ({ records: [], addPending: vi.fn(), claimPending: vi.fn(() => true), removePending: vi.fn() }),
}))

const TASK = {
  id: 7,
  taskNo: 'IN20260914001',
  status: 2,
  statusName: '收货中',
  submittedAt: '2026-09-14T16:12:00',
  warehouseId: 1,
  warehouseName: '主仓',
  supplierName: '某供应商',
  purchaseOrderNo: 'PC20260914001',
  receiptStatus: { key: 'receiving', label: '收货中' },
  printStatus: { key: 'queued', label: '待派发' },
  putawayStatus: { key: 'not_started', label: '未开始' },
  printSummary: { success: 0, queued: 0, printing: 0, failed: 0 },
  putawaySummary: { waitingContainers: 0, storedContainers: 0 },
  items: [
    {
      id: 7,
      productId: 169,
      productCode: 'P111135',
      productName: 'CLIP top BLUMOTION 铰链',
      unit: '个',
      orderedQty: 12,
      receivedQty: 0,
      purchaseOrderNo: 'PC20260914001',
    },
    {
      id: 8,
      productId: 162,
      productCode: 'P111128',
      productName: 'CLIP top BLUMOTION 底座',
      unit: '个',
      orderedQty: 23,
      receivedQty: 0,
      purchaseOrderNo: 'PC20260914001',
    },
  ],
}

let host: HTMLDivElement
let root: Root | null = null
let client: QueryClient | null = null
let previousAdapter: typeof apiClient.defaults.adapter
const unexpectedRequests: string[] = []
const quantityPolicyIds: string[] = []
let allowDecimal = false

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  setter?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

function buttonByText(text: string): HTMLButtonElement {
  const found = [...host.querySelectorAll('button')].find(b => b.textContent?.includes(text))
  if (!found) throw new Error(`未找到按钮：${text}`)
  return found as HTMLButtonElement
}

async function mountPage(task: Record<string, unknown> = TASK) {
  api.task.mockResolvedValue(task)
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  client = qc
  await act(async () => {
    root!.render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/receive/7']}>
          <Routes><Route path="/receive/:id" element={<Page />} /></Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    )
  })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
}

beforeEach(() => {
 Object.defineProperty(globalThis, 'crypto', { configurable: true, value: webcrypto })

  Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: async (_name: string, options: unknown, fn?: (lock: object) => unknown) => (typeof options === 'function' ? options : fn!)({}) } })
  useAuthStore.getState().login('synthetic', null, { id: 1, roleId: 1, permissions: Object.values(PERMISSIONS) } as User)

  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  api.task.mockReset()
  api.receive.mockReset()
  api.warn.mockReset()
  api.receive.mockResolvedValue({ containers: [{ containerId: 108, barcode: 'I000108', qty: 4, status: 4 }], printJobIds: [198], noPrinterCount: 0 })
  root = null
  client = null
  previousAdapter = apiClient.defaults.adapter
  unexpectedRequests.length = 0
  quantityPolicyIds.length = 0
  allowDecimal = false
  // 保留真实数量策略 hook/API，仅为本夹具的商品返回数量策略。
  apiClient.defaults.adapter = (async config => {
    const ids = config.params?.ids
    if (config.method !== 'get' || config.url !== '/products/qty-policies'
      || typeof ids !== 'string' || !['169', '162'].includes(ids) || Object.keys(config.params ?? {}).length !== 1) {
      const request = `${config.method} ${config.url} ${JSON.stringify(config.params)}`
      unexpectedRequests.push(request)
      throw new Error(`未声明的离线请求：${request}`)
    }
    quantityPolicyIds.push(ids)
    return {
      status: 200, statusText: 'OK', headers: {}, config,
      data: { success: true, data: [{ id: Number(ids), allowDecimal }] },
    }
  }) satisfies AxiosAdapter
})

afterEach(async () => {
  try { if (root) await act(async () => { root!.unmount() }) }
  finally { client?.clear(); host?.remove(); apiClient.defaults.adapter = previousAdapter }
  expect(unexpectedRequests).toEqual([])
})

test('收货页底栏聚焦提交收货登记，不再展示冗余商品扫码框', async () => {
  await mountPage()
  expect(host.textContent).not.toContain('扫商品条码/货号快速切换并核对')
  expect(buttonByText('请先填写本箱数量').disabled).toBe(true)
})

test('只有一个待收商品时直接显示完整录入卡，不重复要求选商品', async () => {
  await mountPage({ ...TASK, items: [TASK.items[0]] })
  expect(host.textContent?.match(/P111135/g)).toHaveLength(1)
  expect(host.textContent).toContain('采购单 PC20260914001')
  expect(host.textContent).toContain('待收数量')
  expect(host.querySelector('input[aria-label="箱 1 数量"]')).not.toBeNull()
  expect(buttonByText('请先填写本箱数量').disabled).toBe(true)
})

test('键盘挤压收货视口时跟随当前输入框，失焦后不抢回滚动位置', async () => {
  await mountPage()
  const input = host.querySelector<HTMLInputElement>('input[aria-label="箱 1 数量"]')!
  const reveal = vi.fn()
  input.scrollIntoView = reveal
  input.focus()
  await act(async () => setInputValue(input, '2'))
  reveal.mockClear()
  window.dispatchEvent(new Event('resize'))
  expect(reveal).toHaveBeenCalledWith(expect.objectContaining({ block: 'nearest' }))
  input.blur()
  window.dispatchEvent(new Event('resize'))
  expect(reveal).toHaveBeenCalledTimes(1)
  expect(input.value).toBe('2')
  expect(api.receive).not.toHaveBeenCalled()
})

test('查看岗可以看商品进度，但不能填写箱数或试算收货', async () => {
  useAuthStore.getState().login('synthetic', null, { id: 2, roleId: 5, permissions: ['pda.warehouse.execute', 'inbound.order.view'] } as User)
  await mountPage()
  expect(host.textContent).toContain('只读')
  await act(async () => buttonByText('P111128').click())
  expect(host.textContent).toContain('P111128')
  expect(host.querySelector('input')).toBeNull()
  expect(host.textContent).not.toMatch(/一箱收完|等量批量|提交后剩余|确认收货登记/)
  expect(api.receive).not.toHaveBeenCalled()
})

test('有效数量预告提交总量，存在空箱或者非法数量不能登记', async () => {
  await mountPage()
  const input = host.querySelector<HTMLInputElement>('input[aria-label="箱 1 数量"]')!
  await act(async () => setInputValue(input, '2'))
  expect(buttonByText('确认收货登记 2 个').disabled).toBe(false)
  await act(async () => buttonByText('增加一箱').click())
  expect(buttonByText('请填写或删除空箱').disabled).toBe(true)
  await act(async () => setInputValue(input, '1.234'))
  expect(input.value).toBe('2')
  await act(async () => setInputValue(input, '0'))
  expect(buttonByText('请检查箱 1 数量').disabled).toBe(true)
  expect(api.receive).not.toHaveBeenCalled()
})

test('点选商品后点一次「确认收货登记」即提交，并展示手动打印标签按钮（不自动出纸）', async () => {
  const releasedBodies: unknown[] = []
  const origAdapter = apiClient.defaults.adapter
  apiClient.defaults.adapter = (async (config) => {
    if (String(config.url || '').includes('/print-jobs/release')) {
      releasedBodies.push(typeof config.data === 'string' ? JSON.parse(config.data) : config.data)
      return {
        data: { success: true, data: { releasedIds: [198], alreadyQueuedIds: [], failedIds: [], voidedIds: [], noPrinterCount: 0, renderFailedCount: 0 } },
        status: 200, statusText: 'OK', headers: {}, config,
      }
    }
    return (origAdapter as AxiosAdapter)(config)
  }) as AxiosAdapter

  await mountPage()
  const input = host.querySelector<HTMLInputElement>('input[aria-label="箱 1 数量"]')
  expect(input, '应有箱数输入框').toBeTruthy()
  expect(quantityPolicyIds, '实际数量策略 API 已读取当前商品').toContain('169')
  await act(async () => { setInputValue(input!, '4') })

  await act(async () => { buttonByText('确认收货登记').click() })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })

  expect(api.receive).toHaveBeenCalledTimes(1)
  const [taskId, payload] = api.receive.mock.calls[0]
  expect(taskId).toBe(7)
  expect(payload.productId).toBe(169)
  expect(payload.packages).toEqual([{ qty: 4 }])
  expect(payload.scannedBarcode).toBeUndefined()
  expect(releasedBodies).toHaveLength(0)

  // 点击手动打印按钮后才真正释放打印任务
  await act(async () => { buttonByText('打印收货标签（1 张）').click() })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
  expect(releasedBodies).toEqual([{ jobIds: [198] }])
  expect(host.textContent).toContain('已提交 1 张标签打印，请确认出纸')
  const processed = buttonByText('已处理（1 张）')
  expect(processed.disabled).toBe(true)
  await act(async () => { processed.click() })
  expect(releasedBodies).toEqual([{ jobIds: [198] }])
})

test('应收 1 件填 2 件时直接拦截超收，禁用提交且不弹出超收确认框', async () => {
  await mountPage({ ...TASK, items: [{ ...TASK.items[0], orderedQty: 1, unit: '件' }] })
  const input = host.querySelector<HTMLInputElement>('input[aria-label="箱 1 数量"]')!
  await act(async () => setInputValue(input, '2'))
  const summary = [...host.querySelectorAll('span')].find(span => span.textContent === '超出剩余')
  expect(summary?.parentElement?.textContent ?? '').toMatch(/^超出剩余\s*1 件$/)
  expect(host.textContent).toContain('系统不允许超收')
  const submitBtn = buttonByText('已超出剩余应收')
  expect(submitBtn.disabled).toBe(true)

  await act(async () => { submitBtn.click() })
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(api.receive).not.toHaveBeenCalled()
})

test('小数数量恰好收满时显示剩余 0，不显示超收', async () => {
  allowDecimal = true
  await mountPage({ ...TASK, items: [{ ...TASK.items[0], orderedQty: 1.2, receivedQty: 1 }] })
  const input = host.querySelector<HTMLInputElement>('input[aria-label="箱 1 数量"]')!
  await act(async () => setInputValue(input, '0.2'))
  const summary = [...host.querySelectorAll('span')].find(span => span.textContent === '提交后剩余')
  expect(summary?.parentElement?.textContent).toMatch(/^提交后剩余\s*0$/)
  expect(host.textContent).not.toContain('超收')
})

test('收货回执分别说明无可用打印机与打印准备失败，收货继续成功', async () => {
  api.receive.mockResolvedValue({ containers: [{ containerId: 108 }], printJobIds: [], noPrinterCount: 1, printFailedCount: 1 })
  await mountPage()
  const input = host.querySelector<HTMLInputElement>('input[aria-label="箱 1 数量"]')!
  await act(async () => setInputValue(input, '4'))
  await act(async () => buttonByText('确认收货登记').click())
  await vi.waitFor(async () => {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(api.warn).toHaveBeenCalledWith('1 个条码无可用打印机，1 个条码打印准备失败，请到「打印记录」补打')
  })
  expect(api.receive).toHaveBeenCalledOnce()
})

test('一个商品收完后自动切到下一个未收完的商品', async () => {
  await mountPage()
  // 第一个商品（169）本次整单收完
  const first = host.querySelector<HTMLInputElement>('input[aria-label="箱 1 数量"]')!
  await act(async () => { setInputValue(first, '12') })
  await act(async () => { buttonByText('确认收货登记').click() })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
  expect(api.receive.mock.calls[0][1].productId).toBe(169)

  // 不应停在"请点选商品"的空态：直接填数再提交，应落到下一个商品 162
  const nextInput = host.querySelector<HTMLInputElement>('input[aria-label="箱 1 数量"]')
  expect(nextInput, '收完后应已切到下一个商品的编辑区').toBeTruthy()
  await act(async () => { setInputValue(nextInput!, '23') })
  await act(async () => { buttonByText('确认收货登记').click() })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })

  expect(api.receive).toHaveBeenCalledTimes(2)
  expect(api.receive.mock.calls[1][1].productId).toBe(162)
})

test('部分收货（已有待上架容器）仍能继续收剩下的商品', async () => {
  // 生产 IN20260914001 的真实中间态：第一项 12 件已收满并生成 1 个待上架容器，
  // 任务状态仍是 2 收货中，第二项 23 件一件没收。
  await mountPage({
    ...TASK,
    putawayStatus: { key: 'waiting', label: '待上架' },
    putawaySummary: { waitingContainers: 1, storedContainers: 0 },
    items: [
      { ...TASK.items[0], receivedQty: 12 },
      { ...TASK.items[1], receivedQty: 0 },
    ],
  })

  expect(host.textContent, '有待上架容器不等于整单收完').not.toContain('本单已全部收货')
  expect(host.textContent).toContain('待收商品')

  // 已收满的 169 不可再选，页面应停在还没收的 162 上并且能提交
  expect(host.textContent).toContain('CLIP top BLUMOTION 底座')
  const input = host.querySelector<HTMLInputElement>('input[aria-label="箱 1 数量"]')
  expect(input, '第二个商品应可继续收货').toBeTruthy()
  await act(async () => { setInputValue(input!, '23') })
  await act(async () => { buttonByText('确认收货登记').click() })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })

  expect(api.receive).toHaveBeenCalledTimes(1)
  expect(api.receive.mock.calls[0][1].productId).toBe(162)
})

test('只读收货岗可查看待上架进度和待打印数量，不引导扫码或启动打印', async () => {
  useAuthStore.getState().login('synthetic', null, { id: 2, roleId: 5, permissions: ['pda.warehouse.execute', 'inbound.order.view'] } as User)
  await mountPage({ ...TASK, status: 3, awaitingPrintJobIds: [123] })
  expect(host.textContent).toContain('1 张收货标签待打印')
  expect(host.textContent).toContain('查看上架进度')
  expect(host.textContent).not.toMatch(/请先点击|打印收货标签|扫码上架/)
})

test('任务推进到待上架后才收起收货界面，给出去上架入口', async () => {
  await mountPage({
    ...TASK,
    status: 3,
    statusName: '待上架',
    receiptStatus: { key: 'printed_waiting_putaway', label: '待上架' },
    putawayStatus: { key: 'waiting', label: '待上架' },
    putawaySummary: { waitingContainers: 2, storedContainers: 0 },
    items: [
      { ...TASK.items[0], receivedQty: 12 },
      { ...TASK.items[1], receivedQty: 23 },
    ],
  })

  expect(host.textContent).toContain('本单已全部收货')
  expect(buttonByText('扫码上架'), '应给出上架入口').toBeTruthy()
  expect(host.querySelector('input[type="number"]'), '已进入上架阶段不应再渲染收货录入').toBeNull()
})

test.each([false, true])('批量与逐箱数量按小数开关选择键盘，回车移焦且不提交（%s）', async decimal => {
  allowDecimal = decimal
  await mountPage()
  await act(async () => buttonByText('等量批量').click())
  const field = (name: string) => host.querySelector<HTMLInputElement>(`input[aria-label="${name}"]`)!
  const enter = (el: HTMLInputElement) => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  const count = field('快捷批量箱数')
  const perBox = field('快捷每箱件数')
  expect(count.inputMode).toBe('numeric')
  expect(count.getAttribute('enterkeyhint')).toBe('next')
  expect(perBox.inputMode).toBe(decimal ? 'decimal' : 'numeric')
  enter(count)
  expect(document.activeElement).not.toBe(perBox)
  count.focus()
  count.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true }))
  expect(document.activeElement).toBe(count)
  enter(count)
  expect(document.activeElement).toBe(perBox)
  enter(perBox)
  expect(document.activeElement).not.toBe(perBox)
  await act(async () => buttonByText('增加一箱').click())
  const first = field('箱 1 数量')
  first.focus()
  enter(first)
  expect(document.activeElement).toBe(field('箱 2 数量'))
  expect(api.receive).not.toHaveBeenCalled()
})

test('多商品默认先看逐箱输入，切换列表不丢草稿，上架与刷新分行', async () => {
  await mountPage({ ...TASK, putawaySummary: { waitingContainers: 1, storedContainers: 0 } })
  const swap = buttonByText('换商品')
  expect(swap.getAttribute('aria-expanded')).toBe('false')
  expect(host.querySelector('input[aria-label="快捷批量箱数"]')).toBeNull()
  expect(buttonByText('去上架').closest('header')).toBeNull()
  const input = host.querySelector<HTMLInputElement>('input[aria-label="箱 1 数量"]')!
  await act(async () => setInputValue(input, '2'))
  await act(async () => swap.click())
  expect(swap.getAttribute('aria-expanded')).toBe('true')
  await act(async () => buttonByText('P111135').click())
  expect(input.value).toBe('2')
  await act(async () => swap.click())
  await act(async () => buttonByText('P111128').click())
  expect(swap.getAttribute('aria-expanded')).toBe('false')
  expect(host.textContent).toContain('P111128')
  expect(api.receive).not.toHaveBeenCalled()
})
