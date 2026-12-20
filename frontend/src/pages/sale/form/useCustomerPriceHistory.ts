import { getCustomerPriceHistoryApi } from '@/api/sale'
import { useLatestPriceHistory } from '@/hooks/useLatestPriceHistory'

const fetchLatest = (customerId: number, productId: number, signal: AbortSignal) =>
  getCustomerPriceHistoryApi(customerId, productId, 1, signal)

export function useCustomerPriceHistory(customerId: number, productIds: number[], enabled = true) {
  return useLatestPriceHistory(customerId, productIds, enabled, fetchLatest)
}
