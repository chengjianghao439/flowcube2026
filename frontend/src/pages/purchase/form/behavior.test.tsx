// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import Page from './index'
import { TabPathContext } from '@/components/layout/TabPathContext'
import { useDirtyGuardStore } from '@/store/dirtyGuardStore'
import type { PurchaseOrder } from '@/types/purchase'
import type { ProductFinderResult } from '@/types/products'
import { PERMISSIONS as P } from '@/lib/permission-codes'

const state = vi.hoisted(() => ({ allowDecimal: false, boxRate: 0, order: undefined as PurchaseOrder | undefined, error: null as unknown, allowed: null as Set<string> | null, refetch: vi.fn(), write: vi.fn(), update: vi.fn() }))
vi.mock('@/hooks/usePurchase', () => ({
  usePurchaseDetail: () => ({ data: state.order, isLoading: false, isError: !!state.error, error: state.error, refetch: state.refetch }),
  useUpdatePurchase: () => ({ mutateAsync: state.update, isPending: false }),
  ...Object.fromEntries(['useCreatePurchase', 'useConfirmPurchase', 'useWithdrawConfirmPurchase', 'useApprovePurchase', 'useRejectPurchase', 'useCancelPurchase', 'useClosePurchase', 'useUpdatePurchaseExpectedDate'].map(k => [k, () => ({ mutate: state.write, mutateAsync: state.write, isPending: false })])),
}))
vi.mock('@/hooks/useProductQtyPolicies', () => ({ useProductQtyPolicies: () => () => state.allowDecimal }))
vi.mock('@/hooks/usePermission', () => ({ usePermission: () => ({ can: (code: string) => state.allowed == null || state.allowed.has(code) }) }))
vi.mock('@/hooks/useActiveWorkspaceTab', () => ({ useActiveWorkspaceTab: () => true }))
vi.mock('@/api/products', () => ({ getProductApi: async () => ({
  units: state.boxRate ? [
    { unitName: '个', conversionRate: 1, isBase: true },
    { unitName: '箱', conversionRate: state.boxRate, isBase: false },
  ] : [],
}) }))
vi.mock('@/api/purchase', () => ({ getSupplierPriceHistoryApi: async () => [] }))
vi.mock('@/api/fulfillment', () => ({ getFulfillment: async () => ({ impacts: [] }) }))
vi.mock('@/components/shared/OrderDetailSections', () => ({ OrderDetailSections: ({ children }: { children: React.ReactNode }) => <>{children}</> }))
vi.mock('@/components/shared/WarehouseSelect', () => ({ WarehouseSelect: () => <button>选择仓库</button> }))
vi.mock('@/components/finder', () => ({
  SupplierFinder: () => null,
  ProductFinder: ({ open, onClose, onConfirm }: { open: boolean; onClose: () => void; onConfirm: (p: ProductFinderResult) => void }) => open ? <div role="dialog"><button onClick={onClose}>取消选品</button><button onClick={() => { onConfirm({ id: 11, code: 'P11', name: '标准商品', unit: '个', costPrice: 2.55 } as ProductFinderResult); onClose() }}>选择标准商品</button></div> : null,
}))
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
let host: HTMLDivElement, root: ReturnType<typeof createRoot>
beforeEach(() => { state.allowDecimal = false; state.boxRate = 0; state.order = undefined; state.error = null; state.allowed = null; vi.clearAllMocks(); host = document.createElement('div'); document.body.append(host); root = createRoot(host) })
afterEach(async () => { await act(async () => root.unmount()); host.remove(); useDirtyGuardStore.setState({ dirtyTabs: {}, pendingConfirm: null }); expect(state.write).not.toHaveBeenCalled(); vi.unstubAllGlobals() })
const render = async (path = '/purchase/new') => act(async () => root.render(<MemoryRouter><TabPathContext.Provider value={path}><Page /></TabPathContext.Provider></MemoryRouter>))
const button = (text: string) => [...document.querySelectorAll('button')].find(b => b.textContent === text)!
const click = async (text: string) => act(async () => button(text).click())
const numbers = () => host.querySelectorAll<HTMLInputElement>('input[data-entry-input]')
const setValue = (input: HTMLInputElement, value: string) => act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })) })
const order = (): PurchaseOrder => ({ id: 12, orderNo: 'PO12', status: 1, statusName: '草稿', editFingerprint: 'a'.repeat(64), supplierId: 1, supplierName: '供应商', warehouseId: 1, warehouseName: '仓库', totalAmount: 2.55, operatorId: 1, operatorName: '经办人', createdAt: '2026-10-09', items: [{ id: 1, productId: 11, productCode: 'P11', productName: '标准商品', unit: '个', quantity: 1, unitPrice: 2.55, amount: 2.55 }] })

test('采购后台刷新后仍按进入编辑时的版本提交。冲突保留已填值并阻止继续覆盖', async () => {
  state.order = order()
  await render('/purchase/12'); await click('编辑')
  setValue(numbers()[0], '9')
  state.order = { ...order(), editFingerprint: 'b'.repeat(64), remark: '另一人更新' }
  await render('/purchase/12')
  expect(numbers()[0].value).toBe('9')
  state.update.mockRejectedValueOnce({ status: 409, code: 'PURCHASE_EDIT_BASELINE_CONFLICT' })
  await click('保存修改')
  expect(state.update).toHaveBeenCalledWith({ id: 12, data: expect.objectContaining({
    expectedEditFingerprint: 'a'.repeat(64), items: [expect.objectContaining({ quantity: 9 })],
  }) })
  expect(numbers()[0].value).toBe('9')
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('本次未保存')
  expect(state.refetch).toHaveBeenCalledTimes(1)
  await render('/purchase/12?edit=1')
  expect(numbers()[0].value).toBe('9')
  expect(button('保存修改').disabled).toBe(true)
  await click('取消编辑')
  expect(useDirtyGuardStore.getState().pendingConfirm).not.toBeNull()
  expect(state.update).toHaveBeenCalledTimes(1)
})

test('采购取消后重开使用新版本，不沿用上次编辑依据', async () => {
  state.order = order()
  await render('/purchase/12?edit=1')
  state.order = { ...order(), editFingerprint: 'b'.repeat(64) }
  await render('/purchase/12')
  await click('取消编辑'); await click('编辑')
  setValue(numbers()[0], '7'); await click('保存修改')
  expect(state.update).toHaveBeenCalledWith({ id: 12, data: expect.objectContaining({ expectedEditFingerprint: 'b'.repeat(64) }) })
})

test.each([undefined, '', ' ', 'x'.repeat(64), ['a'.repeat(64)]].map(value => ({ value })))('采购缺少合法版本 $value 时不降级成旧客户端保存', async ({ value }) => {
  state.order = { ...order(), editFingerprint: value as string | undefined }
  await render('/purchase/12'); await click('编辑')
  expect(button('保存修改').disabled).toBe(true)
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('版本')
  await click('保存修改')
  expect(state.update).not.toHaveBeenCalled()
})

test('新增选择器取消前后均不插入草稿空行或虚增数量', async () => {
  await render(); await click('添加商品'); expect(numbers()).toHaveLength(0)
  await click('取消选品'); expect(numbers()).toHaveLength(0); expect(host.textContent).not.toContain('合计数量：1')
  await click('添加商品'); await click('选择标准商品'); expect(numbers()).toHaveLength(2)
  await click('添加商品'); await click('取消选品'); expect(numbers()).toHaveLength(2)
})
test('替换取消保留原商品、数量和价格', async () => {
  await render(); await click('添加商品'); await click('选择标准商品')
  setValue(numbers()[0], '7'); setValue(numbers()[1], '3.4567')
  await click('标准商品'); await click('取消选品')
  expect(numbers()[0].value).toBe('7'); expect(numbers()[1].value).toBe('3.4567')
})
test('新采购的必填问题显示在字段和添加商品旁，保存聚焦供应商', async () => {
  await render()
  expect(host.querySelector('[role="alert"]')).toBeNull()
  await click('保存草稿')
  const supplier = host.querySelector('[data-entry-field="party"]')!
  expect(supplier.querySelector('[role="alert"]')?.textContent).toBe('请选择供应商')
  expect(document.activeElement).toBe(supplier.querySelector('button'))
  expect(host.querySelector('[data-entry-field="warehouse"] [role="alert"]')?.textContent).toBe('请选择仓库')
  expect(button('添加商品').parentElement?.querySelector('[role="alert"]')?.textContent).toBe('请添加至少一条商品明细')
  expect(host.textContent).not.toContain('点击可定位')
})

test('编辑采购价无效时在原单元格提示并聚焦，保留数量', async () => {
  state.order = order()
  await render('/purchase/12')
  await click('编辑')
  const [quantity, price] = numbers()
  setValue(quantity, '3')
  setValue(price, '')
  await click('保存修改')
  const error = document.getElementById(price.getAttribute('aria-describedby') ?? '')
  expect(error?.closest('td')).toBe(price.closest('td'))
  expect(error?.textContent).toMatch(/单价.*不小于 0/)
  expect(document.activeElement).toBe(price)
  expect(quantity.value).toBe('3')
  expect(state.update).not.toHaveBeenCalled()
  expect(host.textContent).not.toContain('点击可定位')
})

test('新建采购保留小数、清空及零数量，提示正整数要求', async () => {
  await render()
  await click('添加商品'); await click('选择标准商品')
  const quantity = numbers()[0]
  for (const input of ['1.5', '0.123', '', '0', '-2']) {
    setValue(quantity, input)
    expect(quantity.value).toBe(input)
    expect(quantity.getAttribute('aria-invalid')).toBe('true')
    const description = document.getElementById(quantity.getAttribute('aria-describedby') ?? '')
    expect(description?.textContent).toMatch(/正整数|请输入采购数量/)
    expect(host.textContent).toContain('金额仅含有效明细')
    expect(host.textContent).not.toContain('行待核对')
  }
  setValue(quantity, '2')
  expect(quantity.getAttribute('aria-invalid')).toBe('false')
  expect(host.textContent).not.toContain('金额仅含有效明细')
})
test('编辑采购拒绝无效数量并保留原录入，修正后发送数字', async () => {
  state.order = order()
  await render('/purchase/12'); await click('编辑')
  const quantity = numbers()[0]
  setValue(quantity, '1.00000000000000000001')
  await click('保存修改')
  expect(quantity.value).toBe('1.00000000000000000001')
  expect(state.update).not.toHaveBeenCalled()
  setValue(quantity, '3')
  await click('保存修改')
  expect(state.update).toHaveBeenCalledWith({ id: 12, data: expect.objectContaining({
    items: [expect.objectContaining({ quantity: 3 })],
  }) })
  expect(state.update.mock.calls[0][0].data.items[0]).not.toHaveProperty('quantityInput')
})
test('新建取消入口使用现有防丢稿确认', async () => {
  await render(); await click('添加商品'); await click('选择标准商品')
  expect(button('取消')).toBeTruthy(); await click('取消')
  expect(useDirtyGuardStore.getState().pendingConfirm).not.toBeNull()
  expect(numbers()[0].value).toBe('1')
})
test.each([403, 404, 503])('采购详情读取状态区分 %s，失败不伪装不存在', async status => {
  state.error = { status, message: '读取故障' }; await render('/purchase/12')
  if (status === 403) expect(host.textContent).toContain('没有权限查看采购单')
  else if (status === 404) expect(host.textContent).toContain('采购单不存在或已删除')
  else { expect(host.textContent).toContain('采购单加载失败'); expect(host.textContent).not.toContain('不存在或已删除'); await click('重试'); expect(state.refetch).toHaveBeenCalledTimes(1) }
})
test('后台刷新失败保留原订单并提供重试', async () => {
  state.order = order(); state.error = { status: 503, message: '服务暂不可用' }; await render('/purchase/12')
  expect(host.textContent).toContain('PO12'); expect(host.textContent).toContain('标准商品'); expect(host.textContent).toContain('刷新失败')
  await click('重试'); expect(state.refetch).toHaveBeenCalledTimes(1)
})
test('编辑草稿在刷新失败和恢复后不被重建覆盖', async () => {
  state.order = order(); await render('/purchase/12'); await click('编辑'); setValue(numbers()[0], '9')
  state.error = { status: 503 }; await render('/purchase/12'); expect(numbers()[0].value).toBe('9'); expect(host.textContent).toContain('刷新失败')
  state.error = null; await render('/purchase/12'); expect(numbers()[0].value).toBe('9')
})

test.each([403, 404])('编辑中读取%s暂停展示但不销毁未保存输入', async status => {
  state.order = order(); await render('/purchase/12'); await click('编辑'); setValue(numbers()[0], '9')
  state.error = { status }; await render('/purchase/12')
  expect(numbers()[0].value).toBe('9')
  expect(numbers()[0].closest('[hidden]')).not.toBeNull()
  expect(button('保存修改').disabled).toBe(true)
  expect(host.textContent).toContain('未保存编辑内容已保留')
  await click('重试'); expect(state.refetch).toHaveBeenCalledTimes(1)
  state.error = null; await render('/purchase/12')
  expect(numbers()[0].value).toBe('9'); expect(numbers()[0].closest('[hidden]')).toBeNull()
})

test.each(['permission', 'status'])('编辑中%s变化暂停保存并保留草稿', async change => {
  state.order = order(); await render('/purchase/12'); await click('编辑'); setValue(numbers()[0], '9')
  if (change === 'permission') state.allowed = new Set([P.PURCHASE_ORDER_VIEW])
  else state.order = { ...state.order, status: 2 }
  await render('/purchase/12'); expect(numbers()[0].value).toBe('9')
  expect(numbers()[0].closest('[hidden]')).not.toBeNull(); expect(button('保存修改').disabled).toBe(true)
  await click('保存修改'); expect(state.write).not.toHaveBeenCalled()
})

test.each([
  { status: 1, primary: '提交', dangerous: ['取消'] },
  { status: 5, primary: '审批通过', dangerous: ['取消', '驳回'] },
] as const)('采购单状态 $status 在最右保留一个主操作 $primary', async ({ status, primary, dangerous }) => {
  state.order = { ...order(), status }
  await render('/purchase/12')
  const actions = host.querySelector('.desktop-action-buttons')!
  expect([...actions.querySelectorAll('.bg-primary')].map(button => button.textContent)).toEqual([primary])
  expect(actions.lastElementChild?.textContent).toBe(primary)
  expect(actions.firstElementChild?.getAttribute('role')).toBe('group')
  expect([...actions.firstElementChild!.querySelectorAll('button')].map(button => button.textContent)).toEqual(dangerous)
})

test('采购草稿仅有编辑权限时以编辑为主操作', async () => {
  state.order = order()
  state.allowed = new Set([P.PURCHASE_ORDER_CREATE, P.PURCHASE_ORDER_VIEW])
  await render('/purchase/12')
  expect(host.querySelector('.desktop-action-buttons > .bg-primary:last-child')?.textContent).toBe('编辑')
})

test.each([1, 2, 3, 4, 5] as const)('状态%s的只读权限不暴露写操作', async status => {
  state.order = { ...order(), status }; state.allowed = new Set([P.PURCHASE_ORDER_VIEW])
  await render('/purchase/12?edit=1')
  for (const label of ['编辑', '提交', '取消', '撤回确认', '审批通过', '驳回', '保存修改']) expect(button(label)).toBeUndefined()
  expect(host.textContent).toContain('PO12')
})
test('一次性编辑入口等待采购读取成功，取消后不自动重入', async () => {
  state.order = order(); state.error = { status: 503 }
  await render('/purchase/12?edit=1'); expect(numbers()).toHaveLength(0)
  state.error = null; await render('/purchase/12?edit=1'); expect(numbers()).toHaveLength(2)
  await click('取消编辑'); expect(numbers()).toHaveLength(0)
  await render('/purchase/12?edit=1'); expect(numbers()).toHaveLength(0)
})
test('录入Enter和Shift Enter按完整字段顺序，Tab及输入法保留原生行为', async () => {
  state.order = order(); await render('/purchase/12'); await click('编辑')
  const send = (input: HTMLInputElement, init: KeyboardEventInit) => act(() => { input.focus(); input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })) })
  send(numbers()[0], { key: 'Enter' }); expect(document.activeElement).toBe(numbers()[1])
  send(numbers()[1], { key: 'Enter', shiftKey: true }); expect(document.activeElement).toBe(numbers()[0])
  send(numbers()[1], { key: 'Enter' }); expect(document.activeElement).toBe(button('添加商品'))
  send(numbers()[0], { key: 'Enter', isComposing: true }); expect(document.activeElement).toBe(numbers()[0])
  send(numbers()[0], { key: 'Tab' }); expect(document.activeElement).toBe(numbers()[0])
})
test('四位采购报价回显不由已取分的金额反推', async () => {
  state.order = { ...order(), totalAmount: 3.70, items: [{ ...order().items![0], quantity: 3, unitPrice: 1.2345, amount: 3.70 }] }
  await render('/purchase/12'); await click('编辑')
  expect(numbers()[1].value).toBe('1.2345'); expect(host.textContent).toContain('¥3.70')
})
test.each(['2026-11-20', '2026-11-19T16:00:00.000Z'])('编辑采购只改单价时，按北京时间日期回显并保存预计到货日 %s', async expectedDate => {
  state.order = { ...order(), expectedDate }
  await render('/purchase/12')
  await click('编辑')
  const date = host.querySelector<HTMLInputElement>('input[placeholder="yyyy-mm-dd"]')!
  expect(date.value).toBe('2026-11-20')
  setValue(numbers()[1], '3.25')
  await click('保存修改')
  expect(state.update).toHaveBeenCalledWith({ id: 12, data: expect.objectContaining({
    expectedDate: '2026-11-20', items: [expect.objectContaining({ unitPrice: 3.25 })],
  }) })
})
test.each(['历史值待核', '2026-02-31'])('无法识别的旧预计到货日提示重新选择且保留原值 %s', async expectedDate => {
  state.order = { ...order(), expectedDate }
  await render('/purchase/12')
  await click('编辑')
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('请重新选择预计到货日期')
  await click('保存修改')
  expect(state.update).not.toHaveBeenCalled()
})
test('未知辅助换算保留原量与原金额参考，不猜价并阻止保存', async () => {
  state.order = { ...order(), items: [{ ...order().items![0], quantity: 24, entryQty: 2, entryUnit: '箱', conversionRate: undefined, amount: 6.91, unitPrice: 0.28805833 }] }
  await render('/purchase/12'); await click('编辑')
  expect(numbers()[0].value).toBe('2'); expect(numbers()[1].value).toBe(''); expect(host.textContent).toContain('换算待确认'); expect(host.textContent).toContain('原行金额 ¥6.91')
  await click('保存修改'); expect(state.update).not.toHaveBeenCalled()
})


test('操作单元格沿销售与表头一起滚动，不单独吸附遮挡相邻列', async () => {
  state.order = order(); await render('/purchase/12'); await click('编辑')
  const action = host.querySelector('[data-purchase-entry-table] tbody tr td:last-child')!
  expect(action.classList.contains('sticky')).toBe(false)
  expect(action.querySelector('[aria-label="删除该行商品"]')).not.toBeNull()
})


test('采购商品明细由外层滚动，不能同时出现两个横向停靠点', async () => {
  const client = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(720)
  const width = vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(960)
  try {
    state.order = order()
    await render('/purchase/12')
    const scroll = host.querySelector<HTMLElement>('[aria-label="采购商品明细"]')!
    expect(scroll.hasAttribute('data-scroll-right')).toBe(true)
    const inner = scroll.querySelector<HTMLElement>('[data-table-scroll]')!
    expect(inner.hasAttribute('data-scroll-right')).toBe(false)
    expect(inner.hasAttribute('tabindex')).toBe(false)
    scroll.scrollLeft = 240
    scroll.dispatchEvent(new Event('scroll'))
    expect(scroll.hasAttribute('data-scroll-left')).toBe(true)
    expect(scroll.hasAttribute('data-scroll-right')).toBe(false)
  } finally {
    client.mockRestore()
    width.mockRestore()
  }
})

test('长明细汇总使用整单800行与原采购总额，不随虚拟挂载行缩减', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const items = Array.from({ length: 800 }, (_, index) => ({
    ...order().items![0], id: index + 1, productId: index % 2 ? 12 : 11,
    productName: index % 2 ? '型材' : '标准商品', unit: index % 2 ? '米' : '个',
    quantity: index % 2 ? 2 : 1,
  }))
  state.order = { ...order(), items, totalAmount: 123456.78 }
  await render('/purchase/12')
  const scroll = host.querySelector('[aria-label="采购商品明细"]')!
  expect(scroll).not.toBeNull()
  expect(scroll.getAttribute('tabindex')).toBe('0')
  const summary = host.querySelector('[aria-label="采购商品明细汇总"]')!
  expect(summary.textContent).toContain('800 行')
  expect(summary.textContent).toContain('¥123,456.78')
  expect(summary.textContent).toContain('400 个')
  expect(summary.textContent).toContain('800 米')
  expect(scroll.querySelector('table')!.getAttribute('aria-rowcount')).toBe('801')
  expect(scroll.querySelectorAll('tbody tr[data-index]').length).toBeLessThan(800)
})

test('保存采购单跳转到虚拟列表外的第一条错误明细', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  host.dataset.workspaceScroll = ''
  Object.defineProperties(host, {
    clientHeight: { value: 480 },
    offsetHeight: { value: 480 },
    offsetWidth: { value: 800 },
    scrollHeight: { value: 201 * 48 },
  })
  host.scrollTo = options => {
    if (typeof options === 'number') return
    host.scrollTop = options?.top ?? 0
    requestAnimationFrame(() => host.dispatchEvent(new Event('scroll')))
  }
  const geometry = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const top = this === host ? 0 : -host.scrollTop
    const height = this === host ? 480 : this.tagName === 'TR' ? 48 : 0
    return { x: 0, y: top, top, left: 0, bottom: top + height, right: 800, width: 800, height, toJSON() {} }
  })
  const base = order()
  state.order = { ...base, items: Array.from({ length: 201 }, (_, index) => ({
    ...base.items![0], id: index + 1, quantity: index === 200 ? 0 : 1,
  })) }
  const target = () => host.querySelector<HTMLInputElement>('input[data-entry-field="item-200-quantity"]')
  try {
    await render('/purchase/12')
    await click('编辑')
    expect(target()).toBeNull()
    await click('保存修改')
    // 滚动、虚拟行挂载和聚焦分帧发生。每帧都让 React 提交更新，按表单的重试上限观察。
    for (let frame = 0; frame < 30 && document.activeElement !== target(); frame++) {
      await act(async () => { await new Promise(requestAnimationFrame) })
    }
    expect(target()?.getAttribute('aria-invalid')).toBe('true')
    expect(document.activeElement).toBe(target())
    expect(host.scrollTop).toBeGreaterThan(9000)
    expect(state.update).not.toHaveBeenCalled()
  } finally {
    geometry.mockRestore()
  }
})

test('空采购明细仍显示整单0行与原总额，金额口径不由明细重算', async () => {
  state.order = { ...order(), items: [], totalAmount: 17.89 }
  await render('/purchase/12')
  const summary = host.querySelector('[aria-label="采购商品明细汇总"]')!
  expect(summary).not.toBeNull()
  expect(summary.textContent).toContain('0 行')
  expect(summary.textContent).toContain('¥17.89')
  expect(host.textContent).toContain('暂无商品明细')
})

function expectDraftMoney(amount: string) {
  expect(host.querySelector('[data-purchase-entry-table] tbody tr td:nth-child(6)')?.textContent).toBe(amount)
  expect(host.querySelector('[aria-label="金额汇总"] strong')?.textContent).toBe(amount)
  expect(host.textContent).not.toContain('金额仅含有效明细')
}

test('新建采购允许小数的行与页尾同步，超精度原文保留，半分按每行取整', async () => {
  state.allowDecimal = true
  await render(); await click('添加商品'); await click('选择标准商品')
  const [quantity, price] = numbers()
  setValue(quantity, '1.50'); setValue(price, '10')
  expect(quantity.getAttribute('aria-invalid')).toBe('false')
  expectDraftMoney('¥15.00')
  setValue(quantity, '1.50000000000000000001')
  expect(quantity.value).toBe('1.50000000000000000001')
  expect(quantity.getAttribute('aria-invalid')).toBe('true')
  expect(host.textContent).toContain('金额仅含有效明细')
  setValue(quantity, '1'); setValue(price, '1.005')
  expectDraftMoney('¥1.01')
})

test.each([
  { quantity: 1.5, unitPrice: 10, amount: 15, inputPrice: '10', rate: 1 },
  { quantity: 1, unitPrice: 1.005, amount: 1.01, inputPrice: '1.005', rate: 1 },
  { quantity: 3, unitPrice: 0.11833333, amount: 0.35, inputPrice: '0.355', rate: 3 },
])('编辑含税采购正确回显 $amount 元，保持录入价、数量、税率和版本', async ({ quantity, unitPrice, amount, inputPrice, rate }) => {
  state.allowDecimal = true
  state.boxRate = rate > 1 ? rate : 0
  const entryQty = quantity / rate, entryUnit = rate === 1 ? '个' : '箱'
  const item = { ...order().items![0], quantity, unitPrice, amount, entryUnit, entryQty, conversionRate: rate }
  state.order = { ...order(), totalAmount: amount, taxIncluded: true, taxRate: 0.13, items: [item] }
  await render('/purchase/12'); await click('编辑')
  expect(numbers()[1].value).toBe(inputPrice)
  expectDraftMoney('¥' + amount.toFixed(2))
  await click('保存修改')
  expect(state.update).toHaveBeenCalledTimes(1)
  const { data } = state.update.mock.calls[0][0]
  expect(data).toMatchObject({ expectedEditFingerprint: 'a'.repeat(64), taxIncluded: true, taxRate: 0.13,
    items: [{ quantity: entryQty, unitPrice: Number(inputPrice), entryUnit }] })
  for (const field of ['amount', 'allowDecimal', 'quantityInput', 'conversionRate', 'units']) expect(data.items[0]).not.toHaveProperty(field)
  expect(data).not.toHaveProperty('totalAmount')
})

test('复制带辅助单位的采购行保留原报价，依折算后的基本单位金额预览', async () => {
  const item = { ...order().items![0], quantity: 3, entryQty: 1, entryUnit: '箱', conversionRate: 3, amount: 0.35, unitPrice: 0.11833333 }
  sessionStorage.setItem('purchase-copy-draft:preview', JSON.stringify({ ...order(), items: [item], totalAmount: 0.35 }))
  await render('/purchase/new?copy=purchase-copy-draft%3Apreview')
  expect(numbers()[1].value).toBe('0.355')
  expectDraftMoney('¥0.35')
})

test('已收货旧单仍展示原金额，换算后不符不改写历史单据', async () => {
  const item = { ...order().items![0], quantity: 3, entryQty: 1, entryUnit: '箱', conversionRate: 3, amount: 0.36, unitPrice: 0.11833333, receivedQty: 3 }
  state.order = { ...order(), status: 3, items: [item], totalAmount: 0.36 }
  await render('/purchase/12')
  expect(host.querySelector('[aria-label="采购商品明细汇总"]')?.textContent).toContain('¥0.36')
  expect(button('编辑')).toBeUndefined()
  expect(state.update).not.toHaveBeenCalled()
})

test.each(['编辑', '复制'])('%s采购旧箱换算变化，录入价保留且预览与当前换算一致', async mode => {
  state.boxRate = 5
  const item = { ...order().items![0], quantity: 3, entryQty: 1, entryUnit: '箱', conversionRate: 3, amount: 0.35, unitPrice: 0.11833333 }
  const original = { ...order(), items: [item], totalAmount: 0.35 }
  if (mode === '编辑') {
    state.order = original
    await render('/purchase/12'); await click('编辑')
  } else {
    sessionStorage.setItem('purchase-copy-draft:changed', JSON.stringify(original))
    await render('/purchase/new?copy=purchase-copy-draft%3Achanged')
  }
  expect(numbers()[1].value).toBe('0.355')
  expect(numbers()[0].closest('td')?.textContent).toContain('= 5 个')
  expect(host.textContent).toContain('换算已变化')
  expectDraftMoney('¥0.36')
  expect(original.items[0]).toMatchObject({ quantity: 3, amount: 0.35, conversionRate: 3 })
  expect(state.update).not.toHaveBeenCalled()
})
