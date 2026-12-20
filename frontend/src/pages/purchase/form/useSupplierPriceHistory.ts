import { getSupplierPriceHistoryApi } from '@/api/purchase'
import { useLatestPriceHistory } from '@/hooks/useLatestPriceHistory'

const fetchLatest = (supplierId: number, productId: number, signal: AbortSignal) =>
  getSupplierPriceHistoryApi(supplierId, productId, 1, signal)

export function useSupplierPriceHistory(supplierId: number, productIds: number[], enabled = true) {
  return useLatestPriceHistory(supplierId, productIds, enabled, fetchLatest)
}
