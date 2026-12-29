// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { SectionVisibilityContext } from '@/components/layout/SectionVisibilityContext'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useCustomerPriceHistory } from '@/pages/sale/form/useCustomerPriceHistory'
import { useSupplierPriceHistory } from '@/pages/purchase/form/useSupplierPriceHistory'
import { CustomerPriceHistoryHint } from '@/pages/sale/form/components/CustomerPriceHistoryHint'

const { sales, purchases } = vi.hoisted(() => ({ sales: vi.fn(), purchases: vi.fn() }))
vi.mock('@/api/sale', () => ({ getCustomerPriceHistoryApi: sales }))
vi.mock('@/api/purchase', () => ({ getSupplierPriceHistoryApi: purchases }))

function rows(unitPrice: number, unit = '件') {
  return [{ orderId: 7, orderNo: 'TEST-7', orderDate: '2026-01-15', unit, quantity: 3, unitPrice }]
}

function deferRows() {
  let resolve!: (value: ReturnType<typeof rows>) => void
  const promise = new Promise<ReturnType<typeof rows>>(done => { resolve = done })
  return { promise, resolve }
}

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

describe.each([
  ['销售', useCustomerPriceHistory, sales],
  ['采购', useSupplierPriceHistory, purchases],
] as const)('%s 明细历史价', (_label, useHistory, load) => {
  const onSelect = vi.fn()
  function Line({ party, enabled }: { party: number; enabled: boolean }) {
    const history = useHistory(party, [3, 3], enabled)
    return <CustomerPriceHistoryHint history={history.get(3)} onSelect={onSelect} />
  }
  const show = (party: number, enabled = true) => act(async () => {
    root.render(<MemoryRouter><Line party={party} enabled={enabled} /></MemoryRouter>)
  })
  const button = () => host.querySelector('button')

  function Grid({ party }: { party: number }) {
    const history = useHistory(party, [3, 3, 4, 5], true)
    return [3, 3, 4, 5].map((id, index) => (
      <div key={index}><CustomerPriceHistoryHint history={history.get(id)} lookup={history.lookup(id)} onSelect={onSelect} /></div>
    ))
  }
  const grid = (party: number) => act(async () => {
    root.render(<MemoryRouter><Grid party={party} /></MemoryRouter>)
  })

  it('慢行不拖累其他商品，失败和无记录分开，同品两行只发一次重查', async () => {
    const slow = deferRows()
    const retry = deferRows()
    load.mockRejectedValueOnce(new Error('网络中断')).mockResolvedValueOnce([]).mockReturnValueOnce(slow.promise)
      .mockReturnValueOnce(retry.promise)
    await grid(1)
    const cells = Array.from(host.children)
    expect(cells[0].textContent).toContain('重试')
    expect(cells[2].textContent).toBe('暂无')
    expect(cells[3].textContent).toContain('查询中')
    await act(async () => host.querySelectorAll('button').forEach(b => b.click()))
    expect(load.mock.calls.map(c => c[1])).toEqual([3, 4, 5, 3])
    expect(cells[1].textContent).toContain('查询中')
    await act(async () => retry.resolve(rows(1.2345)))
    expect(cells.map(c => c.textContent)).toEqual(['¥1.2345', '¥1.2345', '暂无', '查询中'])
    expect(onSelect).not.toHaveBeenCalled()
    await act(async () => slow.resolve(rows(4)))
    expect(cells[3].textContent).toBe('¥4')
  })

  it('再次失败仍可重试，切换往来单位后旧重查不能回填', async () => {
    const late = deferRows()
    load.mockRejectedValueOnce(new Error()).mockResolvedValueOnce([]).mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error()).mockReturnValueOnce(late.promise).mockResolvedValue([])
    await grid(1)
    await act(async () => button()!.click())
    expect(button()?.textContent).toContain('重试')
    await act(async () => button()!.click())
    const signal = load.mock.calls[4][3] as AbortSignal
    await grid(2)
    expect(signal.aborted).toBe(true)
    await act(async () => late.resolve(rows(7)))
    expect(button()).toBeNull()
    expect(host.textContent).not.toContain('¥7')
  })

  it('切换后即使新请求没返回也不能点到原往来单位的价格', async () => {
    const next = deferRows()
    load.mockResolvedValueOnce(rows(1.2345)).mockReturnValueOnce(next.promise)
    await show(1)
    expect(button()?.textContent).toBe('¥1.2345')
    expect(load).toHaveBeenCalledTimes(1)
    const signal = load.mock.calls[0][3] as AbortSignal
    await show(2)
    expect(signal.aborted).toBe(true)
    act(() => button()?.click())
    expect(onSelect).not.toHaveBeenCalled()
    expect(button()).toBeNull()
    await act(async () => next.resolve(rows(5)))
    act(() => button()?.click())
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(5, rows(5)[0])
  })

  it('切回同一单位时先等新结果，迟到的响应和已关闭的读取都不恢复价格', async () => {
    const second = deferRows()
    const third = deferRows()
    load.mockResolvedValueOnce(rows(1)).mockReturnValueOnce(second.promise).mockReturnValueOnce(third.promise)
    await show(1)
    await show(2)
    await show(1)
    expect(button()).toBeNull()
    await act(async () => third.resolve(rows(3)))
    await act(async () => second.resolve(rows(2)))
    expect(button()?.textContent).toBe('¥3')
    await show(1, false)
    expect(button()).toBeNull()
    expect(load).toHaveBeenCalledTimes(3)
  })
})

it('采购单隐藏后取消查价，返回同一单时等待本轮报价再允许点选', async () => {
  const onSelect = vi.fn()
  const next = deferRows()
  purchases.mockResolvedValueOnce(rows(8.4)).mockReturnValueOnce(next.promise)
  function Line() {
    const history = useSupplierPriceHistory(1, [3])
    return <CustomerPriceHistoryHint history={history.get(3)} onSelect={onSelect} />
  }
  const show = (active: boolean) => act(async () => {
    root.render(<MemoryRouter initialEntries={['/purchase/new']}>
      <SectionVisibilityContext.Provider value={active}><Line /></SectionVisibilityContext.Provider>
    </MemoryRouter>)
  })
  await show(true)
  expect(host.querySelector('button')?.textContent).toBe('¥8.4')
  const signal = purchases.mock.calls[0][3] as AbortSignal
  await show(false)
  expect(signal.aborted).toBe(true)
  expect(host.querySelector('button')).toBeNull()
  await show(true)
  expect(purchases).toHaveBeenCalledTimes(2)
  expect(host.querySelector('button')).toBeNull()
  await act(async () => next.resolve(rows(12.34)))
  act(() => host.querySelector('button')?.click())
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(12.34, rows(12.34)[0])
})

it('销售不提供无法确认当前单位的旧价，保留采购原有换算提示', async () => {
  const onSelect = vi.fn()
  for (const [currentUnit, previous] of [['件', '箱'], ['包', '件'], ['件', ''], ['', ''], ['kg', 'KG']]) {
    await act(async () => {
      root.render(<CustomerPriceHistoryHint currentUnit={currentUnit} history={rows(25, previous)} onSelect={onSelect} />)
    })
    expect(host.querySelector('button')).toBeNull()
  }
  await act(async () => {
    root.render(<CustomerPriceHistoryHint showUnit history={rows(25, '箱')} onSelect={onSelect} />)
  })
  expect(host.querySelector('button')?.textContent).toBe('¥25/箱')
  act(() => host.querySelector('button')?.click())
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(25, rows(25, '箱')[0])
})
