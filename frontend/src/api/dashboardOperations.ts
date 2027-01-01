import type { PaginatedData } from '@/types'
import type { StockCheck } from '@/types/stockcheck'
import { payloadClient } from './client'
import { getInboundTasksApi } from './inbound-tasks'

type OutboundProgress = Record<'picking' | 'sorting' | 'checking' | 'packing' | 'shipping' | 'urgent', number>

export const getOutboundProgress = (signal: AbortSignal) =>
  payloadClient.get<OutboundProgress>('/warehouse-tasks/stats', { signal, skipGlobalError: true })

// 卡片只需三个状态的总数，不触发列表自动取齐。
export const getInboundProgress = (signal: AbortSignal) =>
  Promise.all(([1, 2, 3] as const).map(async status => {
    const result = await getInboundTasksApi({ status, page: 1, pageSize: 1 }, { signal, listMode: 'summary', skipGlobalError: true })
    if (!result || !Number.isSafeInteger(result.pagination?.total) || result.pagination.total < 0) throw new Error('未取得收货订单数量')
    return { status, count: result.pagination.total }
  }))

export const getRecentChecks = (signal: AbortSignal) =>
  payloadClient.get<PaginatedData<StockCheck>>('/stockcheck', {
    params: { page: 1, pageSize: 5 }, listMode: 'summary', signal, skipGlobalError: true,
  })
