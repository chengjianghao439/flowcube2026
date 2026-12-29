// @vitest-environment jsdom
//
// PDA 扫码拣货页（/pda/task/:id）输入模式回归（2026-09-17 用户要求）。
//
// 现场用工业 PDA 的扫描头（键盘模式）直接扫库存条码。这个页面此前在进页面时自动
// focus 底部输入框，并把整页 onClick 也接到同一个 focus 上，于是每次进页面、
// 每次扫码结束后都会弹出软键盘，挡住半个拣货列表。
// 现在统一走 PdaScanner：默认「扫码模式」（不渲染输入框、不聚焦、不弹键盘），
// 只有点「手动输入」才渲染输入框并唤起软键盘。
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import Page from './task'

const api = vi.hoisted(() => ({
  task: vi.fn(),
  sug: vi.fn(),
  ready: vi.fn(),
  reportShortage: vi.fn(),
  container: vi.fn(),
  submitScan: vi.fn(),
  logError: vi.fn(),
  ok: vi.fn(),
  err: vi.fn(),
  warn: vi.fn(),
  pickPending: false,
  pickConfirmed: vi.fn(),
  readyConfirmed: null as null | (() => Promise<void>),
}))

vi.mock('@/api/warehouse-tasks', () => ({
  getTaskByIdApi: api.task,
  getPickSuggestionsApi: api.sug,
  readyToShipApi: api.ready,
  reportTaskShortageApi: api.reportShortage,
}))
vi.mock('@/api/inventory', () => ({ getContainerByBarcodeApi: api.container }))
vi.mock('@/hooks/useOfflineScan', () => ({
  useOfflineScan: () => ({ submitScan: api.submitScan, logError: api.logError, logUndo: vi.fn() }),
}))
vi.mock('@/hooks/usePdaFeedback', () => ({
  usePdaFeedback: () => ({ flash: null, ok: api.ok, err: api.err, warn: api.warn }),
}))
// 真实 hook 依赖 localStorage 待确认记录；本测试只关心输入模式与提交载荷。
vi.mock('@/hooks/useCriticalPdaAction', () => ({
  useCriticalPdaAction: ({ action, onConfirmed }: { action: string; onConfirmed: (data: unknown, ctx: { recovered: boolean }) => Promise<void> }) => {
    if (action.startsWith('warehouse.ready.')) api.readyConfirmed = () => onConfirmed({ taskId: 42 }, { recovered: false })
    if (action.startsWith('warehouse.pick-scan.')) api.pickConfirmed.mockImplementation(onConfirmed)
    const pending = action.startsWith('warehouse.pick-scan.') && api.pickPending
    return ({
    run: async (execute: (key: string) => Promise<unknown>) => ({ kind: 'success', data: await execute('stable-key') }),
    submitBlocked: false,
    phase: 'idle',
    phaseMessage: null,
    lastErrorMessage: null,
    blockedReason: pending ? "请核对原取货结果" : null,
    pendingRecord: pending ? {action,requestKey:"original-key",metadata:{}} : null,
    confirmPending: vi.fn(),
    clearPending: vi.fn(),
    clearError: vi.fn(),
    })
  },
}))

const TASK = {
  id: 42,
  taskNo: 'WT20260917001',
  status: 2,
  statusName: '待拣货',
  customerName: '某客户',
  items: [{ id: 501, productId: 2782, requiredQty: 10, pickedQty: 0 }],
}

const SUGGESTIONS = {
  items: [{
    id: 501,
    productId: 2782,
    productName: 'CLIP top BLUMOTION 铰链',
    productCode: 'P111135',
    unit: '个',
    requiredQty: 10,
    pickedQty: 0,
    remaining: 10,
    suggestions: [{
      containerId: 917,
      barcode: 'I000123',
      remainingQty: 3,
      locationCode: 'A-01',
      containerKind: 'stock',
      locked: false,
    }],
  }],
}

let host: HTMLDivElement
let root: Root | null = null
let qc: QueryClient

beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.resetAllMocks()
  api.pickPending = false
  api.task.mockResolvedValue(TASK)
  api.sug.mockResolvedValue(SUGGESTIONS)
  api.ready.mockResolvedValue({ taskId: 42 })
  api.submitScan.mockResolvedValue(undefined)
  qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  await act(async () => {
    root!.render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/pda/task/42']}>
          <Routes><Route path="/pda/task/:id" element={<Page />} /></Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    )
  })
  // 任务查询 → 推荐查询是两级串行，需要多轮宏任务才会全部落库；
  // 末尾再等过「延迟 focus」（80ms）窗口：页面若仍残留自动聚焦，这里足够露出输入框。
  await settle(150)
})

afterEach(async () => {
  await act(async () => { root?.unmount(); qc.clear() })
  host.remove()
  root = null
})

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  setter?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

/** 让挂起的查询/异步提交跑完：多轮宏任务，单次 act 不够（两级串行查询）。 */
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

/** 扫码枪是键盘模式：连续按键 + Enter 直接进 document。 */
async function gunScan(code: string) {
  await act(async () => {
    for (const key of [...code, 'Enter']) {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
    }
  })
  await settle()
}

test('进页面默认扫码模式：不渲染输入框，也不把焦点放到输入框（不弹软键盘）', () => {
  expect(host.querySelector('input')).toBeNull()
  expect(host.textContent?.match(/扫描库存条码/g)).toHaveLength(1)
  expect(document.activeElement?.tagName ?? '').not.toBe('INPUT')
})

test('点击扫码区不会唤起软键盘，只有点「手动输入」才渲染输入框', async () => {
  const bottomBar = host.querySelector<HTMLDivElement>('div.sticky')
  expect(bottomBar).not.toBeNull()
  await act(async () => {
    bottomBar!.click()
  })
  expect(host.querySelector('[data-scanner-manual="true"]')).toBeNull()

  await act(async () => { buttonByText('手动输入').click() })
  const input = host.querySelector<HTMLInputElement>('[data-scanner-manual="true"]')
  expect(input).not.toBeNull()
  // 手动模式下才聚焦（这才是软键盘弹出的唯一入口）
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 100)) })
  expect(document.activeElement).toBe(input)
})

test('手动输入回车提交后回到扫码模式，输入框消失、载荷仍是后端主键', async () => {
  await act(async () => { buttonByText('手动输入').click() })
  const input = host.querySelector<HTMLInputElement>('[data-scanner-manual="true"]')!
  await act(async () => { setInputValue(input, 'I000123') })
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
  await settle()

  expect(api.submitScan).toHaveBeenCalledWith({
    taskId: 42,
    itemId: 501,
    containerId: 917,
    barcode: 'I000123',
    productId: 2782,
    qty: 3,
    scanMode: '整件',
    locationCode: 'A-01',
  }, 'stable-key')
  // 提交后退出手动模式：输入框卸载、软键盘收起
  expect(host.querySelector('[data-scanner-manual="true"]')).toBeNull()
})

test('没有输入框时扫码枪键盘事件照样能提交，扫完不重新聚焦', async () => {
  await gunScan('I000123')

  expect(api.submitScan).toHaveBeenCalledWith(expect.objectContaining({ barcode: 'I000123', containerId: 917 }), 'stable-key')
  expect(api.ok).toHaveBeenCalledWith('已拣 CLIP top BLUMOTION 铰链 ×3')
  expect(host.querySelector('input')).toBeNull()
  expect(document.activeElement?.tagName ?? '').not.toBe('INPUT')
})

test('首箱忙时连扫未计入的箱码，首箱成功和任务完成都保留核对提醒', async () => {
  let finish!: () => void
  api.submitScan.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve }))
  await gunScan('I000123')
  await gunScan('I000123')
  expect(host.textContent).not.toContain('有扫码未计入')
  await gunScan('I000124')
  await gunScan('I000125')
  expect(host.querySelector('[role=alert]')?.textContent).toContain('先停扫')
  expect(host.querySelector('[role=alert]')?.textContent).not.toContain('已计入')
  expect(host.textContent?.match(/有扫码未计入/g)).toHaveLength(1)
  await act(async () => finish())
  await settle()
  expect(api.ok).toHaveBeenCalledWith('已拣 CLIP top BLUMOTION 铰链 ×3')
  expect(host.textContent).toContain('核对')
  expect(host.textContent).toContain('补扫')
  const notice = host.querySelector('[role=alert]')!.textContent
  expect(notice).toContain('已计入')
  expect(notice).toContain('WT20260917001')
  expect(notice).toContain('I000123')
  expect(notice).toContain('×3')
  expect(host.textContent).not.toContain('I000124')
  expect(api.submitScan).toHaveBeenCalledTimes(1)
  expect(api.container).not.toHaveBeenCalled()
  expect(api.logError).not.toHaveBeenCalled()
  api.task.mockResolvedValue({ ...TASK, status: 6, statusName: '待出库' })
  await act(async () => { await api.readyConfirmed!() })
  await settle()
  expect(host.textContent).toContain('拣货完成')
  expect(host.textContent).toContain('有扫码未计入')
  expect(host.textContent).not.toContain('补扫')
  await act(async () => { buttonByText('已核对').click() })
  expect(host.textContent).not.toContain('有扫码未计入')
  expect(api.submitScan).toHaveBeenCalledTimes(1)
})

test('提示还在时又主动扫了一箱，仍可核对发生漏扫时的原回执', async () => {
  let finish!: () => void
  api.submitScan.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve }))
  await gunScan('I000123')
  await gunScan('I000124')
  await act(async () => finish())
  await settle()
  api.container.mockResolvedValueOnce({ productId: 2782, containerId: 99, remainingQty: 2, containerKind: 'stock' })
  await gunScan('I000127')
  expect(api.submitScan).toHaveBeenCalledTimes(2)
  const notice = host.querySelector('[role=alert]')!.textContent
  expect(notice).toContain('I000123')
  expect(notice).not.toMatch(/I000124|I000127/)
})

test('首箱被拒绝后不能误报计入，也不能拿上一次成功顶替', async () => {
  await gunScan('I000123')
  let reject!: (error: Error) => void
  api.container.mockReturnValueOnce(new Promise((_, fail) => { reject = fail }))
  await gunScan('I000124')
  await gunScan('I000125')
  await act(async () => reject(new Error('未能核对箱码')))
  await settle()
  const notice = host.querySelector('[role=alert]')!.textContent
  expect(notice).toContain('有扫码未计入')
  expect(notice).not.toMatch(/已计入|I00012|先停扫/)
  expect(api.submitScan).toHaveBeenCalledTimes(1)
})

test('散件回执区分扫码原盒与新取货码，采用回执数量', async () => {
  api.container.mockResolvedValueOnce({ productId: 2782, containerId: 99, remainingQty: 18, containerKind: 'plastic_box' })
  let finish!: (value: unknown) => void
  api.submitScan.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  await gunScan('B000900')
  await gunScan('I000124')
  await act(async () => finish({ picked: { barcode: 'I000778', qty: 2.5, print: null } }))
  await settle()
  const notice = host.querySelector('[role=alert]')!.textContent
  expect(notice).toContain('原盒 B000900')
  expect(notice).toContain('取货码 I000778')
  expect(notice).toContain('×2.5')
  expect(api.ok).toHaveBeenCalledWith(expect.stringContaining('×2.5，取货码 I000778'))
  expect(notice).not.toContain('I000124')
})

test('采购退货拣货完成后按服务端状态显示待出库', async () => {
  api.task.mockResolvedValue({ ...TASK, status: 6, statusName: '待出库' })
  await act(async () => { await api.readyConfirmed!() })
  await settle()
  expect(host.textContent).toContain('已进入「待出库」')
  expect(host.textContent).not.toContain('待分拣')
})

test('取货位置与整件数量常驻展示（无散件盒默认不显示），扫码仍可正常拣货', async () => {
  expect(host.textContent).toContain('取货位置')
  expect(host.textContent).toContain('A-01')
  expect(host.textContent).toContain('整件数量')
  expect(host.textContent).toContain('1箱×3个')
  expect(host.textContent).not.toContain('散件盒数量')
  await gunScan('I000123')

  expect(api.submitScan).toHaveBeenCalledWith(expect.objectContaining({ barcode: 'I000123' }), 'stable-key')
})

test('其他任务独占容器时显示任务号和释放指引，不提示直接扫码', async () => {
  api.sug.mockResolvedValue({ items: [{
    ...SUGGESTIONS.items[0], suggestions: [],
    blockedByTasks: [{ taskId: 73, taskNo: 'WT-LOCK-73', containerCount: 1, quantity: 5 }],
  }] })
  await act(async () => { await qc.invalidateQueries({ queryKey: ['pda-suggestions', 42] }) })
  await settle()
  expect(host.textContent).toContain('WT-LOCK-73')
  expect(host.textContent).toContain('任务完成或逆向归还')
  expect(host.textContent).not.toContain('请直接扫码')
})

test.each([false, true])('原任务小数规则%s在扫码前生效且合法余量精确提交', async allowDecimalQty => {
  const suggestions = { items: [{...SUGGESTIONS.items[0], remaining: 0.3 - 0.2, suggestions: [{...SUGGESTIONS.items[0].suggestions[0], containerKind: 'plastic_box', remainingQty: 0.3}]}] }
  api.task.mockResolvedValue({...TASK,items:[{...TASK.items[0],allowDecimalQty}]});api.sug.mockResolvedValue(suggestions)
  await act(async () => { await qc.invalidateQueries({queryKey:['pda-task',42]});await qc.invalidateQueries({queryKey:['pda-suggestions',42]}) }); await settle(); await gunScan('I000123')
  if (allowDecimalQty) expect(api.submitScan).toHaveBeenCalledWith(expect.objectContaining({qty:0.1}),'stable-key')
  else {expect(api.submitScan).not.toHaveBeenCalled();expect(api.err).toHaveBeenCalledWith(expect.stringContaining('整数'))}
})

test('完成页仍可核对另一次待确认的拣货扫码', async () => {
  api.pickPending = true
  await act(async () => { await api.readyConfirmed!() })
  expect(host.textContent).toContain('拣货完成')
  expect(host.textContent).toContain('确认上次结果')
})

test('扫码回执已确认后读取任务失败仍能接收回执', async () => {
  api.task.mockRejectedValue(new Error('合成读取失败'))
  await act(async () => { await api.pickConfirmed({}, {recovered:true, requestKey:'original'}) })
  expect(api.warn).toHaveBeenCalledWith(expect.stringContaining('已确认'))
})

test('散件盒散拣返回新取货码与盒余量时，提示展示取货码、原容器余量及取货标签状态', async () => {
  api.submitScan.mockResolvedValueOnce({
    id: 801,
    picked: {
      barcode: 'I202612070001',
      qty: 3,
      source_remaining_after: 97,
      print: { queued: true, unprintable: false, reason: null },
    },
  })
  await gunScan('I000123')
  expect(api.ok).toHaveBeenCalledWith(expect.stringContaining('取货码 I202612070001'))
  expect(api.ok).toHaveBeenCalledWith(expect.stringContaining('原盒余 97'))
  expect(api.ok).toHaveBeenCalledWith(expect.stringContaining('取货标签已排队'))
})

test('扫普通大箱散拣被 WHOLE_CASE_PARTIAL_PICK_FORBIDDEN 拦截时，展示去拆箱与去补散件盒快捷引导', async () => {
  const forbiddenErr = Object.assign(
    new Error('普通大箱不可直接散拣（箱内余量 100，本次需拣 10），请先拆分大箱或补货入散件盒后再扫码取散货'),
    { code: 'WHOLE_CASE_PARTIAL_PICK_FORBIDDEN' },
  )
  api.submitScan.mockRejectedValueOnce(forbiddenErr)
  await gunScan('I000123')
  expect(api.err).toHaveBeenCalledWith(expect.stringContaining('普通大箱不可直接散拣'))
  expect(host.textContent).toContain('普通大箱不可直接散拣（条码 I000123）')
  expect(host.textContent).toContain('去拆箱')
  expect(host.textContent).toContain('去补散件盒')
})

test('未拣齐商品支持点击「报缺/破损」打开弹窗并提交现场报缺', async () => {
  api.reportShortage.mockResolvedValueOnce({ id: 1, taskId: 42, status: 1 })
  await act(async () => { buttonByText('报缺/破损').click() })
  await settle()
  expect(document.body.textContent).toContain('上报拣货短缺/破损')
  const submitBtn = [...document.querySelectorAll('button')].find(b => b.textContent?.includes('确认上报')) as HTMLButtonElement | undefined
  expect(submitBtn).toBeDefined()
  await act(async () => { submitBtn!.click() })
  await settle()
  expect(api.reportShortage).toHaveBeenCalledWith(
    42,
    expect.objectContaining({ itemId: 501, shortageQty: 10, reasonType: 'missing' }),
    expect.any(String),
  )
  expect(api.ok).toHaveBeenCalledWith(expect.stringContaining('已登记现场异常'))
})

test('扫到余量大于待拣量的普通大箱时，前端直接拦截不提交散拣并展示拆箱引导', async () => {
  api.container.mockResolvedValueOnce({
    containerId: 998,
    barcode: 'I000998',
    containerKind: 'inventory',
    productId: 2782,
    remainingQty: 100,
    locationCode: 'A02-01',
  })
  await gunScan('I000998')
  expect(api.submitScan).not.toHaveBeenCalled()
  expect(api.err).toHaveBeenCalledWith(expect.stringContaining('普通大箱不可直接散拣'))
  expect(host.textContent).toContain('普通大箱不可直接散拣（条码 I000998）')
  expect(host.textContent).toContain('去拆箱')
})

test('同事在另一设备扫码后，本页重读任务立即更新进度条、已拣/剩余、已拣箱码与扫码人并联动刷新推荐', async () => {
  const sugCallsBefore = api.sug.mock.calls.length
  api.task.mockResolvedValue({
    ...TASK,
    items: [{ id: 501, productId: 2782, requiredQty: 10, pickedQty: 3 }],
    checkBarcodes: [{
      containerId: 917,
      barcode: 'I000123',
      itemId: 501,
      productId: 2782,
      productCode: 'P111135',
      productName: 'CLIP top BLUMOTION 铰链',
      unit: '个',
      isPickLabel: false,
      qty: 3,
      confirmed: false,
      pickerName: '晚班拣货员',
      pickedAt: '2026-12-12T05:00:00Z',
    }],
  })
  // 即使推荐接口暂未返回新数，页面也必须以 task.items 为实时进度事实源，同时触发推荐重读
  api.sug.mockResolvedValue({
    items: [{
      ...SUGGESTIONS.items[0],
      pickedQty: 3,
      remaining: 7,
      suggestions: [],
    }],
  })

  await act(async () => {
    await qc.invalidateQueries({ queryKey: ['pda-task', 42] })
  })
  await settle(20, 4)

  expect(host.textContent).toContain('3/10 (30%)')
  expect(host.textContent).toContain('已拣 3')
  expect(host.textContent).toContain('剩余待拣7个')
  expect(host.textContent).toContain('I000123')
  expect(host.textContent).toContain('晚班拣货员')
  expect(api.sug.mock.calls.length).toBeGreaterThan(sugCallsBefore)
})

test('末箱被同事扫完导致冲突报错时，立即重读任务并切离旧扫码入口展示下一阶段', async () => {
  api.submitScan.mockRejectedValueOnce(new Error('扫码数量超过待拣数量（剩余 0）'))
  api.task.mockResolvedValue({
    ...TASK,
    status: 3,
    statusName: '待分拣',
    items: [{ id: 501, productId: 2782, requiredQty: 10, pickedQty: 10 }],
  })

  await gunScan('I000123')
  await settle(20, 4)

  expect(api.err).toHaveBeenCalledWith(expect.stringContaining('扫码数量超过待拣数量'))
  expect(host.textContent).toContain('本任务已完成拣货，已进入「待分拣」')
  expect(host.textContent).not.toContain('剩余待拣')
  expect(host.textContent).not.toContain('扫描库存条码')
  expect(host.textContent).toContain('返回任务列表')
})
