import { useQuery } from '@tanstack/react-query'
import { payloadClient as api } from '@/api/client'
import { useAuthStore } from '@/store/authStore'

export type WarehouseArea = { id: number; warehouseId: number; name: string; status: number }
export function useWarehouseAreas(enabled: boolean, ownerKey: string) {
  const userId = useAuthStore(s => s.user?.id)
  return useQuery({
    queryKey: ['warehouse-areas', userId, ownerKey],
    queryFn: async () => {
      const areas = await api.get<WarehouseArea[]>('/racks/areas', { skipGlobalError: true })
      if (!Array.isArray(areas) || areas.some(a => !a || !Number.isSafeInteger(a.id) || a.id < 1
        || !Number.isSafeInteger(a.warehouseId) || a.warehouseId < 1 || typeof a.name !== 'string'
        || ![0, 1].includes(a.status))) throw Error('仓库区域数据不完整')
      return areas
    },
    enabled: enabled && !!userId,
  })
}
