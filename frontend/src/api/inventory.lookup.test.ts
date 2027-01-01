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

test('找货和位置查询第一页限制明细，并按服务端分页参数透传，不走列表取齐', async () => {
  const signal = new AbortController().signal
  await queryInventoryByProductKeywordApi('轨道', signal)
  await queryInventoryByRackApi('A1', signal)
  await queryInventoryByLocationApi('A1-01', signal)
  await queryInventoryByLocationApi('A1-01', signal, { page: 3, pageSize: 10 })
  await queryInventoryByRackApi('A1', signal, { page: 4, pageSize: 10 })
  expect(get.mock.calls.map(([, config]) => config.params)).toEqual([
    { keyword: '轨道', page: 1, pageSize: 10 },
    { code: 'A1', page: 1, pageSize: 10 },
    { code: 'A1-01', page: 1, pageSize: 10 },
    { code: 'A1-01', page: 3, pageSize: 10 },
    { code: 'A1', page: 4, pageSize: 10 },
  ])
  for (const [, config] of get.mock.calls) expect(config).toMatchObject({ listMode: 'paged', signal })
})

test('按商品翻页只使用商品编号，不重复关键词或特定仓库', async () => {
  const signal = new AbortController().signal
  const { queryInventoryProductPageApi } = await import('./inventory')
  await queryInventoryProductPageApi(81, { page: 15, pageSize: 10 }, signal)
  expect(get).toHaveBeenCalledExactlyOnceWith('/inventory/query-by-product', {
    params: { productId: 81, page: 15, pageSize: 10 }, signal,
    listMode: 'paged', headers: { 'X-Client': 'pda' }, skipGlobalError: true,
  })
})
