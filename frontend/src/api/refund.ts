import { payloadClient as client } from './client'
import { withRequestKeyHeaders } from '@/lib/requestKey'
import type { PaginatedData } from '@/types'
import type { RefundOrder, CreateRefundParams } from '@/types/refund'
import type { AxiosRequestConfig } from 'axios'

export const getRefundListApi = (params: object) =>
  client.get<PaginatedData<RefundOrder>>('/refunds', { params })

export const getRefundDetailApi = (id: number) =>
  client.get<RefundOrder>(`/refunds/${id}`, { params: { trace: 1 } })

export const createRefundApi = (data: CreateRefundParams, requestKey: string, config?: AxiosRequestConfig) =>
  client.post<{ id: number; refundNo: string }>('/refunds', data, {
    ...config, automaticReplay: false, headers: withRequestKeyHeaders(requestKey),
  })

export const submitRefundApi = (id: number) =>
  client.post<null>(`/refunds/${id}/submit`)

// 后端 execute 走 beginResourceOperationRequest：带稳定 X-Request-Key 才能幂等，
// 否则网络重试会重复写 payment_records（2026-09-26 一致性审查 · 任务 4）。
/** 执行退款。带 requestKey 幂等：连点/断网重试不会重复退钱。 */
export const executeRefundApi = (
  id: number,
  requestKey?: string,
  config?: AxiosRequestConfig,
  expectedVersion?: string,
) =>
  client.post<{ id: number; refundNo: string; amount: number }>(
    `/refunds/${id}/execute`,
    expectedVersion == null ? undefined : { expectedVersion },
    { ...config, automaticReplay: false, ...(requestKey && { headers: withRequestKeyHeaders(requestKey) }) },
  )

export const cancelRefundApi = (id: number) =>
  client.post<null>(`/refunds/${id}/cancel`)
