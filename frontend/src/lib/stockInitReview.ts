import type { StockInitBatch } from '@/api/stock-init'

export function hasInitReviewVersion(batch: StockInitBatch) {
  return typeof batch.reviewVersion === 'string' && /^[a-f0-9]{64}$/.test(batch.reviewVersion)
}

// 页面刚读到新一轮数据、旧按钮尚未卸载时，也不能把这次点击转给新版本。
export function sameInitReview(batch: StockInitBatch, current: StockInitBatch | undefined): current is StockInitBatch {
  return !!current && hasInitReviewVersion(batch) && batch.reviewVersion === current.reviewVersion
    && batch.id === current.id && batch.warehouseId === current.warehouseId
    && batch.warehouseDeleted === current.warehouseDeleted && batch.status === current.status
}
