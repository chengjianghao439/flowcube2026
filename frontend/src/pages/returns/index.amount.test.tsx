// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { expect, test, vi } from 'vitest'
import ReturnsPage from './index'

const mocks = vi.hoisted(() => ({ list: vi.fn() }))
vi.mock('@/hooks/usePermission', () => ({ usePermission: () => ({ can: (permission: string) => permission === 'return.order.view' }) }))
vi.mock('@/api/returns', () => ({ getSaleReturnsApi: mocks.list, getPurchaseReturnsApi: mocks.list,
  confirmSaleReturnApi: vi.fn(), cancelSaleReturnApi: vi.fn(), confirmPurchaseReturnApi: vi.fn(), cancelPurchaseReturnApi: vi.fn() }))
vi.mock('./ReturnQueryDialog', () => ({ default: () => null }))
vi.mock('@/components/print/OrderPrintOverlay', () => ({ OrderPrintOverlay: () => null }))

function Position() {
  const { search, hash } = useLocation()
  return <output data-search={search} data-fragment={hash} />
}

async function page(path: string, rows: object[], check: (host: HTMLElement) => void) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  mocks.list.mockResolvedValue({ list: rows, pagination: { total: rows.length } })
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  try {
    await act(async () => root.render(<QueryClientProvider client={cache}><MemoryRouter initialEntries={[path]}><Position /><ReturnsPage /></MemoryRouter></QueryClientProvider>))
    await act(async () => { await new Promise(r => setTimeout(r, 20)) })
    check(host)
  } finally {
    await act(async () => { root.unmount(); await new Promise(r => setTimeout(r, 5)) })
    cache.clear()
    host.remove()
  }
}

test.each(['/returns/sale', '/returns/purchase'])('%s 补默认日期保留来源和页内定位', async path => {
  await page(path + '?keyword=RT#return-list', [], host => {
    const output = host.querySelector('output[data-search]')!
    const params = new URLSearchParams(output.getAttribute('data-search')!)
    expect(params.get('keyword')).toBe('RT')
    expect(params.get('startDate')).toBeTruthy()
    expect(params.get('endDate')).toBeTruthy()
    expect(output.getAttribute('data-fragment')).toBe('#return-list')
  })
})

test('来源退货列表直接显示本单四位净额，按状态解释预计与实际，不把半分钱显示成一分钱', async () => {
  await page('/returns/sale', [
    { id: 1, returnNo: 'SR1', commercialModel: 'kit-v1', totalAmount: 0.005, status: 3, statusName: '已执行' },
    { id: 2, returnNo: 'SR2', commercialModel: 'kit-v1', totalAmount: 0, status: 2, statusName: '已确认' },
    { id: 3, returnNo: 'SR3', commercialModel: 'kit-v1', totalAmount: 10000.005, status: 1, statusName: '草稿' },
    { id: 4, returnNo: 'SR4', commercialModel: 'kit-v1', totalAmount: 0.005, status: 4, statusName: '已取消' },
  ], host => {
    expect(host.textContent).toContain('¥0.0050')
    expect(host.textContent).toContain('¥0.0000')
    expect(host.textContent).toContain('¥10000.0050')
    expect(host.querySelector('[title="本单实际净冲减"]')?.textContent).toBe('¥0.0050（待核）')
    expect(host.querySelectorAll('[title="预计最多冲减；合格入仓完成后确定实际净额"]')).toHaveLength(2)
    expect(host.querySelector('[title="已取消退货单原金额"]')?.textContent).toBe('¥0.0050（待核）')
  })
})

test('普通销售与采购退货保持原两位金额格式', async () => {
  for (const path of ['/returns/sale', '/returns/purchase']) {
    await page(path, [{ id: 1, returnNo: 'R1', totalAmount: 12345.005, status: 3, statusName: '已执行' }], host => {
      expect(host.textContent).toContain('¥12,345.01')
      expect(host.querySelector('[title="本单实际净冲减"]')).toBeNull()
    })
  }
})

test.each(['/returns/sale', '/returns/purchase'])('退货列表 %s 退货单号与创建时间独立分列显示', async path => {
  await page(path, [{ id: 1, returnNo: 'R1', totalAmount: 0, status: 1, createdAt: '2026-11-12 09:30:00' }], host => {
    expect(host.querySelector('thead th[data-column-key="returnNo"]')?.textContent).toContain('退货单号')
    expect(host.querySelector('thead th[data-column-key="createdAt"]')?.textContent).toContain('创建时间')
    expect(host.querySelector('tbody td[data-column-key="returnNo"]')?.textContent).toContain('R1')
    expect(host.querySelector('tbody td[data-column-key="createdAt"]')?.textContent).toContain('09:30')
  })
})
