// @vitest-environment jsdom
import { afterEach, expect, test, vi } from 'vitest'
import { ApiClientError, payloadClient } from './client'
import { getAppUpdateLatestApi } from './appUpdate'

afterEach(() => vi.restoreAllMocks())

test('服务器明确告知暂无发布版本时返回空状态', async () => {
  vi.spyOn(payloadClient, 'get').mockRejectedValue(new ApiClientError({
    status: 404, message: '暂无发布版本', response: { success: false, message: '暂无发布版本', data: null },
  }))
  await expect(getAppUpdateLatestApi()).resolves.toBeNull()
})

test.each([[404, '找不到请求地址'], [503, '暂无发布版本']] as const)('其他错误原样报告 %s %s', async (status, message) => {
  const error = new ApiClientError({ status, message, response: { success: false, message, data: null } })
  vi.spyOn(payloadClient, 'get').mockRejectedValue(error)
  await expect(getAppUpdateLatestApi()).rejects.toBe(error)
})

test('不把缺版本的异常响应当作未发布', async () => {
  vi.spyOn(payloadClient, 'get').mockResolvedValue({ notes: 'missing' })
  await expect(getAppUpdateLatestApi()).rejects.toThrow()
})
