// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import apiClient from './client'
import { getAbcListApi, getAbcBasisApi, recomputeAbcApi } from './stockcheck'

afterEach(() => { vi.restoreAllMocks() })

function readPages(nextId = '3-2') {
  return vi.spyOn(apiClient, 'get').mockImplementation(async (_url, config) => {
    const page = (config?.params as { page?: number } | undefined)?.page ?? 1
    const data = {
      list: [{ id: page, productId: page, warehouseId: 7 }],
      pagination: { page, pageSize: 1, total: 2 },
      snapshotId: page === 1 ? '3-2' : nextId,
    }
    return { config, data: { success: true, data } } as never
  })
}

const filter = { warehouseId: 7, abcClass: 'B', keyword: '缓冲' }

it('首批即采用分页协议，续读绑定仓库、筛选和首批分档版本', async () => {
  const get = readPages()
  const result = await getAbcListApi(filter)
  expect(get.mock.calls[0][1]?.params).toMatchObject({ ...filter, page: 1, pageSize: 500 })
  expect(get.mock.calls[1][1]?.params).toEqual({ ...filter, page: 2, pageSize: 1, snapshotId: '3-2' })
  expect(result).toMatchObject({ list: [{ id: 1 }, { id: 2 }], snapshotId: '3-2', truncated: false })
})

it('同样行数重算后不拼接两个版本', async () => {
  readPages('7-2')
  await expect(getAbcListApi(filter)).rejects.toThrow('列表数据已变化')
})

it('其他列表仍按 200 条起读，分档在首批返回前取消不会续读', async () => {
  const get = readPages()
  const { payloadClient } = await import('./client')
  await payloadClient.get('/products', { params: { page: 1 } })
  expect(get.mock.calls[0][1]?.params).toEqual({ page: 1, pageSize: 200 })
  get.mockClear()
  const controller = new AbortController()
  const request = getAbcListApi(filter, controller.signal)
  controller.abort()
  await expect(request).rejects.toMatchObject({ name: 'AbortError' })
  expect(get).toHaveBeenCalledTimes(1)
  expect(get.mock.calls[0][1]?.signal).toBe(controller.signal)
})

it('重算只查本仓保存口径，附版本提交，不自动换服务重发', async () => {
  const basis = { warehouseId: 8, metricType: 'stock_value', windowDays: null, mixed: false, version: '8:1:12' }
  const get = vi.spyOn(apiClient, 'get').mockImplementation(async (_url, config) => ({ config, data: { success: true, data: basis } }) as never)
  const { signal } = new AbortController()
  expect(await getAbcBasisApi(8, signal)).toEqual(basis)
  expect(get).toHaveBeenCalledExactlyOnceWith('/stockcheck/abc/basis', expect.objectContaining({
    params: { warehouseId: 8 }, signal, automaticReplay: false, _erpApiFallbackTried: true, skipGlobalError: true,
  }))
  const post = vi.spyOn(apiClient, 'post').mockResolvedValue({ data: { success: true, data: { classified: 1 } } })
  const body = { warehouseId: 8, metricType: 'stock_value', expectedVersion: '8:1:12' }
  await recomputeAbcApi(body)
  expect(post).toHaveBeenCalledExactlyOnceWith('/stockcheck/abc/recompute', body, expect.objectContaining({
    automaticReplay: false, _erpApiFallbackTried: true,
  }))
})
