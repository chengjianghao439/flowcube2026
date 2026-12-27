import { payloadClient as client } from './client'
import { withRequestKeyHeaders } from '@/lib/requestKey'
import type { PaginatedData } from '@/types'
import type { PurchaseOrder, CreatePurchaseParams } from '@/types/purchase'
export const getPurchaseListApi = (params: object, signal?: AbortSignal) => client.get<PaginatedData<PurchaseOrder>>('/purchase', { params, signal })
export const getPurchaseDetailApi = (id: number, config?: Parameters<typeof client.get>[1]) => client.get<PurchaseOrder>(`/purchase/${id}`, config)
export interface PurchasePriceWarning {
  productId: number
  productName: string
  avgPrice: number
  count: number
  deviationPct: number
}
export const createPurchaseApi = (data: CreatePurchaseParams, requestKey?: string) =>
  client.post<{ id: number; orderNo: string; priceWarnings?: PurchasePriceWarning[] }>('/purchase', data, requestKey ? { headers: withRequestKeyHeaders(requestKey) } : undefined)
export const updatePurchaseApi = (id: number, data: CreatePurchaseParams) =>
  client.put<PurchaseOrder & { priceWarnings?: PurchasePriceWarning[] }>(`/purchase/${id}`, data,
    data.expectedEditFingerprint ? { inlineConflictCode: 'PURCHASE_EDIT_BASELINE_CONFLICT' } : undefined,
  )
export const confirmPurchaseApi = (id: number) => client.post<{ needApproval: boolean }>(`/purchase/${id}/confirm`)
export const withdrawConfirmPurchaseApi = (id: number) => client.post<null>(`/purchase/${id}/withdraw-confirm`)
export const approvePurchaseApi = (id: number) => client.post<null>(`/purchase/${id}/approve`)
export const rejectPurchaseApi = (id: number, reason: string) => client.post<null>(`/purchase/${id}/reject`, { reason })
export const cancelPurchaseApi  = (id: number) => client.post<null>(`/purchase/${id}/cancel`)
export interface ClosePurchaseResult { purchaseOrderId: number; status: 3; closedReason: 'short_close' }
export const closePurchaseApi = (id: number, requestKey: string, config?: Parameters<typeof client.post>[2]) =>
  client.post<ClosePurchaseResult>(`/purchase/${id}/close`, {}, { ...config, headers: { ...config?.headers, ...withRequestKeyHeaders(requestKey) } })
export const updatePurchaseExpectedDateApi = (id: number, expectedDate: string | null, reason?: string, requestKey?: string) =>
  client.patch<{ id: number; expectedDate: string | null }>(
    `/purchase/${id}/expected-date`, { expectedDate, ...(reason ? { reason } : {}) },
    requestKey ? { headers: withRequestKeyHeaders(requestKey), skipGlobalError: true } : undefined,
  )

export interface SupplierPurchasePriceHistoryItem {
  orderId: number
  orderNo: string
  orderDate: string
  unitPrice: number
  /** 旧版接口无此标记时只读。 */
  conversionVerified?: boolean
  baseUnitPrice?: number
  baseUnit?: string
  conversionRate?: number
  quantity: number
  unit: string
}

export const getSupplierPriceHistoryApi = (
  supplierId: number,
  productId: number,
  limit = 1,
  signal?: AbortSignal,
) => client.get<SupplierPurchasePriceHistoryItem[]>('/purchase/supplier-price-history', {
  params: { supplierId, productId, limit, quoteEvidence: 1 },
  signal,
})
