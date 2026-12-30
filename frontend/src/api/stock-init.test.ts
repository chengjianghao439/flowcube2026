import { expect, test, vi } from 'vitest'
import {
  getErpStockInitBatchesApi, getPendingStockInitBatchesApi, confirmStockInitScanBarcodeApi, verifyStockInitItemApi,
  approveStockInitBatchApi, cancelStockInitBatchApi, completeStockInitBatchApi,
  rejectStockInitBatchApi, requestStockInitApprovalApi, revokeStockInitApprovalApi,
} from './stock-init'

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }))
vi.mock('./client', () => ({ payloadClient: { get, post } }))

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
    ['/import/stock-batches/19/complete', { ...body, receiptVersion: 1 }, { ...config, headers: { ...headers, 'X-Request-Key': 'key-1' } }],
  ])
})

test('期初请求携带首次派发的登录、服务器和仓库代次，不能被通用配置替换动作头', async () => {
  post.mockClear()
  const config = {
    _apiBaseRevision: 12, _authSessionGeneration: 23, _pdaBindingGeneration: 30,
    _pdaWarehouseId: 4, _hasPdaWarehouseSnapshot: true,
  }
  const signal = new AbortController().signal
  await getPendingStockInitBatchesApi({ ...config, signal })
  expect(get).toHaveBeenCalledWith('/import/stock-batches/pending', { ...config, signal })
  await verifyStockInitItemApi(19, 21, { expectedFormalVersion: 'v2' }, 'verify', config)
  await confirmStockInitScanBarcodeApi(19, 30, 'I000020', config)
  await requestStockInitApprovalApi(19, 'review', config)
  await completeStockInitBatchApi(19, 'post', 'review', config)
  expect(post).toHaveBeenCalledTimes(4)
  expect(post.mock.calls[0][1]).toEqual({ expectedFormalVersion: 'v2', receiptVersion: 1 })
  expect(post.mock.calls[0][2].automaticReplay).toBe(false)
  expect(post.mock.calls[3][1]).toEqual({ expectedReviewVersion: 'review', receiptVersion: 1 })
  for (const [, , options] of post.mock.calls) {
    expect(options).toMatchObject({ ...config, headers: { 'X-Client': 'pda' }, skipGlobalError: true })
  }
  expect(post.mock.calls[0][2].headers['X-Request-Key']).toBe('verify')
  expect(post.mock.calls[3][2].headers['X-Request-Key']).toBe('post')
})

test('期初核实与落账在本地阻止空白及超长请求键，合法边界保留原键', async () => {
  post.mockClear()
  for (const key of ['', '   ', 'k'.repeat(129)]) {
    await expect(verifyStockInitItemApi(3, 4, { expectedFormalVersion: 'v1' }, key)).rejects.toThrow('请求键')
    await expect(completeStockInitBatchApi(3, key, 'review')).rejects.toThrow('请求键')
  }
  expect(post).not.toHaveBeenCalled()
  const valid = 'x'.repeat(128)
  await verifyStockInitItemApi(3, 4, { expectedFormalVersion: 'v2' }, valid)
  await completeStockInitBatchApi(3, valid, 'review')
  expect(post.mock.calls.map(([, , opts]) => opts.headers['X-Request-Key'])).toEqual([valid, valid])
})

test('ERP 期初读取传递取消信号，四个审批动作固定操作范围和禁止自动重发', async () => {
  get.mockClear()
  post.mockClear()
  const config = { _operatorAccessRevision: 3, _authSessionGeneration: 101, _apiBaseRevision: 8, _erpApiFallbackTried: true }
  const signal = new AbortController().signal
  await getErpStockInitBatchesApi({ status: 5 }, { ...config, signal })
  expect(get).toHaveBeenCalledExactlyOnceWith('/import/stock-batches', expect.objectContaining({
    params: { status: 5 }, ...config, signal,
  }))
  const version = 'b'.repeat(64)
  await approveStockInitBatchApi(3, version, config)
  await rejectStockInitBatchApi(3, '重新核对', version, config)
  await revokeStockInitApprovalApi(3, '退回', version, config)
  await cancelStockInitBatchApi(3, version, config)
  expect(post).toHaveBeenCalledTimes(4)
  for (const [, body, options] of post.mock.calls) {
    expect(body.expectedReviewVersion).toBe(version)
    expect(options).toMatchObject({ ...config, automaticReplay: false, skipGlobalError: true })
  }
})
