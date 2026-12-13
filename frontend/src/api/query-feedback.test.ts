// @vitest-environment jsdom
import { AxiosError } from 'axios'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { toast } from '@/lib/toast'
import apiClient from './client'
import { getProductApi, getProductsApi } from './products'
import { getPurchaseReturnDetailApi } from './returns'

vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }))

const adapter = apiClient.defaults.adapter
beforeEach(() => {
  vi.clearAllMocks()
  apiClient.defaults.adapter = async config => {
    throw new AxiosError('读取失败', 'ERR_BAD_REQUEST', config, undefined, {
      config, status: 404, statusText: 'Not found', headers: {}, data: { message: '查询记录不存在' },
    })
  }
})
afterEach(() => { apiClient.defaults.adapter = adapter })

test.each([
  ['商品列表', () => getProductsApi({ page: 1, pageSize: 20 })],
  ['采购退货详情', () => getPurchaseReturnDetailApi(12)],
] as const)('%s 的请求保留异常给原页重试，不再重复弹出全局错误', async (_, request) => {
  await expect(request()).rejects.toThrow('查询记录不存在')
  expect(toast.error).not.toHaveBeenCalled()
})

test('未自行接管错误的其他请求仍会提示', async () => {
  await expect(getProductApi(14)).rejects.toThrow('查询记录不存在')
  expect(toast.error).toHaveBeenCalledOnce()
})
