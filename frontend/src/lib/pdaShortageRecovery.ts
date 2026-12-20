import type { PendingRequestRecord } from '@/hooks/usePendingRequests'
import type { OperationRequestStatus } from '@/api/operation-requests'
import type { WarehouseTaskShortage } from '@/api/warehouse-tasks'
import { hasQuantityPrecision } from './qtyStep'

export type ShortageBody = {
  taskId: number
  productId: number
  fromSku: boolean
  taskNo?: string
  productName?: string
  productCode?: string
  unit?: string
  body: {
    itemId: number
    shortageQty: number
    reasonType: WarehouseTaskShortage['reasonType']
    remark?: string
  }
}

const positiveId = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0
export const shortageAction = (taskId: number) => 'warehouse.shortage-report.' + taskId
export const isShortageAction = (action: string) => action === 'warehouse.shortage-report' || action.startsWith('warehouse.shortage-report.')

export function readShortageBody(record: PendingRequestRecord): ShortageBody | null {
  const request = record.metadata?.requestBody as ShortageBody | undefined
  if (!request || !positiveId(request.taskId) || !positiveId(request.productId) || typeof request.fromSku !== 'boolean'
    || [request.taskNo, request.productName, request.productCode, request.unit].some(value => value !== undefined && typeof value !== 'string')
    || !positiveId(record.deviceWarehouseId) || !record.deviceCode || !record.endpoint || !record.requestFingerprint
    || record.unverifiedOwner || record.action !== shortageAction(request.taskId) || record.requestAction !== record.action
    || record.metadata?.taskId !== request.taskId) return null
  const body = request.body
  if (!body || !positiveId(body.itemId) || record.metadata?.itemId !== body.itemId
    || typeof body.shortageQty !== 'number' || !(body.shortageQty > 0) || !hasQuantityPrecision(body.shortageQty)
    || !['missing', 'damaged', 'not_found'].includes(body.reasonType)
    || (body.remark !== undefined && (typeof body.remark !== 'string' || !body.remark || body.remark.length > 200 || body.remark !== body.remark.trim()))
    || Object.keys(body).some(key => !['itemId', 'shortageQty', 'reasonType', 'remark'].includes(key))) return null
  return request
}

// 失败没有异常明细。与后端只在明确数量拒绝时保存的字段和顺序一致。
export async function assertShortageFailure(
  record: PendingRequestRecord, receipt: OperationRequestStatus, fingerprint: (body: unknown) => Promise<string>,
) {
  const request = readShortageBody(record)
  if (!request || receipt.data !== null || !receipt.shortageFailureFingerprint) throw Error('原报缺缺少失败依据，请保留记录并核对')
  const { body } = request
  const expected = await fingerprint([
    'warehouse.shortage-report.v1', request.taskId, record.deviceWarehouseId,
    body.itemId, request.productId, body.shortageQty, body.reasonType, body.remark ?? null,
  ])
  if (receipt.shortageFailureFingerprint !== expected.slice(0, 16)) throw Error('失败结果与原报缺内容不符，请保留记录并核对')
}

export function assertShortageReceipt(record: PendingRequestRecord, receipt: OperationRequestStatus, lookup: boolean) {
  const request = readShortageBody(record)
  const checkResource = lookup && (receipt.status === 'success' || receipt.status === 'failed')
  if (!request || ((checkResource || receipt.resourceType != null) && receipt.resourceType !== 'warehouse_task')
    || ((checkResource || receipt.resourceId != null) && receipt.resourceId !== request.taskId)) {
    throw Error('报缺结果与原任务不一致，请保留记录并核对')
  }
  if (receipt.status !== 'success') return
  const data = receipt.data as WarehouseTaskShortage | null
  const { body } = request
  if (!data || !positiveId(data.id) || data.taskId !== request.taskId || data.taskItemId !== body.itemId
    || data.warehouseId !== record.deviceWarehouseId || data.productId !== request.productId
    || data.shortageQty !== body.shortageQty || data.reasonType !== body.reasonType || data.remark !== (body.remark ?? null)) {
    throw Error('返回的报缺明细、数量、原因或备注与原记录不一致，请保留记录并核对')
  }
}
