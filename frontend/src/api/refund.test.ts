// @vitest-environment jsdom
import { expect, it } from 'vitest'
import { apiClient } from './clientBase'
import { createRefundApi, executeRefundApi, getRefundDetailApi } from './refund'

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

it('详情请求出账核对信息，执行同时带原确认版本、请求键和会话约束', async () => {
  const adapter = apiClient.defaults.adapter
  const requests: unknown[] = []
  try {
    apiClient.defaults.adapter = async config => {
      requests.push([config.url, config.params, config.data, config.headers.get('X-Request-Key'), config.automaticReplay, config.skipGlobalError])
      return { status: 200, statusText: 'OK', config, headers: {}, data: { success: true, data: { id: 71 } } }
    }
    const version = 'a'.repeat(64)
    await getRefundDetailApi(71)
    await executeRefundApi(71, 'execute-71', { skipGlobalError: true }, version)
    expect(requests[0]).toEqual(['/refunds/71', { trace: 1 }, undefined, undefined, undefined, undefined])
    expect(requests[1]).toEqual(['/refunds/71/execute', undefined, JSON.stringify({ expectedVersion: version }), 'execute-71', false, true])
  } finally {
    apiClient.defaults.adapter = adapter
  }
})
