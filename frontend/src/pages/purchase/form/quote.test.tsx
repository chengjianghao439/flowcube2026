// @vitest-environment jsdom
import { act, StrictMode, Suspense } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { TabPathContext } from '@/components/layout/TabPathContext'
import { useDirtyGuardStore } from '@/store/dirtyGuardStore'
import { buildWorkspaceTabRegistrationFromPath } from '@/router/workspaceRouteMeta'
import { useWorkspaceStore } from '@/store/workspaceStore'
import type { PurchaseOrder } from '@/types/purchase'
import type { SupplierPurchasePriceHistoryItem } from '@/api/purchase'
import { toast } from '@/lib/toast'
import Page from './index'

const state = vi.hoisted(() => ({
  order: undefined as PurchaseOrder | undefined, product: vi.fn(), history: vi.fn(),
  update: vi.fn(), create: vi.fn(), allowed: true,
}))
vi.mock('@/api/products', () => ({ getProductApi: state.product }))
vi.mock('@/api/purchase', () => ({ getSupplierPriceHistoryApi: state.history }))
vi.mock('@/api/fulfillment', () => ({ getFulfillment: async () => ({ impacts: [] }) }))
vi.mock('@/hooks/useProductQtyPolicies', () => ({ useProductQtyPolicies: () => () => true }))
vi.mock('@/hooks/usePermission', () => ({ usePermission: () => ({ can: () => state.allowed }) }))
vi.mock('@/hooks/useActiveWorkspaceTab', () => ({ useActiveWorkspaceTab: () => true }))
vi.mock('@/hooks/usePurchase', () => ({
  usePurchaseDetail: () => ({ data: state.order, isLoading: false }),
  useUpdatePurchase: () => ({ mutateAsync: state.update, isPending: false }),
  useCreatePurchase: () => ({ mutateAsync: state.create, isPending: false }),
  ...Object.fromEntries(['useConfirmPurchase', 'useWithdrawConfirmPurchase', 'useApprovePurchase', 'useRejectPurchase', 'useCancelPurchase', 'useClosePurchase', 'useUpdatePurchaseExpectedDate'].map(k => [k, () => ({ isPending: false })])),
}))
vi.mock('@/components/shared/OrderDetailSections', () => ({ OrderDetailSections: ({ children }: { children: React.ReactNode }) => <>{children}</> }))
vi.mock('@/components/shared/WarehouseSelect', () => ({ WarehouseSelect: () => <button>仓库</button> }))
vi.mock('@/components/shared/OrderEntryUnitSelect', () => ({
  OrderEntryUnitSelect: ({ value, onChange, units }: { value: string; onChange: (s: string) => void; units: { unitName: string }[] }) =>
    <select data-quote-unit value={value} onChange={e => onChange(e.target.value)}>{units.map(u => <option key={u.unitName}>{u.unitName}</option>)}</select>,
}))
vi.mock('@/components/finder', () => ({
  SupplierFinder: ({ open, onClose, onConfirm }: { open: boolean; onClose: () => void; onConfirm: (s: unknown) => void }) =>
    open ? <button onClick={() => { onConfirm({ id: 2, name: '乙供应商' }); onClose() }}>选择乙供应商</button> : null,
  ProductFinder: ({ open, onClose, onConfirm }: { open: boolean; onClose: () => void; onConfirm: (p: unknown) => void }) =>
    open ? <button onClick={() => { onConfirm({ id: 11, code: 'Q11', name: '演示品', unit: '件', costPrice: 7 }); onClose() }}>选择演示品</button> : null,
}))

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
let host: HTMLDivElement, root: ReturnType<typeof createRoot>
const product = (rate = 24, unit = '件') => ({ id: 11, unit, units: [
  { unitName: unit, conversionRate: 1, isBase: true }, { unitName: '箱', conversionRate: rate, isBase: false },
] })
const quote = (changes: Partial<SupplierPurchasePriceHistoryItem> = {}): SupplierPurchasePriceHistoryItem => ({
  orderId: 2, orderNo: 'PO2', orderDate: '2026-01-01', unit: '箱', baseUnit: '件', conversionRate: 12,
  baseUnitPrice: 10, unitPrice: 120, quantity: 1, conversionVerified: true, ...changes,
})
const original = (): PurchaseOrder => ({
  id: 1, orderNo: 'PO1', status: 1, statusName: '草稿', editFingerprint: 'a'.repeat(64),
  supplierId: 1, supplierName: '甲供应商', warehouseId: 1, warehouseName: '演示仓', totalAmount: 7,
  operatorId: 1, operatorName: '经办', createdAt: '2026-01-01',
  items: [{ id: 1, productId: 11, productCode: 'Q11', productName: '演示品', unit: '件', quantity: 1, unitPrice: 7, amount: 7 }],
})
beforeEach(() => {
  vi.resetAllMocks()
  state.order = undefined
  state.allowed = true
  state.product.mockResolvedValue(product())
  state.history.mockResolvedValue([quote()])
  state.update.mockRejectedValue(new Error('演示保存被拒绝'))
  vi.spyOn(toast, 'warning')
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  useDirtyGuardStore.setState({ dirtyTabs: {}, pendingConfirm: null })
  expect(state.create).not.toHaveBeenCalled()
  vi.restoreAllMocks()
})
const render = (path: string) => act(async () => root.render(<MemoryRouter><TabPathContext.Provider value={path}><Page /></TabPathContext.Provider></MemoryRouter>))
const click = (text: string) => act(async () => [...host.querySelectorAll('button')].find(b => b.textContent === text)!.click())
async function open(mode = '编辑', order = original()) {
  if (mode === '新建') {
    await render('/purchase/new')
    await click('点击选择供应商…')
    await click('选择乙供应商')
    await click('添加商品')
    await click('选择演示品')
  } else if (mode === '复制') {
    sessionStorage.setItem('purchase-copy-draft:quote', JSON.stringify(order))
    await render('/purchase/new?copy=purchase-copy-draft%3Aquote')
  } else {
    state.order = order
    await render('/purchase/1')
    await click('编辑')
  }
}
const price = () => host.querySelectorAll<HTMLInputElement>('input[data-entry-input]')[1]
const historyCell = () => price().closest('td')!.previousElementSibling as HTMLTableCellElement
const take = () => act(async () => historyCell().querySelector('button')!.click())
const unit = (value: string) => act(async () => {
  const select = host.querySelector<HTMLSelectElement>('[data-quote-unit]')!
  select.value = value
  select.dispatchEvent(new Event('change', { bubbles: true }))
})
const type = (input: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
})

test('采购复制在工作区完成挂载后才清理暂存，首次渲染中断可重新读取', async () => {
  const key = 'purchase-copy-draft:interrupted'
  const path = '/purchase/new?copy=' + encodeURIComponent(key)
  sessionStorage.setItem(key, JSON.stringify(original()))
  let pending = true
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  function Interrupt() {
    if (pending) throw gate
    return null
  }
  try {
    await act(async () => root.render(
      <StrictMode><MemoryRouter><TabPathContext.Provider value={path}>
        <Suspense fallback={<p>载入中</p>}><Page /><Interrupt /></Suspense>
      </TabPathContext.Provider></MemoryRouter></StrictMode>,
    ))
    expect(host.textContent).toContain('载入中')
    expect(sessionStorage.getItem(key)).toBeTruthy()
    pending = false
    await act(async () => release())
    expect(price()?.value).toBe('7')
    expect(sessionStorage.getItem(key)).toBeNull()
    expect(useDirtyGuardStore.getState().isTabDirty(path)).toBe(true)
    expect(useDirtyGuardStore.getState().isTabDirty('/purchase/new')).toBe(false)
  } finally {
    pending = false
    await act(async () => release())
    sessionStorage.removeItem(key)
  }
})

test('复制暂存已失效时不能误开空白单，其他暂存保持原样', async () => {
  const key = 'purchase-copy-draft:absent-other'
  try {
    sessionStorage.setItem(key, JSON.stringify(original()))
    await render('/purchase/new?copy=purchase-copy-draft%3Aabsent')
    expect(host.textContent).toContain('重新复制')
    expect(host.textContent).not.toContain('保存草稿')
    expect(sessionStorage.getItem(key)).toBeTruthy()
  } finally {
    sessionStorage.removeItem(key)
  }
})

test('普通新建和两次独立复制的草稿能同时保留，其他参数不拆标签', () => {
  const store = useWorkspaceStore.getState()
  const paths = ['/purchase/new', '/purchase/new?copy=purchase-copy-draft%3Afirst', '/purchase/new?copy=purchase-copy-draft%3Asecond']
  try {
    for (const path of paths) {
      const reg = buildWorkspaceTabRegistrationFromPath(path)
      expect(store.addTab({ ...reg, title: '合成采购' })).toBe(true)
      expect(buildWorkspaceTabRegistrationFromPath(path + (path.includes('?') ? '&' : '?') + 'focus=rows').key).toBe(reg.key)
    }
    expect(useWorkspaceStore.getState().tabs.filter(t => t.path.startsWith('/purchase/new')).map(t => t.path)).toEqual(paths)
    store.removeTab(buildWorkspaceTabRegistrationFromPath(paths[1]).key)
    expect(useWorkspaceStore.getState().tabs.filter(t => t.path.startsWith('/purchase/new')).map(t => t.path)).toEqual([paths[0], paths[2]])
  } finally {
    useWorkspaceStore.setState(store)
  }
})

test('两次复制同一张采购单时，工作区可通过标题区分副本', async () => {
  state.order = original()
  const store = useWorkspaceStore.getState()
  const before = Object.keys(sessionStorage)
  try {
    await render('/purchase/1')
    await click('复制采购单')
    await click('复制采购单')
    const drafts = useWorkspaceStore.getState().tabs.filter(t => t.path.startsWith('/purchase/new?copy='))
    expect(drafts.map(t => t.title)).toEqual(['复制 PO1', '复制 PO1（2）'])
    store.removeTab(drafts[0].key)
    await click('复制采购单')
    const titles = useWorkspaceStore.getState().tabs.filter(t => t.path.startsWith('/purchase/new?copy=')).map(t => t.title)
    expect(new Set(titles).size).toBe(2)
  } finally {
    useWorkspaceStore.setState(store)
    for (const key of Object.keys(sessionStorage)) {
      if (!before.includes(key) && key.startsWith('purchase-copy-draft:')) sessionStorage.removeItem(key)
    }
  }
})

test('工作区拒绝建新标签时保留原单，不留下无人接收的复制暂存', async () => {
  state.order = original()
  const before = Object.keys(sessionStorage)
  await render('/purchase/1')
  const store = useWorkspaceStore.getState()
  try {
    useWorkspaceStore.setState({ addTab: () => false })
    await click('复制采购单')
    expect(Object.keys(sessionStorage)).toEqual(before)
  } finally {
    useWorkspaceStore.setState(store)
    for (const key of Object.keys(sessionStorage)) {
      if (!before.includes(key) && key.startsWith('purchase-copy-draft:')) sessionStorage.removeItem(key)
    }
  }
})

test.each(['新建', '复制', '编辑'])('%s按当前同名箱换算历史价，提示随改价替换，不弹全局旧金额', async mode => {
  await open(mode)
  expect(price().value).toBe('7')
  await unit('箱')
  expect(price().value).toBe('168')
  expect(host.textContent).toContain('¥168')
  await take()
  expect(price().value).toBe('240')
  expect(host.textContent).toContain('24 件')
  expect(host.textContent).not.toContain('¥168')
  expect(toast.warning).not.toHaveBeenCalled()
  await type(price(), '2.4')
  expect(host.textContent).not.toContain('¥240')
  await unit('件')
  expect(price().value).toBe('0.1')
  expect(state.update).not.toHaveBeenCalled()
})

test.each([true, false])('按八位基本价只舍入一次，先换箱为 %s', async boxFirst => {
  state.product.mockResolvedValue(product(12))
  state.history.mockResolvedValue([quote({ unitPrice: 9.5011, conversionRate: 8, baseUnitPrice: 1.1876375 })])
  await open()
  if (boxFirst) await unit('箱')
  await take()
  if (!boxFirst) {
    expect(price().value).toBe('1.1876')
    await unit('箱')
  }
  expect(price().value).toBe('14.2517')
  await unit('件')
  await unit('箱')
  expect(price().value).toBe('14.2517')
  await click('保存修改')
  expect(state.update).toHaveBeenCalledTimes(1)
  const item = state.update.mock.calls[0][0].data.items[0]
  expect(item).toMatchObject({ unitPrice: 14.2517, unit: '件', entryUnit: '箱' })
  expect(item).not.toHaveProperty('quoteState')
  expect(item).not.toHaveProperty('conversionRate')
  expect(Object.keys(item).sort()).toEqual(['articleNumber', 'color', 'entryUnit', 'productCode', 'productId', 'productName', 'quantity', 'remark', 'spec', 'unit', 'unitPrice'].sort())
})

test.each([
  { conversionVerified: false, unitPrice: 0, conversionRate: 0 },
  { conversionVerified: undefined }, { baseUnit: '包' }, { baseUnit: '' }, { unit: '' },
  { conversionRate: 1 }, { conversionRate: undefined }, { conversionRate: 1.25 },
  { baseUnitPrice: 0 }, { baseUnitPrice: undefined }, { baseUnitPrice: Number.NaN },
])('无可信历史依据只留核对信息 %j', async values => {
  state.history.mockResolvedValue([quote(values)])
  await open()
  expect(historyCell().querySelector('button')).toBeNull()
  expect(historyCell().textContent).toContain('仅供核对')
  expect(historyCell().textContent).not.toContain('¥0/')
  expect(price().value).toBe('7')
})

test.each(['编辑', '复制'])('%s商品基本单位已变，保留原显示并提示重选，原备注仍可改', async mode => {
  const before = original()
  state.product.mockResolvedValue(product(24, '包'))
  await open(mode, before)
  expect(price().value).toBe('7')
  expect(host.textContent).toContain('基本单位已变')
  expect(host.textContent).toContain('重新选择商品')
  expect(historyCell().querySelector('button')).toBeNull()
  expect(host.querySelector('[data-quote-unit]')).toBeNull()
  if (mode === '编辑') {
    expect(Object.keys(useDirtyGuardStore.getState().dirtyTabs)).toHaveLength(0)
    await type(host.querySelector<HTMLInputElement>('input[placeholder="选填"]')!, '留存')
    await click('保存修改')
    expect(state.update.mock.calls[0][0].data.items[0]).toMatchObject({ unitPrice: 7, unit: '件', quantity: 1 })
  }
  expect(before.items![0].unit).toBe('件')
})

test('重查单位保留数量、手工价和备注，换算按当前箱价预览，点选才生效', async () => {
  state.product.mockRejectedValueOnce(new Error('未能读取'))
  await open()
  await type(price(), '8.7654')
  await type(host.querySelector<HTMLInputElement>('input[data-entry-input]')!, '3')
  const remark = price().closest('tr')!.querySelector<HTMLInputElement>('input[data-grid-col="remark"]')!
  await type(remark, '保留原备注')
  await click('重查单位')
  expect(state.product).toHaveBeenCalledTimes(2)
  expect(state.history).toHaveBeenCalledTimes(1)
  expect(price().value).toBe('8.7654')
  expect(remark.value).toBe('保留原备注')
  expect(host.querySelector<HTMLInputElement>('input[data-entry-input]')!.value).toBe('3')
  await unit('箱')
  expect(historyCell().textContent).toContain('原 ¥120/箱')
  expect(historyCell().querySelector('button')?.textContent).toContain('240 元/箱')
  expect(historyCell().querySelector('button')?.title).toContain('24 件')
  expect(price().value).not.toBe('240')
  await take()
  expect(price().value).toBe('240')
})

test('重查历史价不会覆盖刚输入的手工价', async () => {
  state.history.mockRejectedValueOnce(new Error('读取失败'))
  await open('新建')
  await type(price(), '5.4321')
  expect(historyCell().textContent).toContain('重试')
  await take()
  expect(price().value).toBe('5.4321')
  expect(state.history).toHaveBeenCalledTimes(2)
  await take()
  expect(price().value).toBe('10')
})

test('一行单位读取缓慢不能阻塞其他商品报价，同品只取一次单位', async () => {
  const order = original()
  const item = order.items![0]
  order.items = [item, { ...item, id: 2, productId: 12 }, { ...item, id: 3 }]
  state.product.mockImplementation((id: number) => id === 11 ? Promise.resolve(product()) : new Promise(() => {}))
  await open('编辑', order)
  expect(state.product).toHaveBeenCalledTimes(2)
  expect(state.history).toHaveBeenCalledTimes(2)
  await take()
  expect(price().value).toBe('10')
  expect(host.textContent).toContain('核对单位中')
})

test('重查单位期间重新选择同品，迟到的响应不能盖掉新包装和刚改的单价', async () => {
  let finish!: (value: ReturnType<typeof product>) => void
  state.product.mockRejectedValueOnce(new Error('未能读取')).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  await open()
  await click('重查单位')
  await click('演示品')
  await click('选择演示品')
  await type(price(), '8.7654')
  await act(async () => finish(product(12, '包')))
  expect(price().value).toBe('8.7654')
  expect(host.textContent).not.toContain('基本单位已变')
  await unit('箱')
  await take()
  expect(price().value).toBe('240')
})

test('当前商品资料读取失败，手工价不被替换', async () => {
  state.product.mockRejectedValue(new Error('无当前资料'))
  await open()
  expect(historyCell().querySelector('button')).toBeNull()
  expect(historyCell().textContent).toContain('仅供核对')
  expect(price().value).toBe('7')
})

test('切换供应商清除选价依据及换算提示，后续按人工价换单位', async () => {
  state.history.mockResolvedValueOnce([quote({ unitPrice: 9.5011, conversionRate: 8, baseUnitPrice: 1.1876375 })]).mockResolvedValue([])
  await open()
  await take()
  expect(price().value).toBe('1.1876')
  await click('甲供应商')
  await click('选择乙供应商')
  expect(historyCell().querySelector('button')).toBeNull()
  await unit('箱')
  expect(price().value).toBe('28.5024')
})

test('同一商品重选，原先迟到的资料不能替换最新换算', async () => {
  let resolve!: (value: ReturnType<typeof product>) => void
  state.product.mockReturnValueOnce(new Promise(r => { resolve = r }))
  await open()
  await click('演示品')
  await click('选择演示品')
  await act(async () => resolve(product(12)))
  await unit('箱')
  expect(price().value).toBe('168')
  await take()
  expect(price().value).toBe('240')
})

test('无采购查看权限不发取价请求', async () => {
  state.allowed = false
  await open('复制')
  expect(state.history).not.toHaveBeenCalled()
  expect(historyCell().querySelector('button')).toBeNull()
})

test.each([12000, 16000])('原基本价为 0.05916667，按当前写入算法每箱 %s 件存在多个报价，仅读', async rate => {
  state.product.mockResolvedValue(product(rate))
  state.history.mockResolvedValue([quote({ conversionRate: 6, unitPrice: 0.355, baseUnitPrice: 0.05916667 })])
  await open()
  await unit('箱')
  expect(historyCell().querySelector('button')).toBeNull()
  expect(historyCell().textContent).toContain('¥0.355/箱')
  expect(historyCell().textContent).toContain('仅供核对')
  await unit('件')
  await take()
  expect(price().value).toBe('0.0592')
})

test('当前大换算使两种四位报价同样还原，不能由历史价自动填入', async () => {
  state.product.mockResolvedValue(product(30000))
  await open()
  await unit('箱')
  expect(historyCell().querySelector('button')).toBeNull()
  expect(historyCell().textContent).toContain('仅供核对')
  expect(price().value).toBe('210000')
})

test('报价核实前不提供可点击旧价，核实后不主动覆盖原输入', async () => {
  let resolve!: (value: ReturnType<typeof product>) => void
  state.product.mockReturnValueOnce(new Promise(r => { resolve = r }))
  await open()
  expect(historyCell().querySelector('button')).toBeNull()
  await type(price(), '2.02')
  await act(async () => resolve(product()))
  expect(price().value).toBe('2.02')
  await take()
  expect(price().value).toBe('10')
})

test('历史基本价和现单位相同，保留四位原价并明确是主动使用', async () => {
  state.history.mockResolvedValueOnce([quote({ unit: '件', unitPrice: 1.2345, conversionRate: 1, baseUnitPrice: 1.2345 })])
  await open()
  expect(price().value).toBe('7')
  expect(historyCell().querySelector('button')?.title).toContain('PO2')
  await take()
  expect(price().value).toBe('1.2345')
})

test('未变换算先点历史价再换箱，旧价能复核且不会重复舍入', async () => {
  state.product.mockResolvedValue(product(3))
  state.history.mockResolvedValue([quote({ conversionRate: 3, unitPrice: 0.355, baseUnitPrice: 0.11833333 })])
  await open()
  await take()
  expect(price().value).toBe('0.1183')
  await unit('箱')
  expect(price().value).toBe('0.355')
})

test('历史自动换算到多解单位时原价不直接沿用，显示重新核对提示', async () => {
  state.product.mockResolvedValue(product(30000))
  await open()
  await take()
  expect(price().value).toBe('10')
  await unit('箱')
  expect(price().value).toBe('')
  expect(host.textContent).toContain('手工')
})

test('仅供核对时仍展示可核实的原单报价、日期和单号，不当作当前报价', async () => {
  state.history.mockResolvedValue([quote({ baseUnit: '个' })])
  await open()
  expect(historyCell().querySelector('button')).toBeNull()
  expect(historyCell().textContent).toContain('¥120/箱')
  const title = historyCell().querySelector<HTMLElement>('[title]')?.title
  expect(title).toContain('PO2')
  expect(title).toContain('2026-01-01')
})

test('原箱四位报价有多解，按原基本价预计的原箱数字不冒充精确原价', async () => {
  state.history.mockResolvedValue([quote({ conversionRate: 30000, unitPrice: 300000 })])
  await open()
  expect(historyCell().textContent).toContain('按原基本价折算')
  await take()
  expect(price().value).toBe('10')
})

test.each([0, 1, 1.5])('当前辅助率 %s 不能回退到 1 使用历史价', async rate => {
  state.product.mockResolvedValue(product(rate))
  await open()
  await unit('箱')
  expect(historyCell().querySelector('button')).toBeNull()
  expect(historyCell().textContent).toContain('仅供核对')
})

test.each(['success', 'failed'])('重选同商品后前一次选品的迟到结果 %s 不改最新单位', async status => {
  let resolve!: (value: ReturnType<typeof product>) => void, reject!: (reason: Error) => void
  state.product.mockReturnValueOnce(new Promise((ok, fail) => { resolve = ok; reject = fail }))
  await open('新建')
  await click('演示品')
  await click('选择演示品')
  await act(async () => {
    if (status === 'success') resolve(product(12))
    else reject(new Error('旧响应'))
  })
  await unit('箱')
  expect(price().value).toBe('168')
  await take()
  expect(price().value).toBe('240')
})

test('两行同品的手工输入不相互干扰，改行价清除该行提示', async () => {
  await open()
  await click('添加商品')
  await click('选择演示品')
  await unit('箱')
  await take()
  const inputs = host.querySelectorAll<HTMLInputElement>('input[data-entry-input]')
  expect(inputs[1].value).toBe('240')
  expect(inputs[3].value).toBe('7')
  await type(inputs[3], '18')
  expect(inputs[1].closest('tr')?.textContent).toContain('¥240')
  expect(inputs[3].closest('tr')?.textContent).not.toContain('¥240')
  await type(inputs[1], '22')
  expect(host.textContent).not.toContain('¥240')
})

test('资料迟到时不把旧基本单位的辅助单位挂到同名新商品，重新选择后才可点价', async () => {
  state.product.mockResolvedValueOnce(product(12, '包'))
  await open()
  expect(host.textContent).toContain('基本单位已变')
  expect(historyCell().querySelector('button')).toBeNull()
  await click('演示品')
  await click('选择演示品')
  expect(host.textContent).not.toContain('基本单位已变')
  await take()
  expect(price().value).toBe('10')
})

test.each([
  ['2.5499', '0.1062'],
  ['2.55', '0.1063'],
  ['2.5501', '0.1063'],
  ['2.4', '0.1'],
  ['3', '0.125'],
])('人工录入每箱 %s 元，24 件一箱，换件后四位为 %s 元', async (input, output) => {
  await open()
  await unit('箱')
  await type(price(), input)
  await unit('件')
  expect(price().value).toBe(output)
  expect(host.textContent).toContain('¥' + output + '/件')
  expect(toast.warning).not.toHaveBeenCalled()
  expect(state.update).not.toHaveBeenCalled()
})
