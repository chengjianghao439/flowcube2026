import { withRequestKeyHeaders } from '@/lib/requestKey'
import { payloadClient as apiClient } from './client'
import type { PaginatedData } from '@/types'
import type { CreditOverride, CreateCreditOverrideParams } from '@/types/credit-override'

export const listCreditOverridesApi = (p: Record<string, unknown>) =>
  apiClient.get<PaginatedData<CreditOverride>>('/credit-overrides', { params: p })

export const getCreditOverrideApi = (id: number) =>
  apiClient.get<CreditOverride>(`/credit-overrides/${id}`)

export const createCreditOverrideApi = (d: CreateCreditOverrideParams, requestKey?: string) =>
  apiClient.post<{ id: number; overrideNo: string; overAmount: number }>(
    '/credit-overrides',
    d,
    requestKey ? { headers: withRequestKeyHeaders(requestKey) } : undefined,
  )

export const submitCreditOverrideApi = (id: number, requestKey?: string) =>
  apiClient.post<unknown>(
    `/credit-overrides/${id}/submit`,
    undefined,
    requestKey ? { headers: withRequestKeyHeaders(requestKey) } : undefined,
  )
export const cancelCreditOverrideApi = (id: number, requestKey?: string) =>
  apiClient.post<unknown>(
    `/credit-overrides/${id}/cancel`,
    undefined,
    requestKey ? { headers: withRequestKeyHeaders(requestKey) } : undefined,
  )
export type CreditApprovalIntent = { id: number; expectedTaskId: number; reason?: string }
export const approveCreditOverrideApi = ({id,...body}: CreditApprovalIntent) => apiClient.post<unknown>(`/credit-overrides/${id}/approve`, body, { headers: withRequestKeyHeaders(`credit-approve-${id}-${body.expectedTaskId}`) })
export const rejectCreditOverrideApi = ({id,...body}: CreditApprovalIntent) => apiClient.post<unknown>(`/credit-overrides/${id}/reject`, body, { headers: withRequestKeyHeaders(`credit-reject-${id}-${body.expectedTaskId}`) })
