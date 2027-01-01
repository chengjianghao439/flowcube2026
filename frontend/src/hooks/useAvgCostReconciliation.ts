import { useReportQuery } from './useReportQuery'
import type { OperatorReadScope } from './useOperatorReadScope'
import { payloadClient } from '@/api/client'

export interface ReconciliationItem {
  rowKey: string
  productId: number
  productCode: string
  productName: string
  unit: string
  articleNumber: string | null
  spec: string | null
  color: string | null
  warehouseId: number
  warehouseName?: string | null
}

export interface ReservedDiffRow extends ReconciliationItem {
  cacheReserved: number
  ledgerReserved: number
  diffReserved: number
}

export interface AvgCostRow extends ReconciliationItem {
  unitCost: number
  unitCostSource?: 'avg_cost' | 'cost_price' | 'zero_fallback'
  cacheQty: number
  containerQty: number
  diffQty: number
  cacheValue: number
  containerValue: number
  diffValue: number
  drifted: boolean
}
export interface AvgCostResult {
  ok: boolean
  driftedCount: number
  totalDiffValue: number
  totalRows: number
  list: AvgCostRow[]
  truncated?: boolean
  matchedRows?: number
  allDriftedCount?: number
  allDiffValue?: number
  reviewVersion?: string
  reservedList?: ReservedDiffRow[]
  reservedDriftedCount?: number
  reservedTruncated?: boolean
  allConsistent?: boolean
  affectedDimensions?: number
}

function completeReview(data: AvgCostResult) {
  if (!Array.isArray(data.list) || data.totalRows !== data.list.length
    || data.driftedCount !== data.list.filter(row => row.drifted).length) return false
  const stock = data.allDriftedCount ?? data.driftedCount
  if (!Number.isSafeInteger(stock) || stock < data.driftedCount || data.ok !== (stock === 0)) return false
  if (data.reservedList === undefined && data.reservedDriftedCount === undefined) {
    return data.allConsistent === undefined && data.affectedDimensions === undefined
  }
  const count = data.reservedDriftedCount
  return Array.isArray(data.reservedList) && count != null && Number.isSafeInteger(count)
    && data.reservedList.length === Math.min(200, count) && !!data.reservedTruncated === (count > 200)
    && data.allConsistent === (stock + count === 0)
    && data.affectedDimensions != null && Number.isSafeInteger(data.affectedDimensions)
    && data.affectedDimensions >= Math.max(stock, count) && data.affectedDimensions <= stock + count
}

export function useAvgCostReconciliation(scope: OperatorReadScope) {
  return useReportQuery<AvgCostResult>({
    queryKey: ['avg-cost-reconciliation', scope.key],
    enabled: true,
    fresh: true,
    queryFn: async signal => {
      const data = await payloadClient.get<AvgCostResult>('/reports/avg-cost-reconciliation', {
        ...scope.config, signal, skipGlobalError: true,
      })
      if (!data || !completeReview(data)) throw Error('对账结果不完整，请重新核对')
      return data
    },
  })
}
