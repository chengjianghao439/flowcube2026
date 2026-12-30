// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { PERMISSIONS } from '@/lib/permission-codes'
import { StockInitApprovalDialog } from './StockInitApprovalDialog'

const f = vi.hoisted(() => ({
  roles: new Set<string>(), list: vi.fn(), cancel: vi.fn(), approve: vi.fn(), reject: vi.fn(), revoke: vi.fn(), error: vi.fn(), success: vi.fn(),
}))
vi.mock('@/hooks/usePermission', () => ({ usePermission: () => ({ can: (code: string) => f.roles.has(code) }) }))
vi.mock('@/api/stock-init', () => ({
  getErpStockInitBatchesApi: f.list,
  cancelStockInitBatchApi: f.cancel,
  approveStockInitBatchApi: f.approve,
  rejectStockInitBatchApi: f.reject,
  revokeStockInitApprovalApi: f.revoke,
}))
vi.mock('@/lib/toast', () => ({ toast: { error: f.error, success: f.success } }))
let root: Root, cache: QueryClient, host: HTMLDivElement
const batch = (status = 5, deleted = true) => ({
  id: 27, warehouseId: 9, reviewVersion: 'a'.repeat(64), batchNo: 'INIT-27', status, statusName: '待核对', warehouseName: '一仓', warehouseDeleted: deleted, items: [],
})
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
const render = async (open = true) => {
  await act(async () => root.render(
    <QueryClientProvider client={cache}>
      <StockInitApprovalDialog open={open} onClose={vi.fn()} />
    </QueryClientProvider>,
  ))
  await settle()
}
const button = (label: string) => [...document.querySelectorAll('button')].find(v => v.textContent === label)
const click = async (label: string) => {
  await act(async () => button(label)!.click())
  await settle()
}
async function show(status = 5, deleted = true) {
  f.list.mockResolvedValue([batch(status, deleted)])
  await render()
  await vi.waitFor(() => expect(document.body.textContent).toContain('INIT-27'))
}
beforeEach(() => {
  vi.resetAllMocks()
  f.roles = new Set([PERMISSIONS.STOCK_INIT_APPROVE])
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  cache = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
})
afterEach(async () => {
  await act(async () => root.unmount())
  cache.clear()
  host.remove()
  vi.unstubAllGlobals()
})

test.each([1, 2, 5, 6])('已删仓未结束批次 %i 仅可保留或明确同批取消', async status => {
  await show(status)
  expect(document.body.textContent).toContain('仓库已删除')
  expect(document.body.textContent).not.toMatch(/驳回重核|确认通过|撤回批准/)
  await click('取消批次')
  expect(document.body.textContent).toContain('作废')
  await click('保留批次')
  expect(button('确认取消批次')).toBeUndefined()
  expect(f.cancel).not.toHaveBeenCalled()
  await click('取消批次')
  f.list.mockResolvedValue([])
  await click('确认取消批次')
  await vi.waitFor(() => expect(document.body.textContent).not.toContain('INIT-27'))
  expect(f.cancel).toHaveBeenCalledExactlyOnceWith(27, 'a'.repeat(64))
  expect(f.approve).not.toHaveBeenCalled()
})

test('导入岗可取消，关窗再开或失去权限后不沿用二次确认', async () => {
  f.roles = new Set([PERMISSIONS.IMPORT_STOCK_EXECUTE])
  await show()
  await click('取消批次')
  await render(false)
  await render()
  await vi.waitFor(() => expect(button('取消批次')?.disabled).toBe(false))
  expect(button('确认取消批次')).toBeUndefined()
  await click('取消批次')
  f.roles.clear()
  await render()
  expect(button('确认取消批次')).toBeUndefined()
  expect(button('取消批次')).toBeUndefined()
  expect(f.cancel).not.toHaveBeenCalled()
})

test('取消未收到结果时重新读取，不显示成功或自动重发', async () => {
  await show()
  await click('取消批次')
  f.cancel.mockRejectedValue(new Error('连接中断'))
  await click('确认取消批次')
  await vi.waitFor(() => expect(f.list).toHaveBeenCalledTimes(2))
  expect(f.cancel).toHaveBeenCalledTimes(1)
  expect(f.success).not.toHaveBeenCalled()
  expect(f.error).toHaveBeenCalledTimes(1)
})

test.each([3, 4])('终态 %i 不出现取消按钮', async status => {
  await show(status)
  expect(button('取消批次')).toBeUndefined()
})

test('未删仓保留原有审批按钮，不增加取消入口', async () => {
  await show(5, false)
  expect(button('确认通过')).toBeDefined()
  expect(button('驳回重核')).toBeDefined()
  expect(button('取消批次')).toBeUndefined()
})

test.each([5, 6])('相同余量换码时批次 %i 只能退回，说明显示新旧条码', async status => {
  f.list.mockResolvedValue([{ ...batch(status, false), items: [{
    id: 31, productCode: 'A001', productName: '弹簧', unit: '个', targetQty: 8,
    bookQtySnapshot: 8, verifiedQty: 8, scans: [],
    driftedBoxes: [{ containerId: 88, barcode: 'I-OLD', currentQty: 8, expectedQty: 8, reason: '条码已变为 I-NEW' }],
  }] }])
  await render()
  await vi.waitFor(() => expect(document.body.textContent).toContain('I-NEW'))
  expect(document.body.textContent).toContain('I-OLD')
  if (status === 5) {
    expect(button('确认通过')?.disabled).toBe(true)
    expect(button('驳回重核')?.disabled).toBe(false)
    expect(document.body.textContent).toContain('暂不能批准')
    await click('确认通过')
    expect(f.approve).not.toHaveBeenCalled()
  } else {
    expect(document.body.textContent).toContain('暂不能落账')
    expect(document.body.textContent).toContain('已批准，需退回')
    await click('撤回批准并退回重核')
    expect(document.querySelector('input')?.value).toContain('原箱信息已变化')
  }
})

test('审批时收到新的库存变化，刷新批次后保留驳回入口并阻止再次批准', async () => {
  await show(5, false)
  f.approve.mockRejectedValueOnce(new Error('原箱变化'))
  f.list.mockResolvedValue([{ ...batch(5, false), items: [{
    id: 31, productCode: 'A001', productName: '弹簧', unit: '个', targetQty: 8, bookQtySnapshot: 8,
    verifiedQty: 8, scans: [], driftedBoxes: [{ containerId: 88, barcode: 'I-OLD', currentQty: 7, expectedQty: 8, reason: '当前在库量已变为 7' }],
  }] }])
  await click('确认通过')
  await vi.waitFor(() => expect(button('确认通过')?.disabled).toBe(true))
  expect(button('驳回重核')?.disabled).toBe(false)
  expect(f.approve).toHaveBeenCalledTimes(1)
  expect(f.approve).toHaveBeenCalledWith(27, 'a'.repeat(64))
  expect(f.success).not.toHaveBeenCalled()
  f.roles.clear()
  await render()
  expect(document.body.textContent).toContain('请联系期初审批人员退回重核')
  expect(button('驳回重核')).toBeUndefined()
  expect(button('确认通过')).toBeUndefined()
})

test.each([5, 6])('期初状态 %i 历史核实依据损坏也能明确退回，不伪造原箱变动', async status => {
  f.list.mockResolvedValue([{ ...batch(status, false), items: [{
    id: 31, productCode: 'A001', productName: '弹簧', unit: '个', targetQty: 8,
    bookQtySnapshot: 8, verifiedQty: 8, scans: [], driftedBoxes: [], evidenceInvalid: true,
  }] }])
  await render()
  await vi.waitFor(() => expect(document.body.textContent).toContain('弹簧'))
  expect(document.body.textContent).toContain('核实依据不完整')
  expect(document.body.textContent).not.toMatch(/原箱信息已变化|复扫变动箱|已拆箱/)
  if (status === 5) {
    expect(button('确认通过')?.disabled).toBe(true)
    expect(button('驳回重核')?.disabled).toBe(false)
  } else {
    expect(document.body.textContent).toContain('暂不能落账')
    await click('撤回批准并退回重核')
    expect(document.querySelector('input')?.value).toContain('核实依据不完整')
  }
})

async function enterReason(value: string) {
  const field = document.querySelector('input')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

test.each([
  [5, '驳回重核', '提交驳回'],
  [6, '撤回批准并退回重核', '确认撤回并退回重核'],
] as const)('相同编号不同轮次不沿用旧理由，重新办理 %i 时使用新版本', async (status, start, submit) => {
  await show(status, false)
  await click(start)
  await enterReason('上次重核')
  if (status === 5) expect(button('确认通过')?.disabled).toBe(true)
  const next = { ...batch(status, false), reviewVersion: 'b'.repeat(64) }
  f.list.mockResolvedValue([next])
  await act(async () => { cache.setQueryData(['erp-stock-init-batches'], [next]) })
  await vi.waitFor(() => expect(button(submit)).toBeUndefined())
  expect(document.querySelector('input')).toBeNull()
  await click(start)
  expect(document.querySelector('input')!.value).not.toBe('上次重核')
  await enterReason('重新核对标签')
  const action = button(submit)!
  await act(async () => { action.click(); action.click() })
  expect(status === 5 ? f.reject : f.revoke).toHaveBeenCalledExactlyOnceWith(27, '重新核对标签', next.reviewVersion)
  expect(f.approve).not.toHaveBeenCalled()
})

test('关窗再开、权限变化、换轮次都清除退回或取消的二次确认', async () => {
  await show(5, false)
  await click('驳回重核')
  await enterReason('上次重核')
  await render(false)
  await render(true)
  await vi.waitFor(() => expect(button('驳回重核')?.disabled).toBe(false))
  expect(document.querySelector('input')).toBeNull()
  await click('驳回重核')
  f.roles.clear()
  await render()
  f.roles.add(PERMISSIONS.STOCK_INIT_APPROVE)
  await render()
  expect(button('提交驳回')).toBeUndefined()
  await act(async () => { cache.setQueryData(['erp-stock-init-batches'], [batch(5)]) })
  await vi.waitFor(() => expect(button('取消批次')).toBeDefined())
  await click('取消批次')
  await act(async () => { cache.setQueryData(['erp-stock-init-batches'], [{ ...batch(5), reviewVersion: 'b'.repeat(64) }]) })
  await vi.waitFor(() => expect(button('确认取消批次')).toBeUndefined())
  expect(f.cancel).not.toHaveBeenCalled()
})

test('审批列表缺版本不能操作，刷新取得版本后才能批准，连点只发一次', async () => {
  f.list.mockResolvedValue([{ ...batch(5, false), reviewVersion: '' }])
  await render()
  await vi.waitFor(() => expect(document.body.textContent).toContain('缺少审批版本'))
  expect(button('确认通过')?.disabled).toBe(true)
  expect(button('驳回重核')?.disabled).toBe(true)
  f.list.mockResolvedValue([batch(5, false)])
  await click('刷新批次')
  await vi.waitFor(() => expect(button('确认通过')?.disabled).toBe(false))
  const approve = button('确认通过')!
  await act(async () => { approve.click(); approve.click() })
  expect(f.approve).toHaveBeenCalledExactlyOnceWith(27, 'a'.repeat(64))
})

test('驳回遇到并发冲突后重新读列表，不能自动提交旧理由', async () => {
  await show(5, false)
  await click('驳回重核')
  await enterReason('复核')
  f.reject.mockRejectedValueOnce(new Error('期初核实内容已更新'))
  f.list.mockResolvedValueOnce([batch(2, false)])
  await click('提交驳回')
  await vi.waitFor(() => expect(f.list).toHaveBeenCalledTimes(2))
  expect(button('提交驳回')).toBeUndefined()
  expect(f.reject).toHaveBeenCalledTimes(1)
  expect(f.success).not.toHaveBeenCalled()
})
