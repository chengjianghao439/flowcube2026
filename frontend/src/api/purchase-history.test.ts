import { expect, test, vi } from 'vitest'
import { getSupplierPriceHistoryApi } from './purchase'

const api = vi.hoisted(() => ({ get: vi.fn() }))
vi.mock('./client', () => ({ payloadClient: api }))

test('采购历史报价声明理解换算证据，保留不可填入的原始记录和中止信号', async () => {
  const signal = new AbortController().signal
  const history = [{ orderId: 14, orderNo: 'PO-14', unitPrice: 0, baseUnitPrice: 10, conversionVerified: false }]
  api.get.mockResolvedValueOnce(history)
  const rows = await getSupplierPriceHistoryApi(9, 5, 1, signal)
  expect(api.get).toHaveBeenCalledWith('/purchase/supplier-price-history', {
    params: { supplierId: 9, productId: 5, limit: 1, quoteEvidence: 1 }, signal,
  })
  expect(rows).toBe(history)
})
