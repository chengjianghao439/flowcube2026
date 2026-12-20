import type { AxiosRequestConfig } from 'axios'
import { payloadClient as client } from './client'
import { withRequestKeyHeaders } from '@/lib/requestKey'

export type StockOutboundReasonType = 'sample' | 'internal_use' | 'damage' | 'other'

export interface StockOutboundItem {
  id: number
  orderId: number
  productId: number
  productCode: string
  productName: string
  unit: string
  requiredQty: number
  executedQty: number
  supplierId: number | null
  unitPrice: number | null
  remark: string | null
}

export interface StockOutboundScan {
  id: number
  itemId: number
  containerId: number
  barcode: string
  deductedQty: number
  remainingAfter: number
  scannedByName: string | null
  scannedAt: string
}

export interface StockOutboundOrder {
  id: number
  orderNo: string
  warehouseId: number
  warehouseName: string
  reasonType: StockOutboundReasonType
  reasonLabel: string
  remark: string | null
  status: number
  statusName: string
  createdBy: number | null
  createdByName: string | null
  submittedAt: string | null
  executedBy: number | null
  executedByName: string | null
  executedAt: string | null
  createdAt: string
  updatedAt: string
  items: StockOutboundItem[]
  scans: StockOutboundScan[]
}

export interface StockOutboundPage {
  list: StockOutboundOrder[]
  total: number
  page: number
  pageSize: number
}

export const getStockOutboundOrdersApi = (params?: {
  page?: number
  pageSize?: number
  status?: number
  warehouseId?: number
  keyword?: string
}) =>
  client.get<StockOutboundPage>('/stock-outbound-orders', { params, listMode: 'paged' })

export const getPendingStockOutboundOrdersApi = (params?: { page?: number; pageSize?: number }) =>
  client.get<StockOutboundPage>('/stock-outbound-orders/pending', { params, listMode: 'paged' })

export const getStockOutboundOrderApi = (id: number) =>
  client.get<StockOutboundOrder>(`/stock-outbound-orders/${id}`)

export const createStockOutboundOrderApi = (
  body: {
    warehouseId: number
    reasonType?: StockOutboundReasonType
    remark?: string
    submit?: boolean
    items: Array<{
      productId: number
      quantity: number
      supplierId?: number | null
      unitPrice?: number | null
      remark?: string
    }>
  },
  requestKey?: string,
  config?: AxiosRequestConfig,
) =>
  client.post<StockOutboundOrder>('/stock-outbound-orders', body, {
    ...config,
    headers: {
      ...config?.headers,
      ...(requestKey ? withRequestKeyHeaders(requestKey) : {}),
    },
  })

export const submitStockOutboundOrderApi = (id: number) =>
  client.post<StockOutboundOrder>(`/stock-outbound-orders/${id}/submit`, {})

export const cancelStockOutboundOrderApi = (id: number) =>
  client.post<null>(`/stock-outbound-orders/${id}/cancel`, {})

export const executeStockOutboundOrderApi = (
  id: number,
  scans: Array<{ itemId: number; containerId: number; qty: number }>,
  requestKey: string,
  config?: AxiosRequestConfig,
) =>
  client.post<{ id: number; orderNo: string; status: number; printJobIds: number[] }>(
    `/stock-outbound-orders/${id}/execute`,
    { scans },
    {
      ...config,
      automaticReplay: false,
      _erpApiFallbackTried: true,
      skipGlobalError: true,
      headers: {
        ...config?.headers,
        ...withRequestKeyHeaders(requestKey, { 'X-Client': 'pda' }),
      },
    },
  )
