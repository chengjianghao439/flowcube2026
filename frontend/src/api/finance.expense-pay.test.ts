// @vitest-environment jsdom
import { afterEach, expect, test } from 'vitest'
import type { AxiosAdapter, InternalAxiosRequestConfig } from 'axios'
import client from './client'
import { payExpenseClaimApi } from './finance'
const adapter = client.defaults.adapter
afterEach(() => { client.defaults.adapter = adapter })

test('费用普通付款保留原请求键并支持跳过全局错误拦截', async () => {
  const requests: InternalAxiosRequestConfig[] = []
  client.defaults.adapter = (async config => {
    requests.push(config)
    return { data: { success: true, data: { id: 81, status: 4, amount: 300 } }, status: 200, statusText: 'OK', headers: {}, config }
  }) satisfies AxiosAdapter
  expect(await payExpenseClaimApi(81, { accountId: 12 }, 'original-key', { skipGlobalError: true })).toEqual({ id: 81, status: 4, amount: 300 })
  expect(JSON.parse(String(requests[0].data))).toEqual({ accountId: 12 })
  expect(requests[0].headers.get('X-Request-Key')).toBe('original-key')
  expect(requests[0].skipGlobalError).toBe(true)
})
