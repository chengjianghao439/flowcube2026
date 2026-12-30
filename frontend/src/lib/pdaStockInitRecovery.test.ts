// @vitest-environment jsdom
import { createHash } from 'node:crypto'
import { expect, test } from 'vitest'
import { assertReceiptIdentity } from '@/hooks/useCriticalPdaAction'
import type { PendingRequestRecord } from '@/hooks/usePendingRequests'
import type { OperationRequestStatus } from '@/api/operation-requests'
import { assertInitFailure, readInitWork, type InitVerification } from './pdaStockInitRecovery'
import { resolveQuerySpec } from '@/pages/pda/pending-requests'

const batch = { batchId: 42, batchNo: 'INIT-TEST', warehouseId: 8 }
const post = { ...batch, kind: 'complete', expectedReviewVersion: 'a'.repeat(64) }
const verify: InitVerification = {
  ...batch, kind: 'verify', itemId: 12, productCode: 'PART-4', unit: '件',
  keptQuantities: [0.2, 0.3],
  payload: {
    expectedFormalVersion: 'v3', existingScans: [{ containerId: 23, qty: 0.1, reverified: true }],
    missingScans: [{ containerId: 19, reason: '现场未见', reverified: false }],
    newContainers: [{ locationId: 36, qty: 3.14 }], keepScanIds: [551, 342], confirmZero: false, zeroReason: null,
  },
}
const terminal = (status: 'failed' | 'success', type: string, id: number, data: unknown = null): OperationRequestStatus =>
  ({ status, data, message: '', resourceId: id, resourceType: type })
const verifyData = {
  batchId: 42, itemId: 12, verifiedQty: 3.74, zeroConfirmed: false, printJobIds: [8],
  createdBarcodes: [{ containerId: 900, barcode: 'I009800', locationCode: 'A-01', qty: 3.14, printJobId: 8 }],
}
const posted = { id: 42, status: 3, batchNo: batch.batchNo }
const record = (body: typeof post | typeof verify): PendingRequestRecord => {
  const itemId = 'itemId' in body ? body.itemId : undefined
  const action = 'stock_init.' + body.kind + '.' + (itemId ?? body.batchId)
  return {
    label: '期初核对', createdAt: new Date().toISOString(), requestKey: 'original-key', requestFingerprint: 'f'.repeat(64),
    action, requestAction: action, deviceCode: 'LOCAL', deviceWarehouseId: body.warehouseId, endpoint: 'http://localhost/api',
    metadata: { taskId: body.batchId, itemId, requestBody: body },
  }
}

for (const [original, receipt] of [
  [record(verify), terminal('success', 'stock_init_item', 12, verifyData)],
  [record(post), terminal('success', 'stock_init_batch', 42, posted)],
] as const) {
  test(original.action + ' 只按原键、原单、原设备仓核对，不接受错单或缺失来源的终态', () => {
    expect(resolveQuerySpec(original)).toEqual({ queryAction: original.action })
    const check = (result: OperationRequestStatus) => assertReceiptIdentity(original, result, 'lookup')
    check(receipt)
    check({ status: 'not_found', message: '', data: null })
    assertReceiptIdentity(original, { status: 'success', message: '', data: receipt.data })
    for (const status of ['success', 'failed'] as const) {
      for (const wrong of [{ resourceType: 'other' }, { resourceId: 5 }, { resourceId: undefined }, { resourceType: null }]) {
        expect(() => check({ ...receipt, status, ...wrong })).toThrow()
      }
    }
    expect(() => check({ ...receipt, status: 'failed' })).toThrow()
    expect(() => check({ ...receipt, data: null })).toThrow()
    expect(() => check({ status: 'not_found', data: receipt.data, message: '' })).toThrow()
    for (const invalid of [
      { requestAction: 'stock_init' }, { requestFingerprint: '' }, { deviceWarehouseId: 3 }, { deviceCode: null },
      { endpoint: '' }, { unverifiedOwner: true }, { metadata: { ...original.metadata, taskId: 500 } },
    ]) {
      const wrong = { ...original, ...invalid }
      expect(resolveQuerySpec(wrong).queryAction).toBe('')
      expect(() => assertReceiptIdentity(wrong, receipt, 'lookup')).toThrow()
    }
  })
}

test('落账回执核对批号与已完成状态，核实回执核对明细、逐箱合计、建标及打印编号', () => {
  for (const change of [{ id: 21 }, { batchNo: 'INIT-NEXT' }, { status: 6 }, { status: '3' }]) {
    expect(() => assertReceiptIdentity(record(post), terminal('success', 'stock_init_batch', 42, { ...posted, ...change }))).toThrow()
  }
  const label = verifyData.createdBarcodes[0]
  assertReceiptIdentity(record(verify), terminal('success', 'stock_init_item', 12, {
    ...verifyData, printJobIds: [], createdBarcodes: [{ ...label, printJobId: null }],
  }))
  for (const change of [
    { batchId: 12 }, { itemId: 42 }, { verifiedQty: 4 }, { verifiedQty: 3.741 }, { zeroConfirmed: true },
    { printJobIds: [-1] }, { printJobIds: [8, 9] }, { printJobIds: [8, 8] }, { printJobIds: [9] }, { createdBarcodes: [] }, { createdBarcodes: [label, label] },
    ...[{ qty: 3.15 }, { barcode: '' }, { containerId: 0 }].map(fields => ({ createdBarcodes: [{ ...label, ...fields }] })),
  ]) {
    expect(() => assertReceiptIdentity(record(verify), terminal('success', 'stock_init_item', 12, { ...verifyData, ...change }))).toThrow()
  }
})

test('真实服务端格式的拒绝摘要按逐行箱量、缺失原因、保留单及审批版本辨认', async () => {
  const digest = async (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
  const failed = { ...terminal('failed', 'stock_init_item', 12), stockInitFailureFingerprint: '7adadb41c5acf3cf' }
  const declined = { ...terminal('failed', 'stock_init_batch', 42), stockInitFailureFingerprint: '4d58c1d4ed4ca245' }
  await assertInitFailure(record(verify), failed, digest)
  await assertInitFailure(record(post), declined, digest)
  const zero = {
    ...verify, keptQuantities: [],
    payload: { ...verify.payload, existingScans: [], missingScans: [], newContainers: [], keepScanIds: [], confirmZero: true, zeroReason: '整架复核' },
  }
  await assertInitFailure(record(zero), { ...failed, stockInitFailureFingerprint: 'ff307838ca93795a' }, digest)
  await expect(assertInitFailure(record({ ...post, expectedReviewVersion: 'c'.repeat(64) }), declined, digest)).rejects.toThrow()
  for (const changed of [
    { missingScans: [{ ...verify.payload.missingScans[0], reason: '改动' }] },
    { keepScanIds: [551, 341] },
    { existingScans: [{ ...verify.payload.existingScans[0], reverified: false }] },
    { existingScans: [{ ...verify.payload.existingScans[0], qty: 0.11 }], newContainers: [{ locationId: 36, qty: 3.13 }] },
  ]) {
    await expect(assertInitFailure(record({ ...verify, payload: { ...verify.payload, ...changed } }), failed, digest)).rejects.toThrow()
  }
  await expect(assertInitFailure(record(post), terminal('failed', 'stock_init_batch', 42), digest)).rejects.toThrow()
})

test('残缺、越界、重复或混合零实盘的保存记录不能用于重发', () => {
  const sample = record(verify)
  const read = (payload: unknown) => readInitWork({ ...sample, metadata: {
    ...sample.metadata, requestBody: { ...verify, payload },
  } })
  expect(read(null)).toBeNull()
  for (const change of [
    { existingScans: [null] }, { expectedFormalVersion: '' }, { newContainers: [{ locationId: 1, qty: 1.001 }] },
    { newContainers: Array(201).fill(verify.payload.newContainers[0]) }, { missingScans: [false] }, { confirmZero: true },
    { missingScans: [{ ...verify.payload.missingScans[0], containerId: 23 }] },
    { keepScanIds: [4, 4] }, { keepScanIds: [] }, { keepScanIds: ['2', 4] },
  ]) expect(read({ ...verify.payload, ...change })).toBeNull()
})
