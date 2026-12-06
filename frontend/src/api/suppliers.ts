import { payloadClient as apiClient } from './client'
import type { PaginatedData, QueryParams } from '@/types'
import type { Supplier, SupplierOption, CreateSupplierParams, UpdateSupplierParams } from '@/types/suppliers'

export interface SupplierPerformanceOrder {
  id: number
  orderNo: string
  orderDate: string
  expectedDate: string | null
  firstArrivalDate: string | null
  status: number
  closedReason: string | null
  totalAmount: number | null
  onTime: boolean | null
  delayDays: number | null
}

export interface SupplierPerformance {
  supplierId: number
  supplierName: string
  leadTimeDays: number
  orderCount: number
  completedCount: number
  shortCloseCount: number
  shortCloseRate: number | null
  totalOrderAmount: number | null
  evaluatedDeliveryCount: number
  onTimeCount: number
  onTimeRate: number | null
  avgDelayDays: number | null
  returnCount: number
  returnAmount: number | null
  returnRate: number | null
  recentOrders: SupplierPerformanceOrder[]
}

export const getSuppliersApi   = async (p: QueryParams, config?: Parameters<typeof apiClient.get>[1]) => apiClient.get<PaginatedData<Supplier>>('/suppliers', { ...config, params: p })
export const getSuppliersActiveApi = async () => apiClient.get<SupplierOption[]>('/suppliers/active')
export const getSupplierPerformanceApi = async (id: number) => apiClient.get<SupplierPerformance>(`/suppliers/${id}/performance`)
export const createSupplierApi = async (d: CreateSupplierParams) => apiClient.post<{id:number}>('/suppliers', d, { skipGlobalError: true })
export const updateSupplierApi = async (id: number, d: UpdateSupplierParams) => { await apiClient.put(`/suppliers/${id}`, d, { skipGlobalError: true }) }
export const deleteSupplierApi = async (id: number, config?: Parameters<typeof apiClient.delete>[1]) => { await apiClient.delete(`/suppliers/${id}`, config) }
