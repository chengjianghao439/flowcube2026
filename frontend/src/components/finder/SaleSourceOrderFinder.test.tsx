// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { SaleSourceOrderFinder } from './SaleSourceOrderFinder'
import { getSaleReturnSourceOrdersApi, type SaleReturnSourceOrderOption } from '@/api/returns'
import { ApiClientError } from '@/api/client'

vi.mock('@/api/returns', () => ({ getSaleReturnSourceOrdersApi: vi.fn() }))

const orderOption = (id = 1, overrides: Partial<SaleReturnSourceOrderOption> = {}): SaleReturnSourceOrderOption => ({
  id,
  orderNo: `SO20261222000${id}`,
  customerId: 10 + id,
  customerName: `客户${id}`,
  warehouseId: 1,
  warehouseName: '一号示范仓',
  status: 4,
  statusName: '已出库',
  commercialModel: null,
  totalAmount: 1200,
  returnableLineCount: 2,
  createdAt: '2026-12-22 10:00:00',
  ...overrides,
})

let host: HTMLDivElement
let root: Root
let cache: QueryClient
const close = vi.fn()
const confirm = vi.fn()

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  cache = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  close.mockReset()
  confirm.mockReset()
  vi.mocked(getSaleReturnSourceOrdersApi).mockReset()
  vi.mocked(getSaleReturnSourceOrdersApi).mockResolvedValue({
    list: [orderOption(1), orderOption(2, { customerName: '华南商贸', warehouseName: '二号华东仓', returnableLineCount: 1 })],
    pagination: { page: 1, pageSize: 100, total: 2 },
  })
})

afterEach(async () => {
  await act(async () => { root.unmount() })
  cache.clear()
  host.remove()
})

const row = (id = 1) => document.body.querySelector<HTMLElement>(`[data-finder-key="${id}"]`)
const button = (label: string) => [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === label)

describe('SaleSourceOrderFinder', () => {
  test('renders returnable sale orders filtered by customer and confirms once', async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={cache}>
          <SaleSourceOrderFinder open onClose={close} onConfirm={confirm} customerId={11} customerName="客户1" />
        </QueryClientProvider>,
      )
    })
    await vi.waitFor(() => expect(row(1)).toBeTruthy())
    expect(vi.mocked(getSaleReturnSourceOrdersApi)).toHaveBeenCalledWith(
      { page: 1, pageSize: 100, customerId: 11 },
      undefined,
    )
    expect(document.body.textContent).toContain('客户：客户1')
    expect(document.body.textContent).toContain('订单仓库')
    expect(document.body.textContent).toContain('全单可退项')
    expect(document.body.textContent).not.toContain('出库仓库')
    expect(row(1)?.textContent).toContain('一号示范仓')
    expect(document.body.textContent).toContain('SO202612220001')
    expect(document.body.textContent).toContain('2 项')
    expect(document.body.textContent).toContain('共 2 个销售单')
    expect(button('确认选择')?.disabled).toBe(true)

    await act(async () => { row(1)!.click() })
    expect(button('确认选择')?.disabled).toBe(false)
    expect(document.body.textContent).toContain('SO202612220001 · 客户1')

    await act(async () => { button('确认选择')!.click() })
    expect(confirm).toHaveBeenCalledOnce()
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ id: 1, orderNo: 'SO202612220001' }))
    expect(close).toHaveBeenCalledOnce()
  })

  test('shows permission error on 403 and recovers on retry', async () => {
    vi.mocked(getSaleReturnSourceOrdersApi).mockRejectedValueOnce(new ApiClientError({ status: 403, message: '缺少退货单创建权限' }))
    await act(async () => {
      root.render(
        <QueryClientProvider client={cache}>
          <SaleSourceOrderFinder open onClose={close} onConfirm={confirm} />
        </QueryClientProvider>,
      )
    })
    await vi.waitFor(() => expect(document.body.textContent).toContain('没有退货单创建权限'))
    expect(button('确认选择')?.disabled).toBe(true)

    vi.mocked(getSaleReturnSourceOrdersApi).mockResolvedValueOnce({
      list: [orderOption(3)],
      pagination: { page: 1, pageSize: 100, total: 1 },
    })
    await act(async () => { button('重试')!.click() })
    await vi.waitFor(() => expect(row(3)).toBeTruthy())
    await act(async () => { row(3)!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ id: 3, orderNo: 'SO202612220003' }))
  })
})
