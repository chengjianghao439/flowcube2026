import type { PendingRequestRecord } from '@/hooks/usePendingRequests'
import type { OperationRequestStatus } from '@/api/operation-requests'
import { hasQuantityPrecision } from './qtyStep'

type Scan = { itemId: number; containerId: number; qty: number }
export type OutboundBody = {
  docNo: string
  warehouseId: number
  scans: Scan[]
  barcodes: string[]
}

export const outboundAction = (mode: 'other' | 'disposal', id: number) =>
  `${mode === 'other' ? 'stock_outbound.execute' : 'disposal.dispose'}.${id}`

export function outboundTarget(action: string) {
  const match = /^(stock_outbound\.execute|disposal\.dispose)\.([1-9]\d*)$/.exec(action)
  if (!match) return null
  const scrap = match[1] === 'disposal.dispose'
  return {
    id: Number(match[2]), scrap, type: scrap ? 'inventory_disposal' : 'stock_outbound_order',
    label: scrap ? '报废出库' : '其他出库',
  }
}

const positiveId = (n: number) => Number.isSafeInteger(n) && n > 0

// 单号、仓库和箱码都保存在正文指纹覆盖的范围内。向业务接口仍只传原 scans。
export function readOutboundBody(record: PendingRequestRecord): OutboundBody | null {
  const target = outboundTarget(record.action)
  const body = record.metadata?.requestBody as OutboundBody | undefined
  if (!target || !positiveId(target.id) || target.id !== record.metadata?.taskId
    || record.requestAction !== record.action || record.unverifiedOwner || !record.endpoint
    || !record.deviceCode || !record.requestFingerprint || !body || !positiveId(body.warehouseId)
    || body.warehouseId !== record.deviceWarehouseId || typeof body.docNo !== 'string' || !body.docNo.trim()
    || !Array.isArray(body.scans) || !body.scans.length
    || !Array.isArray(body.barcodes) || body.barcodes.length !== body.scans.length) return null
  return body.scans.every((s, i) => s && positiveId(s.itemId) && positiveId(s.containerId)
    && s.qty > 0 && hasQuantityPrecision(s.qty) && typeof body.barcodes[i] === 'string' && body.barcodes[i].trim())
    ? body : null
}

export function assertOutboundReceipt(record: PendingRequestRecord, receipt: OperationRequestStatus, lookup: boolean) {
  const target = outboundTarget(record.action)
  if (!target) return
  const body = readOutboundBody(record)
  const terminal = receipt.status === 'success' || receipt.status === 'failed'
  if (!body || ((lookup && terminal || receipt.resourceType != null) && receipt.resourceType !== target.type)
    || ((lookup && terminal || receipt.resourceId != null) && receipt.resourceId !== target.id)) {
    throw Error('出库回执与原单据不一致，请保留记录并核对')
  }
  if (receipt.status !== 'success') return
  const data = receipt.data as Record<string, unknown> | null
  if (!data || data.id !== target.id || (target.scrap
    ? data.disposalNo !== body.docNo || !Number.isFinite(data.disposedValue)
    : data.orderNo !== body.docNo || data.status !== 3)
    || (data.printJobIds != null && (!Array.isArray(data.printJobIds) || !data.printJobIds.every(positiveId)))) {
    throw Error('返回的出库单号或执行结果不一致，请保留原记录并核对')
  }
}
