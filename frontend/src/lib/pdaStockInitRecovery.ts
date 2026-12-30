import type { OperationRequestStatus } from '@/api/operation-requests'
import type { completeStockInitBatchApi, verifyStockInitItemApi } from '@/api/stock-init'
import type { PendingRequestRecord } from '@/hooks/usePendingRequests'
import { hasQuantityPrecision, roundQuantity } from './qtyStep'

interface BatchIdentity {
  batchId: number
  batchNo: string
  warehouseId: number
}
export interface InitVerification extends BatchIdentity {
  kind: 'verify'
  itemId: number
  productCode: string
  unit: string
  keptQuantities: number[]
  payload: Required<Parameters<typeof verifyStockInitItemApi>[2]>
}
export interface InitPosting extends BatchIdentity {
  kind: 'complete'
  expectedReviewVersion: string
}
export type InitWork = InitVerification | InitPosting
export type InitResult = Awaited<ReturnType<typeof verifyStockInitItemApi | typeof completeStockInitBatchApi>>

const id = (n: number) => Number.isSafeInteger(n) && n > 0
const text = (s: string | null): s is string => typeof s === 'string' && s.trim().length > 0
const quantity = (n: number) => hasQuantityPrecision(n) && n >= 0 && Number.isSafeInteger(Math.round(100 * n))
const distinct = (ids: number[]) => new Set(ids).size === ids.length

export const isInitAction = (action: string) => action.startsWith('stock_init.')
export const initAction = (kind: InitWork['kind'], resourceId: number) => 'stock_init.' + kind + '.' + resourceId

/** 按百分之一累计，与后端已有箱、保留标签和本次新标的合计一致。 */
export function initWorkQuantity({ payload, keptQuantities }: InitVerification) {
  const parts = [...keptQuantities, ...payload.existingScans.map(s => s.qty), ...payload.newContainers.map(s => s.qty)]
  return parts.reduce((total, n) => total + Math.round(n * 100), 0) / 100
}

export function validInitWork(work: InitWork): boolean {
  if (!work || !id(work.batchId) || !text(work.batchNo) || !id(work.warehouseId)) return false
  if (work.kind === 'complete') return typeof work.expectedReviewVersion === 'string' && /^[a-f0-9]{64}$/.test(work.expectedReviewVersion)
  if (work.kind !== 'verify' || !id(work.itemId) || !text(work.productCode) || typeof work.unit !== 'string') return false
  const p = work.payload
  if (!p || !text(p.expectedFormalVersion) || p.expectedFormalVersion.length > 128
    || !Array.isArray(p.existingScans) || p.existingScans.length > 500
    || !Array.isArray(p.missingScans) || p.missingScans.length > 500
    || !Array.isArray(p.newContainers) || p.newContainers.length > 200
    || !Array.isArray(p.keepScanIds) || p.keepScanIds.length > 200
    || !Array.isArray(work.keptQuantities) || work.keptQuantities.length !== p.keepScanIds.length
    || typeof p.confirmZero !== 'boolean') return false
  const size = p.existingScans.length + p.missingScans.length + p.newContainers.length + p.keepScanIds.length
  if (p.confirmZero) return size === 0 && text(p.zeroReason) && p.zeroReason.trim().length <= 300
  return size > 0 && p.zeroReason === null
    && p.keepScanIds.every(id) && distinct(p.keepScanIds)
    && work.keptQuantities.every(n => quantity(n) && n > 0)
    && p.existingScans.every(s => s && id(s.containerId) && quantity(s.qty) && typeof s.reverified === 'boolean')
    && p.missingScans.every(s => s && id(s.containerId) && text(s.reason) && s.reason.trim().length <= 300 && typeof s.reverified === 'boolean')
    && distinct([...p.existingScans, ...p.missingScans].map(s => s.containerId))
    && p.newContainers.every(s => s && id(s.locationId) && quantity(s.qty) && s.qty > 0)
    && quantity(initWorkQuantity(work))
}

export function readInitWork(record: PendingRequestRecord): InitWork | null {
  const work = record.metadata?.requestBody as InitWork | undefined
  if (!work || !validInitWork(work) || !record.endpoint || record.unverifiedOwner || !record.deviceCode
    || record.deviceWarehouseId !== work.warehouseId || record.requestAction !== record.action
    || !record.requestFingerprint || !/^[a-f0-9]{64}$/.test(record.requestFingerprint)
    || !text(record.requestKey) || record.requestKey.length > 128 || record.metadata?.taskId !== work.batchId) return null
  const itemId = work.kind === 'verify' ? work.itemId : null
  return (record.metadata?.itemId ?? null) === itemId && record.action === initAction(work.kind, itemId ?? work.batchId) ? work : null
}

function matchesResult(work: InitWork, result: InitResult | null) {
  if (!result || typeof result !== 'object') return false
  if (work.kind === 'complete') return 'id' in result && result.id === work.batchId && result.batchNo === work.batchNo && result.status === 3
  if (!('itemId' in result) || result.batchId !== work.batchId || result.itemId !== work.itemId
    || result.zeroConfirmed !== work.payload.confirmZero || !quantity(result.verifiedQty) || result.verifiedQty !== initWorkQuantity(work)
    || !Array.isArray(result.createdBarcodes) || result.createdBarcodes.length !== work.payload.newContainers.length
    || !Array.isArray(result.printJobIds) || !result.printJobIds.every(id)) return false
  const jobs = new Set(result.printJobIds)
  if (jobs.size !== result.printJobIds.length) return false
  return result.createdBarcodes.every((label, i) => label && id(label.containerId) && text(label.barcode)
    && label.qty === work.payload.newContainers[i].qty && (label.printJobId == null || jobs.delete(label.printJobId)))
    && jobs.size === 0
    && distinct(result.createdBarcodes.map(s => s.containerId))
    && new Set(result.createdBarcodes.map(s => s.barcode.trim().toUpperCase())).size === result.createdBarcodes.length
}

export function assertInitReceipt(record: PendingRequestRecord, receipt: OperationRequestStatus, lookup: boolean) {
  const work = readInitWork(record)
  const terminal = receipt.status === 'success' || receipt.status === 'failed'
  if (!work || ((lookup && terminal || receipt.resourceType != null)
      && receipt.resourceType !== (work.kind === 'verify' ? 'stock_init_item' : 'stock_init_batch'))
    || ((lookup && terminal || receipt.resourceId != null)
      && receipt.resourceId !== (work.kind === 'verify' ? work.itemId : work.batchId))
    || (receipt.status === 'success' ? !matchesResult(work, receipt.data as InitResult) : receipt.data != null)) {
    throw Error('期初结果与原批次、明细或数量不一致，请保留记录并核对')
  }
}

/** 与服务端 beginVerifyRequest、initPostingIntent、beginResourceOperationRequest 的稳定字段顺序一致。 */
export async function assertInitFailure(
  record: PendingRequestRecord, receipt: OperationRequestStatus, fingerprint: (body: unknown) => Promise<string>,
) {
  const work = readInitWork(record)
  if (!work || receipt.status !== 'failed' || receipt.data !== null || !receipt.stockInitFailureFingerprint) {
    throw Error('期初拒绝缺少原操作依据，请保留记录继续核对')
  }
  const body = work.kind === 'complete' ? { reviewVersion: work.expectedReviewVersion } : {
    batchId: work.batchId,
    confirmZero: work.payload.confirmZero,
    existingScans: work.payload.existingScans.map(s => [s.containerId, roundQuantity(s.qty), Boolean(s.reverified)]),
    itemId: work.itemId,
    keepScanIds: [...work.payload.keepScanIds].sort((a, b) => a - b),
    missingScans: work.payload.missingScans.map(s => [s.containerId, s.reason.trim(), Boolean(s.reverified)]),
    newContainers: work.payload.newContainers.map(s => [s.locationId, roundQuantity(s.qty)]),
    zeroReason: work.payload.zeroReason?.trim() ?? null,
  }
  const expected = await fingerprint({ action: record.action, body, version: 1 })
  if (receipt.stockInitFailureFingerprint !== expected.slice(0, 16)) throw Error('拒绝结果与原期初内容不符，请保留记录并核对')
}
