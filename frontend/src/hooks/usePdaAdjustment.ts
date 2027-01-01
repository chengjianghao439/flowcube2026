import { pdaWorkRead } from '@/hooks/usePdaWorkResume'
import { useQuery } from '@tanstack/react-query'
import { useWarehouseHandoffQuery } from './useWarehouseHandoffQuery'
import { useNetworkStatus } from './useNetworkStatus'
import { getPendingAdjustmentsApi, getAdjustmentDetailApi, getPendingAdjustmentRequestsApi } from '@/api/warehouse-tasks'

/** PDA 改单确认 — 待审批改单申请列表（15s 轮询，离线时自动暂停） */
export function usePdaPendingAdjustmentRequests() {
  const isOnline = useNetworkStatus() === 'online'
  return useWarehouseHandoffQuery({
    queryKey: ['pda-adjustment-requests-pending'],
    queryFn: () => getPendingAdjustmentRequestsApi().then(r => r ?? []),
    ...pdaWorkRead,
    refetchInterval: isOnline ? 15_000 : false,
  })
}

/** PDA 改单确认 — 任务池列表（15s 轮询，离线时自动暂停） */
export function usePdaPendingAdjustments() {
  const isOnline = useNetworkStatus() === 'online'
  return useWarehouseHandoffQuery({
    queryKey: ['pda-adjustments-pending'],
    queryFn: () => getPendingAdjustmentsApi().then(r => r ?? []),
    ...pdaWorkRead,
    refetchInterval: isOnline ? 15_000 : false,
  })
}

/** PDA 改单确认 — 单笔改单详情 */
export function usePdaAdjustmentDetail(adjustmentId: number) {
  return useQuery({
    queryKey: ['pda-adjustment-detail', adjustmentId],
    queryFn: () => getAdjustmentDetailApi(adjustmentId),
    enabled: adjustmentId > 0,
    refetchOnMount: 'always',
    ...pdaWorkRead,
  })
}
