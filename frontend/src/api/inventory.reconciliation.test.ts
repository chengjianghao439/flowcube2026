import { afterEach, expect, test, vi } from 'vitest'
import { payloadClient } from './client'
import { resyncStockApi } from './inventory'

afterEach(() => vi.restoreAllMocks())

test('校正只发送对账版本并绑定原服务器，不自动重试写入', async () => {
  const post = vi.spyOn(payloadClient, 'post').mockResolvedValue({ ok: true })
  const version = 'a'.repeat(64)
  await resyncStockApi(version, { baseURL: '/fixed/api', _authSessionGeneration: 7, _operatorAccessRevision: 9 })
  expect(post).toHaveBeenCalledExactlyOnceWith('/inventory/resync-stock', { reviewVersion: version }, expect.objectContaining({
    baseURL: '/fixed/api', _authSessionGeneration: 7, _operatorAccessRevision: 9, automaticReplay: false, skipGlobalError: true,
  }))
})

test.each(['', 'bad', 'a'.repeat(63), 'A'.repeat(64)])('版本不完整时禁止降级到旧校正 %s', async version => {
  const post = vi.spyOn(payloadClient, 'post').mockResolvedValue({})
  await expect(resyncStockApi(version)).rejects.toThrow('对账版本')
  expect(post).not.toHaveBeenCalled()
})
