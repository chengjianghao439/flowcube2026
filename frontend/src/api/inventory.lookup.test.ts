import { afterEach, expect, test, vi } from 'vitest'
import { queryInventoryByBarcodeApi, queryInventoryByLocationApi, queryInventoryByRackApi, queryInventoryByProductKeywordApi } from './inventory'

const get = vi.hoisted(() => vi.fn())
vi.mock('./client', () => ({ payloadClient: { get } }))
afterEach(() => { get.mockReset() })

test.each([
  [queryInventoryByBarcodeApi, 'barcode', 'barcode'],
  [queryInventoryByRackApi, 'rack', 'code'],
  [queryInventoryByLocationApi, 'location', 'code'],
  [queryInventoryByProductKeywordApi, 'product', 'keyword'],
] as const)('库存查询携带设备端标识和同一取消信号（用例 %#）', async (read, name, key) => {
  const signal = new AbortController().signal
  await read('Q5', signal)
  expect(get).toHaveBeenCalledExactlyOnceWith('/inventory/query-by-' + name, expect.objectContaining({
    params: expect.objectContaining({ [key]: 'Q5' }),
    headers: { 'X-Client': 'pda' }, signal, skipGlobalError: true,
  }))
})
