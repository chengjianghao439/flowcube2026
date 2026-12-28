import { expect, test } from 'vitest'
import type { PendingRequestRecord } from '@/hooks/usePendingRequests'
import { assertShortageReceipt, readShortageBody, shortageAction } from './pdaShortageRecovery'

const action = shortageAction(18)
const body = { itemId: 102, shortageQty: 3.75, reasonType: 'damaged', remark: '包装破裂' }
const requestBody = { taskId: 18, productId: 3, fromSku: true, body }
const record: PendingRequestRecord = {
  action, requestAction: action, requestKey: 'example', requestFingerprint: 'example', label: '报缺',
  endpoint: '/api', deviceCode: 'PDA', deviceWarehouseId: 5, createdAt: new Date().toISOString(),
  metadata: { taskId: 18, itemId: 102, requestBody },
}
const { itemId, ...detail } = body
const data = { id: 33, taskId: 18, taskItemId: itemId, productId: 3, warehouseId: 5, ...detail }
const receipt = { status: 'success' as const, resourceType: 'warehouse_task', resourceId: 18, data, message: '' }

test('只允许完整的原报缺定位与可确认的明细，省略备注按无备注核对', () => {
  expect(readShortageBody(record)).toEqual(requestBody)
  const empty = { ...record, metadata: { ...record.metadata, requestBody: { ...requestBody, body: { ...body, remark: undefined } } } }
  expect(() => assertShortageReceipt(empty, { ...receipt, data: { ...data, remark: null } }, true)).not.toThrow()
  expect(() => assertShortageReceipt(empty, receipt, true)).toThrow()
  expect(() => assertShortageReceipt(record, receipt, true)).not.toThrow()
  const direct = { status: receipt.status, data, message: '' }
  expect(() => assertShortageReceipt(record, direct, false)).not.toThrow()
  expect(() => assertShortageReceipt(record, direct, true)).toThrow()
  expect(() => assertShortageReceipt(record, { ...direct, status: 'failed' }, true)).toThrow()
  expect(() => assertShortageReceipt(record, { ...direct, status: 'not_found', data: null }, true)).not.toThrow()
  for (const patch of [{ action: shortageAction(9) }, { action: 'warehouse.shortage-report' }, { requestAction: 'warehouse.pick' },
    { deviceCode: '' }, { deviceWarehouseId: null }, { requestFingerprint: '' }, { endpoint: '' }, { unverifiedOwner: true },
    { metadata: { ...record.metadata, taskId: 10 } }, { metadata: { ...record.metadata, itemId: 2 } }]) {
    expect(readShortageBody({ ...record, ...patch })).toBeNull()
  }
  for (const patch of [{ taskId: 11 }, { productId: '3' }, { fromSku: null }, { body: undefined }]) {
    expect(readShortageBody({ ...record, metadata: { ...record.metadata, requestBody: { ...requestBody, ...patch } } })).toBeNull()
  }
  for (const patch of [{ itemId: -1 }, { itemId: 105 }, { shortageQty: 0 }, { shortageQty: 3.751 }, { shortageQty: '3.75' },
    { reasonType: 'other' }, { remark: '' }, { remark: ' ' }, { remark: '一'.repeat(201) }, { extra: 1 }]) {
    const changed = { ...requestBody, body: { ...body, ...patch } }
    expect(readShortageBody({ ...record, metadata: { ...record.metadata, requestBody: changed } })).toBeNull()
  }
})

test('成功回执必须落在原任务、原仓、原明细，所有有效输入完全相同', () => {
  for (const patch of [{ resourceId: 5 }, { resourceType: 'stockcheck' }, { data: undefined }]) {
    expect(() => assertShortageReceipt(record, { ...receipt, ...patch }, true)).toThrow()
  }
  for (const patch of [{ id: 0 }, { taskId: 12 }, { taskItemId: 101 }, { warehouseId: 9 }, { productId: 4 },
    { shortageQty: 3.74 }, { reasonType: 'missing' }, { remark: '别的说明' }, { remark: null }]) {
    for (const lookup of [true, false]) {
      expect(() => assertShortageReceipt(record, { ...receipt, data: { ...data, ...patch } }, lookup)).toThrow()
    }
  }
})
