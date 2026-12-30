import { useQuery } from '@tanstack/react-query'
import { payloadClient } from '@/api/client'

export interface PlasticBox {
  id: number
  barcode: string
  productId: number | null
  productName: string | null
  productCode: string | null
  articleNumber: string | null
  spec: string | null
  color: string | null
  warehouseId: number | null
  warehouseName: string | null
  locationId: number | null
  locationName: string | null
  remainingQty: number
  status: number
  unit: string
  createdAt: string
  updatedAt: string
}

export function getPlasticBoxesApi(params?: Record<string, string | number>) {
  return payloadClient.get<{ list: PlasticBox[]; pagination: { page: number; pageSize: number; total: number } }>('/plastic-boxes', { params })
}

export interface LooseBoxReplenishAlert {
  warehouseId: number
  warehouseName: string
  productId: number
  productCode: string
  productName: string
  articleNumber: string | null
  spec: string | null
  color: string | null
  unit: string
  alertType: 'empty_box' | 'low_box'
  looseBoxQty: number
  emptyBoxes: Array<{ containerId: number; barcode: string; locationCode: string | null }>
  activeLooseBoxes: Array<{ containerId: number; barcode: string; remainingQty: number; locationCode: string | null }>
  wholeCaseCount: number
  wholeCaseTotalQty: number
  wholeCaseLocations: string[]
}

export interface LooseBoxReplenishAlertsResult {
  lowThreshold: number
  total: number
  emptyCount: number
  lowCount: number
  items: LooseBoxReplenishAlert[]
}

export function getLooseBoxReplenishAlertsApi(
  params?: { warehouseId?: number; lowThreshold?: number },
  config?: Parameters<typeof payloadClient.get>[1],
) {
  return payloadClient.get<LooseBoxReplenishAlertsResult>('/plastic-boxes/replenish-alerts', {
    ...config,
    params,
    skipGlobalError: true,
  })
}
export function getPlasticBoxApi(id: number, config?: Parameters<typeof payloadClient.get>[1]) {
  return payloadClient.get<PlasticBox>(`/plastic-boxes/${id}`, config)
}
export function createPlasticBoxApi(data: Record<string, unknown>, config?: Parameters<typeof payloadClient.post>[2]) {
  return payloadClient.post<{ id: number; barcode: string }>('/plastic-boxes', data, config)
}
export function deletePlasticBoxApi(id: number, config?: Parameters<typeof payloadClient.delete>[1]) {
  return payloadClient.delete(`/plastic-boxes/${id}`, config)
}
/** 重复打印散件盒条码：散件盒是固定可复用码，不进补打中心，重打入口在本页 */
export function printPlasticBoxLabelApi(id: number) {
  return payloadClient.post<{ queued: boolean; jobId: number | null; printerCode?: string | null; printerName?: string | null }>(
    `/plastic-boxes/${id}/print-label`,
    {},
    { skipGlobalError: true },
  )
}

// ── 散件盒流水（详情弹窗）───────────────────────────────────────────────────
interface PlasticBoxMovement {
  qty: number
  type: number
  moveType: number | null
  moveTypeName: string | null
  remark: string | null
  refNo: string | null
  operatorName: string | null
  productName: string | null
  createdAt: string
}
function getPlasticBoxMovementsApi(id: number) {
  return payloadClient.get<PlasticBoxMovement[]>(`/plastic-boxes/${id}/movements`)
}

export function usePlasticBoxMovements(boxId: number | null) {
  return useQuery({
    queryKey: ['plastic-box-movements', boxId],
    queryFn: () => getPlasticBoxMovementsApi(boxId!),
    enabled: !!boxId,
  })
}
