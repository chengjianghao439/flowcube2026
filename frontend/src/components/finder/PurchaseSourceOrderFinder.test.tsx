// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { PurchaseSourceOrderFinder } from './PurchaseSourceOrderFinder'
import { getPurchaseReturnSourceOrdersApi, type PurchaseReturnSourceOrderOption } from '@/api/returns'
import { ApiClientError } from '@/api/client'

vi.mock('@/api/returns', () => ({ getPurchaseReturnSourceOrdersApi: vi.fn() }))

const orderOption = (id = 1, overrides: Partial<PurchaseReturnSourceOrderOption> = {}): PurchaseReturnSourceOrderOption => ({
  id,
  orderNo: `PC20261222000${id}`,
  supplierId: 10 + id,
  supplierName: `供应商${id}`,
  warehouseId: 1,
  warehouseName: '一号示范仓',
  status: 3,
  statusName: '已完成',
  totalAmount: 960,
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
  vi.mocked(getPurchaseReturnSourceOrdersApi).mockReset()
  vi.mocked(getPurchaseReturnSourceOrdersApi).mockResolvedValue({
    list: [orderOption(1), orderOption(2, { supplierName: '华东包装', warehouseName: '二号华东仓', returnableLineCount: 1 })],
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

describe('PurchaseSourceOrderFinder', () => {
  test('renders returnable purchase orders, selects row, and confirms once', async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={cache}>
          <PurchaseSourceOrderFinder open onClose={close} onConfirm={confirm} warehouseId={1} productId={5} unit="个" />
        </QueryClientProvider>,
      )
    })
    await vi.waitFor(() => expect(row(1)).toBeTruthy())
    expect(vi.mocked(getPurchaseReturnSourceOrdersApi)).toHaveBeenCalledWith(
      { page: 1, pageSize: 100, warehouseId: 1, productId: 5, unit: '个' },
      undefined,
    )
    expect(document.body.textContent).toContain('PC202612220001')
    expect(document.body.textContent).toContain('2 项')
    expect(document.body.textContent).toContain('共 2 个采购单')
    expect(button('确认选择')?.disabled).toBe(true)

    await act(async () => { row(1)!.click() })
    expect(button('确认选择')?.disabled).toBe(false)
    expect(document.body.textContent).toContain('PC202612220001 · 供应商1')

    await act(async () => { button('确认选择')!.click() })
    expect(confirm).toHaveBeenCalledOnce()
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ id: 1, orderNo: 'PC202612220001' }))
    expect(close).toHaveBeenCalledOnce()
  })

  test('shows permission error on 403 and recovers on retry', async () => {
    vi.mocked(getPurchaseReturnSourceOrdersApi).mockRejectedValueOnce(new ApiClientError({ status: 403, message: '缺少退货单创建权限' }))
    await act(async () => {
      root.render(
        <QueryClientProvider client={cache}>
          <PurchaseSourceOrderFinder open onClose={close} onConfirm={confirm} />
        </QueryClientProvider>,
      )
    })
    await vi.waitFor(() => expect(document.body.textContent).toContain('没有退货单创建权限'))
    expect(button('确认选择')?.disabled).toBe(true)

    vi.mocked(getPurchaseReturnSourceOrdersApi).mockResolvedValueOnce({
      list: [orderOption(3)],
      pagination: { page: 1, pageSize: 100, total: 1 },
    })
    await act(async () => { button('重试')!.click() })
    await vi.waitFor(() => expect(row(3)).toBeTruthy())
    await act(async () => { row(3)!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ id: 3, orderNo: 'PC202612220003' }))
  })
})
