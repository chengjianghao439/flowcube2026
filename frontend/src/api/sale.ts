import { payloadClient as client } from './client'
import { useCompanyStore } from '@/store/companyStore'
import { withRequestKeyHeaders } from '@/lib/requestKey'
import type { PaginatedData } from '@/types'
import type { SaleOrder, CreateSaleParams, UpdateSaleParams, AdjustSaleResult, ReserveBasis, ReservePreview, ReserveItemOverride, ReserveSplitRequest, ShipItemRequest } from '@/types/sale'
import type { SalePackingList } from '@/types/packing-list'
import type { SaleReorderSource } from '@/types/sale-reorder'
import type { CommercialBody } from '@/types/sale-commercial'
export interface CustomerSalePriceHistoryItem {
  orderId: number
  orderNo: string
  orderDate: string
  unitPrice: number
  quantity: number
  unit: string
}
export const getSaleListApi    = (params: object, summary = false, signal?: AbortSignal) => client.get<PaginatedData<SaleOrder> & { statusCounts?: Record<string, number> }>('/sale', { params, signal, ...(summary ? { listMode: 'summary' as const } : {}) })
export const getSaleDetailApi  = (id: number, config?: Parameters<typeof client.get>[1]) =>
  client.get<SaleOrder>(`/sale/${id}`, { ...config, _companyScopeId: config?._companyScopeId ?? useCompanyStore.getState().companyId })
export const getSalePackingListApi = (id: number, taskId?: number | null) =>
  client.get<SalePackingList>(`/sale/${id}/packing-list`, {
    params: taskId ? { taskId } : undefined,
    skipGlobalError: true,
  })
export const getCustomerPriceHistoryApi = (customerId: number, productId: number, limit = 3, signal?: AbortSignal) =>
  client.get<CustomerSalePriceHistoryItem[]>('/sale/customer-price-history', { params: { customerId, productId, limit }, signal, skipGlobalError: true })
export const getSaleReorderSourceApi = (id: number, config?: Parameters<typeof client.get>[1]) => client.get<SaleReorderSource>(`/sale/${id}/reorder-source`, config)
export const getSaleReservePreviewApi = (id: number) => client.get<ReservePreview>(`/sale/${id}/reserve-preview`)
export const createSaleApi     = (data: CreateSaleParams | CommercialBody, requestKey?: string, config?: Parameters<typeof client.post>[2]) =>
  client.post<{ id: number; orderNo: string }>('/sale', data, config || requestKey ? { ...config, ...(requestKey ? { headers: { ...config?.headers, ...withRequestKeyHeaders(requestKey) } } : {}) } : undefined)
export const updateSaleApi     = ({ id, ...data }: UpdateSaleParams, requestKey?: string) => client.put<null>(`/sale/${id}`, data, requestKey ? { headers: withRequestKeyHeaders(requestKey) } : undefined)
export const adjustSaleApi     = ({ id, ...data }: UpdateSaleParams, requestKey?: string) => client.put<AdjustSaleResult>(`/sale/${id}/adjust`, data, requestKey ? { headers: withRequestKeyHeaders(requestKey) } : undefined)
export const reserveSaleApi    = (id: number, items?: ReserveItemOverride[], requestKey?: string, config?: Parameters<typeof client.post>[2], splits?: ReserveSplitRequest[], basis?: ReserveBasis) =>
  client.post<null>(`/sale/${id}/reserve`, { ...(items?.length ? { items } : {}), ...(splits?.length ? { splits } : {}), ...basis }, { ...config, skipGlobalError: true, ...(requestKey ? { headers: withRequestKeyHeaders(requestKey, config?.headers as Record<string,string> | undefined) } : {}) })
export interface RebindExpectedPurchaseParams {
  fromPurchaseOrderId: number
  toPurchaseOrderId: number
  productId: number
  warehouseId: number
  qty?: number
}
export const rebindExpectedPurchaseApi = (id: number, data: RebindExpectedPurchaseParams, requestKey: string) =>
  client.post<{ movedQty: number; fromOrderNo: string; toOrderNo: string }>(`/sale/${id}/rebind-expected`, data, { headers: withRequestKeyHeaders(requestKey), skipGlobalError: true })
export const releaseSaleApi    = (id: number, items?: ReserveItemOverride[], requestKey?: string, config?: Parameters<typeof client.post>[2], basis?: ReserveBasis) =>
  client.post<null>(`/sale/${id}/release`, { ...(items?.length ? { items } : {}), ...basis }, { ...config, skipGlobalError:true, ...(requestKey ? { headers: withRequestKeyHeaders(requestKey, config?.headers as Record<string,string> | undefined) } : {}) })
// items 为空/不传 = 发全部未派发数量；传了 = 按明细及数量分批发货
export const shipSaleApi       = (id: number, items?: ShipItemRequest[], requestKey?: string, config?: Parameters<typeof client.post>[2]) =>
  client.post<null | {tasks:{taskId:number;taskNo:string;warehouseName:string}[];partial:boolean;remaining:number}>(`/sale/${id}/ship`, items?.length ? { items } : {}, { ...config, skipGlobalError:true, ...(requestKey ? { headers: withRequestKeyHeaders(requestKey, config?.headers as Record<string,string> | undefined) } : {}) })
export const cancelSaleApi = (id: number, requestKey?: string, changeReason?: string, config?: Parameters<typeof client.post>[2]) =>
  client.post<null>(`/sale/${id}/cancel`, changeReason ? { changeReason } : {}, { ...config, skipGlobalError:true,
    ...(requestKey ? { headers:withRequestKeyHeaders(requestKey, config?.headers as Record<string,string> | undefined) } : {}) })
export interface UpdateSaleDeliveryInfoParams {
  shipDate?: string | null
  carrierId?: number | null
  shippingProduct?: string | null
  freightType?: number | null
  receiverName?: string
  receiverPhone?: string
  receiverAddress?: string
  changeReason?: string
}
export interface UpdateSaleDeliveryInfoResult {
  id: number
  carrierId: number | null
  carrier: string | null
  shippingProduct: string | null
  freightType: number | null
  receiverName: string | null
  receiverPhone: string | null
  receiverAddress: string | null
  syncedWaybillCount: number
  voidedWaybillCount: number
}
export const updateSaleDeliveryInfoApi = (id: number, data: UpdateSaleDeliveryInfoParams, requestKey?: string) =>
  client.put<UpdateSaleDeliveryInfoResult>(`/sale/${id}/delivery-info`, data, {
    skipGlobalError: true,
    ...(requestKey ? { headers: withRequestKeyHeaders(requestKey) } : {}),
  })
export interface UpdateSaleUrgentResult {
  id: number
  isUrgent: boolean
  syncedTaskCount: number
}
export const updateSaleUrgentApi = (id: number, isUrgent: boolean, requestKey?: string) =>
  client.put<UpdateSaleUrgentResult>(`/sale/${id}/urgent`, { isUrgent }, {
    skipGlobalError: true, ...(requestKey ? { headers: withRequestKeyHeaders(requestKey) } : {}),
  })
export interface SaleAdjustmentDiffItem {
  productId: number
  productCode: string
  productName: string
  unit: string
  oldQty: number
  newQty: number
  delta: number
  oldPrice: number | null
  newPrice: number | null
  changeType: 'add' | 'remove' | 'increase' | 'decrease' | 'price'
}

export interface SaleAdjustmentRequest {
  id: number
  requestNo: string
  saleOrderId: number
  saleOrderNo: string
  warehouseTaskId: number
  taskNo: string | null
  taskStatus: number | null
  warehouseId: number
  warehouseName: string | null
  customerName: string | null
  status: number
  statusName: string
  diffSnapshot: {
    items: SaleAdjustmentDiffItem[]
    oldTotal: number
    newTotal: number
  }
  reason: string | null
  requestedBy: number | null
  requestedByName: string | null
  requestedAt: string | null
  reviewedBy: number | null
  reviewedByName: string | null
  reviewedAt: string | null
  reviewRemark: string | null
  pdaInterceptStatus?: number
  pdaReportedBy?: number | null
  pdaReportedByName?: string | null
  pdaReportedAt?: string | null
  pdaReportRemark?: string | null
  pdaDeviceId?: number | null
  adjustmentId: number | null
  adjustmentNo: string | null
}

export const getSaleAdjustmentRequestsApi = (saleOrderId: number) =>
  client.get<SaleAdjustmentRequest[]>(`/sale/${saleOrderId}/adjustment-requests`, { skipGlobalError: true })

export const submitSaleAdjustmentRequestApi = (saleOrderId: number, data: Omit<UpdateSaleParams, 'id'> | CommercialBody, requestKey?: string) =>
  client.post<SaleAdjustmentRequest>(`/sale/${saleOrderId}/adjustment-requests`, data, {
    skipGlobalError: true,
    ...(requestKey ? { headers: withRequestKeyHeaders(requestKey) } : {}),
  })

export const confirmSaleAdjustmentRequestApi = (saleOrderId: number, requestId: number, remark?: string | null, requestKey?: string) =>
  client.post<{
    id: number
    requestNo: string
    saleOrderId: number
    warehouseTaskId: number
    status: number
    adjustmentId: number | null
    adjustmentNo: string | null
    pending: boolean
  }>(
    `/sale/${saleOrderId}/adjustment-requests/${requestId}/confirm`,
    remark ? { remark } : {},
    {
      skipGlobalError: true,
      ...(requestKey ? { headers: withRequestKeyHeaders(requestKey) } : {}),
    },
  )

export const cancelSaleAdjustmentRequestApi = (saleOrderId: number, requestId: number, requestKey?: string) =>
  client.post<{ id: number; requestNo: string; status: number; warehouseTaskId: number }>(
    `/sale/${saleOrderId}/adjustment-requests/${requestId}/cancel`,
    {},
    {
      skipGlobalError: true,
      ...(requestKey ? { headers: withRequestKeyHeaders(requestKey) } : {}),
    },
  )

export const deleteSaleApi     = (id: number, requestKey?: string) => client.delete<null>(`/sale/${id}`, requestKey ? { headers: withRequestKeyHeaders(requestKey) } : undefined)
