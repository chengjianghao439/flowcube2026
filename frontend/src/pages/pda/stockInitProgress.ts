import { hasInitReviewVersion } from '@/lib/stockInitReview'
import type { StockInitBatch, StockInitItem } from '@/api/stock-init'

export function stockInitItemProgress(item: StockInitItem) {
  const drift = item.driftedBoxes?.length ?? 0
  const pending = item.scans.filter(scan => scan.entryType === 'new_container' && !scan.labelConfirmedAt).length
  const verified = item.status === 2 && item.verifiedQty != null && !drift && !item.evidenceInvalid
  return { drift, pending, verified }
}

// 已核进度剔除变动行。新标未复扫的商品保留已核数量，但不能送审或落账。
export function stockInitProgress(batch: StockInitBatch, canExecute: boolean) {
  let invalid = 0
  let drift = 0
  let pending = 0
  let verified = 0
  for (const item of batch.items) {
    const result = stockInitItemProgress(item)
    if (item.evidenceInvalid) invalid++
    drift += result.drift
    pending += result.pending
    if (result.verified) verified++
  }
  const allVerified = batch.itemCount > 0 && batch.items.length === batch.itemCount
    && batch.verifiedItemCount === batch.itemCount && verified === batch.itemCount
  const ready = allVerified && !pending
  const approved = batch.status === 6
  const awaiting = batch.status === 5
  const locked = approved || awaiting
  const needsReview = invalid > 0 || drift > 0 || (locked && !ready)
  const missingVersion = !hasInitReviewVersion(batch)
  const writable = canExecute && !batch.warehouseDeleted && !missingVersion

  const reason = invalid ? `${invalid} 项核实依据不完整`
    : drift ? `${drift} 箱在核实后发生变动` : pending ? `${pending} 个新标未复扫` : '核实记录不完整'
  const instruction = !writable ? '仅可查看进度。'
    : approved ? '请联系 ERP 审批人员撤回批准后重核。'
      : awaiting ? '请联系 ERP 审批人员驳回该批次后重核。'
        : '打开需重核的商品，重新扫码或登记缺失。'
  const status = batch.warehouseDeleted ? batch.statusName
    : !needsReview ? batch.statusName
      : approved ? '已批准，需重核' : awaiting ? '待驳回重核' : '需重核'
  const action = !writable ? '查看进度 →'
    : needsReview ? (locked ? '查看原因 →' : '去重核 →')
      : approved ? '执行落账 →' : awaiting ? '等待 ERP 确认 →' : '去核实 →'
  const tone = needsReview || awaiting || batch.warehouseDeleted ? 'warning' : approved ? 'success' : 'info'
  return { verified, pending, allVerified, ready, approved, awaiting, status, action, tone,
    notice: missingVersion && canExecute && !batch.warehouseDeleted
      ? '缺少审批版本，请刷新批次。仍未恢复请联系管理员。'
      : needsReview && !batch.warehouseDeleted ? `${reason}。${instruction}` : null } as const
}

// 只记下当时可见的数量，不长期保留所有箱的副本。仅比较同一明细的同一商品及单位。
export function captureInitReview(batch: StockInitBatch) {
  const quantities = new Map(batch.items.map(item => [item.id, {
    productId: item.productId, unit: item.unit, target: item.targetQty,
    verified: item.evidenceInvalid ? null : item.verifiedQty,
  }]))
  return { id: batch.id, version: batch.reviewVersion, quantities }
}
