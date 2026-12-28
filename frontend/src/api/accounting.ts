import { payloadClient as apiClient } from './client'
import { withRequestKeyHeaders } from '@/lib/requestKey'
import type {
  Invoice, CreateInvoiceParams, OrderInvoiceTrackingResponse,
} from '@/types/accounting'

const IBASE = '/accounting/invoices'

export interface InvoiceQuery {
  invoiceType?: number
  status?: number
  keyword?: string
  page?: number
  pageSize?: number
}

export const getInvoicesApi = async (params: InvoiceQuery = {}) => {
  const q = new URLSearchParams()
  Object.entries(params).forEach(([k, v]) => { if (v !== undefined && v !== null && v !== '') q.set(k, String(v)) })
  const qs = q.toString()
  return apiClient.get<{ list: Invoice[]; pagination: { page: number; pageSize: number; total: number } }>(`${IBASE}${qs ? `?${qs}` : ''}`)
}

type InvoiceConfig = Parameters<typeof apiClient.post>[2]

export const createInvoiceApi = async (d: CreateInvoiceParams, requestKey?: string, config?: InvoiceConfig) =>
  apiClient.post<{ id: number }>(
    `${IBASE}`,
    d,
    requestKey ? { ...config, headers: { ...config?.headers, ...withRequestKeyHeaders(requestKey) } } : config,
  )

export const updateInvoiceApi = async (id: number, d: Partial<CreateInvoiceParams>) => {
  await apiClient.put(`${IBASE}/${id}`, d)
}

export const changeInvoiceStatusApi = async (id: number, action: 'certify' | 'deduct' | 'redFlush', requestKey?: string, config?: InvoiceConfig) =>
  apiClient.post<{ status: number }>(
    `${IBASE}/${id}/status`,
    { action },
    requestKey ? { ...config, headers: { ...config?.headers, ...withRequestKeyHeaders(requestKey) } } : config,
  )

export interface OrderInvoiceTrackingQuery {
  direction?: 'sale' | 'purchase'
  status?: '' | 'unbilled' | 'partial' | 'billed' | 'exempt'
  includeUnpaid?: boolean
  accountId?: number | ''
  keyword?: string
  startDate?: string
  endDate?: string
  page?: number
  pageSize?: number
}

export const getOrderInvoiceTrackingApi = async (params: OrderInvoiceTrackingQuery = {}) => {
  const q = new URLSearchParams()
  if (params.direction) q.set('direction', params.direction)
  if (params.status) q.set('status', params.status)
  if (params.includeUnpaid) q.set('includeUnpaid', '1')
  if (params.accountId) q.set('accountId', String(params.accountId))
  if (params.keyword) q.set('keyword', params.keyword)
  if (params.startDate) q.set('startDate', params.startDate)
  if (params.endDate) q.set('endDate', params.endDate)
  if (params.page) q.set('page', String(params.page))
  if (params.pageSize) q.set('pageSize', String(params.pageSize))
  const qs = q.toString()
  return apiClient.get<OrderInvoiceTrackingResponse>(`${IBASE}/order-tracking${qs ? `?${qs}` : ''}`, { listMode: 'paged' })
}

export const setOrderInvoiceExemptApi = async (d: { direction: 'sale' | 'purchase'; orderId: number; exempt: boolean }) =>
  apiClient.post<{ direction: string; orderId: number; invoiceExempt: boolean }>(`${IBASE}/order-exempt`, d)

export const deleteInvoiceApi = async (id: number) => {
  await apiClient.delete(`${IBASE}/${id}`)
}
