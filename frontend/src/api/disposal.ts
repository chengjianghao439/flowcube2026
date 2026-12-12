import type { AxiosRequestConfig } from 'axios'
import { payloadClient as client } from './client'
import type { PaginatedData } from '@/types'
import type {
  DisposalOrder,
  DisposalSuggestion,
  DisposalSuggestionParams,
  CreateDisposalParams,
  DisposalExecutionResult,
} from '@/types/disposal'

export const getDisposalSuggestionsApi = (params: DisposalSuggestionParams, config?: AxiosRequestConfig) =>
  client.get<PaginatedData<DisposalSuggestion>>('/disposals/suggestions', { ...config, params })

export const getDisposalListApi = (params: object, config?: AxiosRequestConfig) =>
  client.get<PaginatedData<DisposalOrder>>('/disposals', { ...config, params })

export const getDisposalDetailApi = (id: number, config?: AxiosRequestConfig) =>
  client.get<DisposalOrder>(`/disposals/${id}`, config)

export const createDisposalApi = (data: CreateDisposalParams, config?: AxiosRequestConfig) =>
  client.post<{ id: number; disposalNo: string }>('/disposals', data, config)

export const submitDisposalApi = (id: number) =>
  client.post<null>(`/disposals/${id}/submit`)

export const approveDisposalApi = (id: number) =>
  client.post<null>(`/disposals/${id}/approve`)

export const rejectDisposalApi = (id: number, reason?: string) =>
  client.post<null>(`/disposals/${id}/reject`, { reason })

export interface PendingPdaDisposalItem {
  id: number
  disposalId: number
  productId: number
  productCode: string
  productName: string
  unit: string
  quantity: number
  disposeType: number
  remark: string | null
}

export interface PendingPdaDisposal {
  id: number
  disposalNo: string
  warehouseId: number
  warehouseName: string
  status: number
  statusName: string
  remark: string | null
  approvedAt: string | null
  createdAt: string
  items: PendingPdaDisposalItem[]
}

export const getPendingPdaDisposalsApi = (params?: { page?: number; pageSize?: number }) =>
  client.get<{ list: PendingPdaDisposal[]; total: number; page: number; pageSize: number }>(
    '/disposals/pending-pda',
    { params, listMode: 'paged' },
  )

export const disposeDisposalApi = (
  id: number,
  requestKey: string,
  config?: AxiosRequestConfig,
  scans?: Array<{ itemId: number; containerId: number; qty: number }>,
) =>
  client.post<DisposalExecutionResult & { printJobIds?: number[] }>(
    `/disposals/${id}/dispose`,
    scans ? { scans } : {},
    {
      ...config,
      automaticReplay: false,
      _erpApiFallbackTried: true,
      skipGlobalError: true,
      headers: {
        ...config?.headers,
        'X-Request-Key': requestKey,
        'X-Client': 'pda',
      },
    },
  )

export const cancelDisposalApi = (id: number) =>
  client.post<null>(`/disposals/${id}/cancel`)
