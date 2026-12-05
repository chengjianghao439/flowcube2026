import { payloadClient as client } from './client'
import type { PaginatedData } from '@/types'

export interface FixedAsset {
  id: number
  assetNo: string
  assetName: string
  category: string | null
  departmentId: number | null
  departmentName: string | null
  acquireDate: string
  originalCost: number
  residualRate: number
  usefulMonths: number
  deprMethod: number
  status: number
  disposeDate: string | null
  disposeType: number | null
  disposeTypeName: string | null
  disposeIncome: number | null
  disposeAccountId?: number | null
  acquirePaymentMode?: string | null
  acquireAccountId?: number | null
  isActive: boolean
  remark: string | null
  monthlyDepr: number
  periodsDepreciated: number
  accumDepr: number
  netBookValue: number
  createdAt: string
  deprHistory?: Array<{
    id: number
    period: string
    deprDate: string
    monthlyAmount: number
    accumAmount: number
    isDisposal: boolean
  }>
}

interface CreateFixedAssetParams {
  assetName: string
  category?: string | null
  departmentId?: number | null
  departmentName?: string | null
  acquireDate: string
  originalCost: number
  residualRate?: number
  usefulMonths: number
  acquirePaymentMode?: 'bank' | 'payable' | 'opening'
  acquireAccountId?: number | null
  remark?: string | null
}

interface DeprResult {
  period: string
  ran: number
  skipped: number
  vouchers: Array<{ assetId: number; assetName: string; monthly: number }>
}

export const listFixedAssetsApi = (params: Record<string, unknown>) =>
  client.get<PaginatedData<FixedAsset>>('/fixed-assets', { params, listMode: 'paged' })
export const getFixedAssetDetailApi = (id: number) =>
  client.get<FixedAsset>(`/fixed-assets/${id}`)
export const createFixedAssetApi = (data: CreateFixedAssetParams) => client.post<{ id: number; assetNo: string }>('/fixed-assets', data)
export const updateFixedAssetApi = (id: number, data: Partial<CreateFixedAssetParams>) =>
  client.put<unknown>(`/fixed-assets/${id}`, data)
export const deleteFixedAssetApi = (id: number) =>
  client.delete<unknown>(`/fixed-assets/${id}`)
export const runDepreciationApi = (period?: string) => client.post<DeprResult>('/fixed-assets/depreciation/run', period ? { period } : {})
export const reverseDepreciationApi = (period: string) =>
  client.post<{ period: string; reversed: number }>('/fixed-assets/depreciation/reverse', { period })
export interface DisposeFixedAssetParams {
  disposeType: number
  disposeDate: string
  income?: number
  expense?: number
  disposeAccountId?: number | null
}

export const disposeFixedAssetApi = (id: number, data: DisposeFixedAssetParams, companyId: number) =>
  client.post<{ id: number; disposeNo: string; netBook: number; gain: number }>(
    `/fixed-assets/${id}/dispose`, data, { _companyScopeId: companyId, skipGlobalError: true },
  )
