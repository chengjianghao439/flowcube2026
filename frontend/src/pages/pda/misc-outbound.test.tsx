// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { expect, test, vi } from 'vitest'
import PdaMiscOutboundPage from './misc-outbound'

const api = vi.hoisted(() => ({ execute: vi.fn(), lookup: vi.fn() }))
vi.mock('@/api/stock-outbound', () => ({
  executeStockOutboundOrderApi: api.execute,
  getPendingStockOutboundOrdersApi: async () => ({ total: 1, list: [{
    id: 1, orderNo: 'OUT001', warehouseId: 2, warehouseName: '测试仓', reasonLabel: '领用',
    items: [{ id: 3, productId: 4, productName: '样品', requiredQty: 1, unit: '件' }],
  }] }),
}))
vi.mock('@/api/inventory', () => ({ getContainerByBarcodeApi: api.lookup }))
vi.mock('@/hooks/usePdaRole', () => ({ usePdaRole: () => ({ can: () => true }) }))
vi.mock('@/components/pda/PdaScanner', () => ({
  default: ({ onScan }: { onScan: (raw: string) => Promise<void> }) =>
    <button onClick={() => void onScan('I123')}>测试扫码</button>,
}))

test.each([true, false])('扣减量可清空重填，错误不代改，合法值才可确认（允许小数 %s）', async allowDecimalQty => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const button = (label: string) => [...host.querySelectorAll('button')].find(b => b.textContent?.includes(label))!
  api.lookup.mockResolvedValue({ containerId: 12, productId: 4, barcode: 'I123', warehouseId: 2, remainingQty: 5, allowDecimalQty })
  try {
    await act(async () => root.render(<QueryClientProvider client={qc}><MemoryRouter><PdaMiscOutboundPage /></MemoryRouter></QueryClientProvider>))
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 15)) })
    await act(async () => button('OUT001').click())
    await act(async () => button('测试扫码').click())
    const input = host.querySelector<HTMLInputElement>('input[aria-label="I123 扣减数量"]')!
    const edit = async (value: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
      expect(input.value).toBe(value)
    }
    await edit('')
    expect(button('确认其他出库')).toBeUndefined()
    expect(input.inputMode).toBe(allowDecimalQty ? 'decimal' : 'numeric')
    for (const v of ['0', '1.123', '8']) {
      await edit(v)
      expect(input.getAttribute('aria-invalid')).toBe('true')
    }
    await edit('2')
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(host.textContent).toContain('超过本行应出数量')
    await edit('0.5')
    expect(input.getAttribute('aria-invalid')).toBe(String(!allowDecimalQty))
    await edit('1')
    expect(button('确认其他出库').disabled).toBe(false)
    expect(api.execute).not.toHaveBeenCalled()
  } finally {
    await act(async () => root.unmount())
    host.remove()
    qc.clear()
  }
})
