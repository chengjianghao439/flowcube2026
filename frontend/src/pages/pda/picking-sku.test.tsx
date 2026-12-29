// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import Page from './picking-sku'
import type { PdaSkuPickDetail } from '@/api/warehouse-tasks'

const api = vi.hoisted(() => ({
  detail: vi.fn(),
  start: vi.fn(),
  ready: vi.fn(),
  reportShortage: vi.fn(),
  feedback: vi.fn(),
  container: vi.fn(),
  submitScan: vi.fn(),
  logError: vi.fn(),
  ok: vi.fn(),
  err: vi.fn(),
  warn: vi.fn(),
}))

vi.mock('@/api/warehouse-tasks', () => ({
  getMySkuPickDetailApi: api.detail,
  startPickingApi: api.start,
  readyToShipApi: api.ready,
  reportTaskShortageApi: api.reportShortage,
}))
vi.mock('@/api/inventory', () => ({ getContainerByBarcodeApi: api.container }))
vi.mock('@/hooks/useOfflineScan', () => ({
  useOfflineScan: () => ({ submitScan: api.submitScan, logError: api.logError, logUndo: vi.fn() }),
}))
vi.mock('@/hooks/usePdaFeedback', () => ({
  usePdaFeedback: () => ({ flash: api.feedback() ?? null, ok: api.ok, err: api.err, warn: api.warn }),
}))
vi.mock('@/hooks/useCriticalPdaAction', () => ({
  useCriticalPdaAction: () => ({
    run: async (execute: (key: string) => Promise<unknown>) => ({ kind: 'success', data: await execute('sku-stable-key') }),
    submitBlocked: false,
    phase: 'idle',
    phaseMessage: null,
    lastErrorMessage: null,
    blockedReason: null,
    pendingRecord: null,
    confirmPending: vi.fn(),
    clearPending: vi.fn(),
    clearError: vi.fn(),
  }),
}))

const DETAIL: PdaSkuPickDetail = {
  productId: 1001,
  productCode: 'P000001',
  productName: '304不锈钢内六角螺栓',
  articleNumber: 'WJ-M830',
  spec: 'M8×30mm',
  color: '本色',
  unit: '盒',
  totalRequired: 20,
  totalPicked: 0,
  totalRemaining: 20,
  lines: [
    {
      taskId: 1,
      itemId: 101,
      taskNo: 'WT20261208001',
      taskType: 'sale_out',
      status: 2,
      statusName: '拣货中',
      priority: 2,
      saleOrderNo: 'SL20261208002',
      customerName: '杭州智联工贸有限公司',
      warehouseId: 1,
      warehouseName: '预览主仓',
      requiredQty: 10,
      pickedQty: 0,
      remaining: 10,
      allowDecimalQty: true,
      shortagePending: false,
      taskTotalRequired: 20,
      taskTotalPicked: 0,
      suggestions: [{
        containerId: 901,
        barcode: 'I000001',
        remainingQty: 6,
        locationCode: 'A01-01-0101',
        containerKind: 'inventory',
        locked: false,
      }],
      locationSummaries: [{
        locationCode: 'A01-01-0101',
        recommended: true,
        plasticBoxCount: 1,
        plasticBoxQty: 8,
        wholeCaseCount: 2,
        wholeCaseQty: 40,
        wholeCaseGroups: [{ qtyPerCase: 20, caseCount: 2, fitForPick: true }],
      }],
      blockedByTasks: [],
    },
    {
      taskId: 2,
      itemId: 102,
      taskNo: 'WT20261208002',
      taskType: 'sale_out',
      status: 2,
      statusName: '拣货中',
      priority: 2,
      saleOrderNo: 'SL20261208003',
      customerName: '苏州宏达机电贸易行',
      warehouseId: 1,
      warehouseName: '预览主仓',
      requiredQty: 10,
      pickedQty: 0,
      remaining: 10,
      allowDecimalQty: true,
      shortagePending: false,
      taskTotalRequired: 10,
      taskTotalPicked: 0,
      suggestions: [{
        containerId: 902,
        barcode: 'I000002',
        remainingQty: 10,
        locationCode: 'A01-01-0102',
        containerKind: 'inventory',
        locked: false,
      }],
      blockedByTasks: [],
    },
  ],
}

function CurrentRoute() {
  return <p>当前路径：{useLocation().pathname}</p>
}

let host: HTMLDivElement
let root: Root | null = null
let qc: QueryClient

async function settle(ms = 10, rounds = 3) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, ms)) })
  }
}

function buttonByText(text: string): HTMLButtonElement {
  const found = [...host.querySelectorAll('button')].find(b => b.textContent?.includes(text))
  if (!found) throw new Error(`未找到按钮：${text}`)
  return found as HTMLButtonElement
}

async function gunScan(code: string) {
  await act(async () => {
    for (const key of [...code, 'Enter']) {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
    }
  })
  await settle()
}

async function mount(initial = '/pda/picking/sku/1001') {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => {
    root!.render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={[initial]}>
          <Routes>
            <Route path="/pda/picking" element={<CurrentRoute />} />
            <Route path="/pda/picking/sku/:productId" element={<Page />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    )
  })
  await settle(20)
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.resetAllMocks()
  api.detail.mockResolvedValue(DETAIL)
  api.start.mockResolvedValue(null)
  api.ready.mockResolvedValue({ taskId: 2, status: 3 })
  api.submitScan.mockResolvedValue({ id: 1 })
})

afterEach(async () => {
  await act(async () => { root?.unmount(); qc?.clear() })
  host?.remove()
  root = null
})

test('展示按商品聚合的待拣订单明细，常驻显示取货位置、散件盒数量与整件数量（无散件盒时隐藏）', async () => {
  await mount()
  expect(host.textContent).toContain('P000001')
  expect(host.textContent).toContain('304不锈钢内六角螺栓')
  expect(host.textContent).toContain('待拣订单明细')
  expect(host.textContent).toContain('SL20261208002')
  expect(host.textContent).toContain('SL20261208003')
  expect(host.textContent).toContain('当前扫入：SL20261208002')
  // 常驻显示取货位置、散件盒数量与整件数量（无需点击展开）
  expect(host.textContent).toContain('取货位置')
  expect(host.textContent).toContain('A01-01-0101')
  expect(host.textContent).toContain('散件盒数量')
  expect(host.textContent).toContain('8盒')
  expect(host.textContent).toContain('整件数量')
  expect(host.textContent).toContain('2箱×20盒')

  // 切换到无散件盒的订单行时，散件盒数量默认不显示
  await act(async () => { buttonByText('SL20261208003').click() })
  expect(host.textContent).toContain('A01-01-0102')
  expect(host.textContent).toContain('1箱×10盒')
  expect(host.textContent).not.toContain('散件盒数量')
})

test('没有销售单号时，订单行只显示一次任务号，保留客户与仓库', async () => {
  const line = { ...DETAIL.lines[0], saleOrderNo: null }
  api.detail.mockResolvedValue({ ...DETAIL, lines: [line] })
  await mount()
  const row = buttonByText(line.taskNo)
  expect(row.textContent?.split(line.taskNo)).toHaveLength(2)
  expect(row.textContent).toContain(line.customerName)
  expect(row.textContent).toContain(line.warehouseName)
})

test('待拣订单在扣除扫码栏的独立区域内滚动，键盘浏览不改当前扫入订单', async () => {
  await mount()
  const target = buttonByText('SL20261208003')
  const pane = target.closest('[role="region"][aria-label="取货信息和待拣订单"]')
  expect(pane?.classList.contains('overflow-y-auto')).toBe(true)
  expect(pane?.classList.contains('min-h-0')).toBe(true)
  expect(pane?.parentElement?.classList.contains('pda-h-viewport')).toBe(true)
  expect(pane?.textContent).not.toContain('当前扫入')
  await act(async () => target.focus())
  expect(document.activeElement).toBe(target)
  expect(target.getAttribute('aria-pressed')).toBe('false')
  expect(host.textContent).toContain('当前扫入：SL20261208002')
})

test('按商品拣货忙时连扫，自动切到下一单仍提示核对，补扫必须由员工发起', async () => {
  await mount()
  await act(async () => { buttonByText('SL20261208003').click() })
  let finish!: () => void
  api.submitScan.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve }))
  await gunScan('I000002')
  await gunScan('I000001')
  expect(host.textContent).toContain('有扫码未计入')
  api.detail.mockResolvedValue({ ...DETAIL, totalPicked: 10, totalRemaining: 10, lines: [DETAIL.lines[0]] })
  await act(async () => finish())
  await settle()
  expect(host.textContent).toContain('SL20261208002')
  expect(host.textContent).toContain('有扫码未计入')
  expect(host.textContent).toContain('补扫')
  const notice = host.querySelector('[role=alert]')!.textContent
  expect(notice).toContain('已计入')
  expect(notice).toContain('SL20261208003')
  expect(notice).toContain('I000002')
  expect(notice).toContain('×10')
  expect(notice).not.toMatch(/SL20261208002|I000001/)
  expect(api.submitScan).toHaveBeenCalledTimes(1)
  await act(async () => { buttonByText('已核对').click() })
  expect(host.textContent).not.toContain('有扫码未计入')
  expect(api.submitScan).toHaveBeenCalledTimes(1)
  await gunScan('I000001')
  expect(api.submitScan).toHaveBeenCalledTimes(2)
  expect(api.submitScan).toHaveBeenLastCalledWith(
    expect.objectContaining({ taskId: 1, itemId: 101, barcode: 'I000001' }), 'sku-stable-key',
  )
  expect(api.logError).not.toHaveBeenCalled()
})

test('按商品散拣提示和核对记录优先用回执数量，核对以后不自动补扫', async () => {
  await mount()
  api.container.mockResolvedValueOnce({ productId: 1001, containerId: 807, remainingQty: 18, containerKind: 'plastic_box' })
  let finish!: (value: unknown) => void
  api.submitScan.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  await gunScan('B000900')
  await gunScan('I000144')
  await act(async () => finish({ picked: { barcode: 'I000778', qty: 2.5, print: null } }))
  await settle()
  expect(api.ok).toHaveBeenCalledWith(expect.stringContaining('×2.5，取货码 I000778'))
  const notice = host.querySelector('[role=alert]')!.textContent
  expect(notice).toContain('原盒 B000900')
  expect(notice).toContain('取货码 I000778')
  expect(notice).toContain('×2.5')
  expect(notice).not.toContain('I000144')
  await act(async () => { buttonByText('已核对').click() })
  expect(api.submitScan).toHaveBeenCalledTimes(1)
})

test('点击切换待拣订单后，扫码会落账到选中的订单行并在整单拣齐时自动推进', async () => {
  await mount()
  await act(async () => { buttonByText('SL20261208003').click() })
  expect(host.textContent).toContain('当前扫入：SL20261208003')

  // 扫码完成后刷新返回订单 2 整单已拣齐
  api.detail.mockResolvedValueOnce({
    ...DETAIL,
    totalPicked: 10,
    totalRemaining: 10,
    lines: [
      DETAIL.lines[0],
      { ...DETAIL.lines[1], pickedQty: 10, remaining: 0, taskTotalPicked: 10 },
    ],
  }).mockResolvedValueOnce({
    ...DETAIL,
    totalPicked: 10,
    totalRemaining: 10,
    lines: [DETAIL.lines[0]],
  })

  await gunScan('I000002')

  expect(api.submitScan).toHaveBeenCalledWith({
    taskId: 2,
    itemId: 102,
    containerId: 902,
    barcode: 'I000002',
    productId: 1001,
    qty: 10,
    scanMode: '整件',
    locationCode: 'A01-01-0102',
  }, 'sku-stable-key')
  expect(api.ready).toHaveBeenCalledWith(2, 'sku-stable-key')
  expect(api.ok).toHaveBeenCalledWith(expect.stringContaining('订单 SL20261208003 整单已拣齐'))

  // 全部取完后暂留原位并醒目展示「本次取货 10 盒」，避免扫码后忘记取货数量
  expect(host.textContent).toContain('SL20261208003')
  expect(host.textContent).toContain('已拣齐')
  expect(host.textContent).toContain('本次取货 10 盒')

  // 点击其他待拣订单行时，已取完的行优雅退出并从列表移除
  await act(async () => { buttonByText('SL20261208002').click() })
  expect(host.querySelector('[data-exiting="true"]')).not.toBeNull()
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 360)) })
  expect(host.textContent).not.toContain('SL20261208003')
  expect(host.textContent).toContain('当前扫入：SL20261208002')
})

test('扫到其他商品条码时拦截并提示核对实物', async () => {
  api.container.mockResolvedValueOnce({
    containerId: 999,
    barcode: 'I000999',
    productId: 2002,
    remainingQty: 5,
    locationCode: 'B01-01',
  })
  await mount()
  await gunScan('I000999')
  expect(api.submitScan).not.toHaveBeenCalled()
  expect(api.err).toHaveBeenCalledWith(expect.stringContaining('不是当前商品 P000001'))
})

test('同事已拣齐时，完成页仍告知上次报缺没有登记', async () => {
  const msg = '报缺未登记。该商品已拣齐，无需登记短缺异常'
  api.feedback.mockReturnValue({ type: 'err', msg })
  api.detail.mockResolvedValueOnce({ ...DETAIL, totalRequired: 0, totalPicked: 0, totalRemaining: 0, lines: [] })
  await mount()
  expect(host.textContent).toContain('本商品已全部拣齐')
  expect(host.textContent?.split(msg)).toHaveLength(2)
  expect(host.textContent).not.toContain('可重新提交')
  expect(host.textContent).not.toContain('报缺/破损')
})

test('本商品所有订单均已拣齐时展示完成页并支持返回商品列表', async () => {
  api.detail.mockResolvedValueOnce({
    ...DETAIL,
    totalRequired: 0,
    totalPicked: 0,
    totalRemaining: 0,
    lines: [],
  })
  await mount()
  expect(host.textContent).toContain('本商品已全部拣齐')
  await act(async () => { buttonByText('返回商品列表').click() })
  expect(host.textContent).toContain('当前路径：/pda/picking')
})

test.each(['拣齐', '退出任务池', '主动改选'] as const)('%s 切换扫入订单，不将未确认的同商品箱码带到下一单', async change => {
  // 同仓、同商品，两个订单都能拣这一箱，不能依赖后端商品校验发现输错单。
  const second = { ...DETAIL.lines[1], suggestions: DETAIL.lines[0].suggestions }
  api.detail.mockResolvedValue({ ...DETAIL, lines: [DETAIL.lines[0], second] })
  await mount()
  await act(async () => { buttonByText(second.saleOrderNo!).click() })
  await act(async () => { buttonByText('手动输入').click() })
  const input = host.querySelector<HTMLInputElement>('[data-scanner-manual]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'I000001')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const refresh = async (lines: PdaSkuPickDetail['lines']) => {
    api.detail.mockResolvedValue({ ...DETAIL, lines })
    await act(async () => { await qc.refetchQueries({ queryKey: ['pda-sku-pick-detail', DETAIL.productId] }) })
    await settle()
  }
  await refresh([DETAIL.lines[0], { ...second, pickedQty: 2, remaining: 8, taskTotalPicked: 2 }])
  expect(input.isConnected).toBe(true)
  expect(input.value).toBe('I000001')
  expect(api.warn).not.toHaveBeenCalled()
  if (change === '主动改选') {
    await act(async () => { buttonByText(DETAIL.lines[0].saleOrderNo!).click() })
  } else {
    await refresh(change === '拣齐'
      ? [DETAIL.lines[0], { ...second, pickedQty: 10, remaining: 0, taskTotalPicked: 10 }]
      : [DETAIL.lines[0]])
  }
  expect(host.textContent).toContain('当前扫入：SL20261208002')
  await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
  expect(api.submitScan).not.toHaveBeenCalled()
  expect(host.querySelector('[data-scanner-manual]')).toBeNull()
  expect(api.warn).toHaveBeenCalledWith(expect.stringMatching(/订单.*重新扫/))
  await gunScan('I000001')
  expect(api.submitScan).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ taskId: 1, itemId: 101, barcode: 'I000001', qty: 6 }), 'sku-stable-key')
})
