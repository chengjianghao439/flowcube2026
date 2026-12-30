import { expect, test, vi } from 'vitest'
import {
  approveStockInitBatchApi, cancelStockInitBatchApi, completeStockInitBatchApi,
  rejectStockInitBatchApi, requestStockInitApprovalApi, revokeStockInitApprovalApi,
} from './stock-init'

const post = vi.hoisted(() => vi.fn())
vi.mock('./client', () => ({ payloadClient: { post } }))

test('期初六个动作显式绑定页面读取的版本，保留理由、PDA 标识和原请求键', async () => {
  const version = '1'.repeat(64)
  const body = { expectedReviewVersion: version }
  const config = { automaticReplay: false, skipGlobalError: true }
  const headers = { 'X-Client': 'pda' }
  await requestStockInitApprovalApi(19, version)
  await approveStockInitBatchApi(19, version)
  await rejectStockInitBatchApi(19, '待复核', version)
  await revokeStockInitApprovalApi(19, '重新清点', version)
  await cancelStockInitBatchApi(19, version)
  await completeStockInitBatchApi(19, 'key-1', version)
  expect(post.mock.calls).toEqual([
    ['/import/stock-batches/19/request-approval', body, { ...config, headers }],
    ['/import/stock-batches/19/approve', body, config],
    ['/import/stock-batches/19/reject', { ...body, reason: '待复核' }, config],
    ['/import/stock-batches/19/revoke-approval', { ...body, reason: '重新清点' }, config],
    ['/import/stock-batches/19/cancel', body, config],
    ['/import/stock-batches/19/complete', body, { ...config, headers: { ...headers, 'X-Request-Key': 'key-1' } }],
  ])
})
