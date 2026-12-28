// @vitest-environment jsdom
import { expect, it } from 'vitest'
import { apiClient } from './clientBase'
import { createRefundApi, executeRefundApi } from './refund'

it('退款创建和执行携带明确的原请求键，不通过通用客户端自动重放写入', async () => {
  const adapter = apiClient.defaults.adapter
  const requests: unknown[] = []
  try {
    apiClient.defaults.adapter = async config => {
      requests.push([config.url, config.headers.get('X-Request-Key'), config.automaticReplay])
      return { status: 200, statusText: 'OK', config, headers: {}, data: { success: true, data: { id: 71 } } }
    }
    const form = { saleOrderNo: 'SYN-1', amount: 20, accountId: 3, refundDate: '2026-12-17' }
    await createRefundApi(form, 'draft-1')
    await createRefundApi(form, 'draft-1')
    await executeRefundApi(71, 'execute-71')
    expect(requests).toEqual([
      ['/refunds', 'draft-1', false], ['/refunds', 'draft-1', false], ['/refunds/71/execute', 'execute-71', false],
    ])
  } finally {
    apiClient.defaults.adapter = adapter
  }
})
