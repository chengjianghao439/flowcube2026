import { useVisibleQuery } from './useVisibleQuery'
import { useMutation, useQuery } from '@tanstack/react-query'
import { getLogsApi, getInventoryOverviewApi, getInventoryContainersApi } from '@/api/inventory'
import { useInvalidate } from '@/hooks/useInvalidate'
import { useInventoryOutboundRecovery } from './useInventoryOutboundRecovery'
import { INVENTORY_STALE_TIME, queryKeys } from '@/lib/queryKeys'
import type { QueryParams } from '@/types'
import type { StockChangeParams, InventoryOverviewParams } from '@/types/inventory'

export const useLogs = (p: QueryParams, enabled = true) =>
  useVisibleQuery({ enabled, queryKey: queryKeys.inventory.logs(p), queryFn: ({ signal }) => getLogsApi(p, signal) })

export function useOutbound(display?: { productName: string; warehouseName: string }) {
  const invalidate = useInvalidate()
  const recovery = useInventoryOutboundRecovery(() => invalidate('inventory_change'), display)
  const mutation = useMutation({ mutationFn: (d: StockChangeParams) => recovery.run(d) })
  return { ...mutation, recovery }
}

export const useInventoryOverview = (p: InventoryOverviewParams, enabled = true) =>
  useVisibleQuery({
    enabled,
    queryKey: queryKeys.inventory.overview(p),
    queryFn: ({ signal }) => getInventoryOverviewApi(p, signal),
    staleTime: INVENTORY_STALE_TIME,
    placeholderData: prev => prev,
  })

export const useInventoryContainers = (productId: number | null, warehouseId: number | null) =>
  useQuery({
    queryKey: queryKeys.inventory.containers(productId, warehouseId),
    queryFn: () => getInventoryContainersApi(productId!, warehouseId),
    enabled: !!productId,
    staleTime: INVENTORY_STALE_TIME,
  })
