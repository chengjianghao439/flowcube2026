import { getSupplierPriceHistoryApi } from '@/api/purchase'
import { useActiveWorkspaceTab } from '@/hooks/useActiveWorkspaceTab'
import { useLatestPriceHistory } from '@/hooks/useLatestPriceHistory'

const fetchLatest = (supplierId: number, productId: number, signal: AbortSignal) =>
  getSupplierPriceHistoryApi(supplierId, productId, 1, signal)

export function useSupplierPriceHistory(supplierId: number, productIds: number[], enabled = true) {
  const active = useActiveWorkspaceTab()
  return useLatestPriceHistory(supplierId, productIds, active && enabled, fetchLatest)
}
