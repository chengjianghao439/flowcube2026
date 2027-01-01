// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import apiClient from './client'
import { getInventoryAgingApi } from './inventory'

const filter = { page: 1, warehouseId: 7, keyword: '缓冲', staleDays: 120 }
afterEach(() => { vi.restoreAllMocks() })

function readPages(nextId: string | null = 'age-1') {
  return vi.spyOn(apiClient, 'get').mockImplementation(async (_url, config) => {
    const page = (config?.params as { page?: number } | undefined)?.page ?? 1
    const data = {
      list: [{ id: page + '-7', productId: page, warehouseId: 7 }],
      pagination: { page, pageSize: 1, total: 2 }, buckets: [{ totalValue: 100 }],
      snapshotId: page === 1 ? 'age-1' : nextId ?? undefined,
    }
    return { config, data: { success: true, data } } as never
  })
}

it('存放明细从首批申请固定结果，按服务返回的批量、版本和原查询续读', async () => {
  const get = readPages()
  const result = await getInventoryAgingApi(filter)
  expect(get.mock.calls[0][1]?.params).toEqual({ ...filter, pageSize: 500, readMode: 'snapshot' })
  expect(get.mock.calls[1][1]?.params).toEqual({ ...filter, page: 2, pageSize: 1, readMode: 'snapshot', snapshotId: 'age-1' })
  expect(result).toMatchObject({ list: [{ id: '1-7' }, { id: '2-7' }], buckets: [{ totalValue: 100 }], truncated: false })
})

it.each(['age-2', null])('版本变更或缺失拒绝拼接 %s', async nextId => {
  readPages(nextId)
  await expect(getInventoryAgingApi(filter)).rejects.toThrow('列表数据已变化')
})

it('切换标签取消请求后不继续拉取第二批', async () => {
  const get = readPages()
  const controller = new AbortController()
  const request = getInventoryAgingApi(filter, controller.signal)
  controller.abort()
  await expect(request).rejects.toMatchObject({ name: 'AbortError' })
  expect(get).toHaveBeenCalledTimes(1)
  expect(get.mock.calls[0][1]?.signal).toBe(controller.signal)
})
