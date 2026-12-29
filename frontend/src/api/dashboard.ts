import { payloadClient as client } from './client'
import { recordIdentityByFields } from './allRecords'
import type { DashboardSummary, LowStockItem, TrendPoint, TopStockItem, IncomingPurchases, DashboardLayout, CreditWarning } from '@/types/dashboard'

// low-stock.id 是商品 ID，不能当作跨仓汇总行的唯一键。
const lowStockIdentity = recordIdentityByFields('id', 'warehouseId')
const creditRiskIdentity = recordIdentityByFields('customerId')

export const getDashboardSummaryApi = () => client.get<DashboardSummary>('/dashboard/summary')
/** 通知、列表卡和风险计数共用已校验的第一页。总数按商品和仓库计项。 */
export async function getLowStockApi(threshold = 10) {
  const pageSize = 20
  const result = await client.get<import('@/types').PaginatedData<LowStockItem>>('/dashboard/low-stock', {
    params: { threshold, page: 1, pageSize }, listMode: 'summary',
  })
  const page = result?.pagination
  if (!page || page.page !== 1 || page.pageSize !== pageSize || !Number.isSafeInteger(page.total) || page.total < 0
      || !Array.isArray(result.list) || result.list.length !== Math.min(page.total, pageSize)) {
    throw new Error('低库存列表不完整，请刷新后重试')
  }
  if (new Set(result.list.map(lowStockIdentity)).size !== result.list.length) throw new Error('低库存数据重复，请刷新后重试')
  return result
}
export const getTrendApi            = (days?: number) => client.get<TrendPoint[]>('/dashboard/trend', { params: { days } })
export const getTopStockApi         = () => client.get<TopStockItem[]>('/dashboard/top-stock')
export const getIncomingPurchasesApi = () => client.get<IncomingPurchases>('/dashboard/incoming-purchases')
export const getCreditWarningApi = () => client.get<CreditWarning>('/dashboard/credit-warning')

/** 读取当前用户的仪表盘布局；从未个性化时后端返回 null，由前端回落到默认布局 */
export const getDashboardLayoutApi  = () => client.get<DashboardLayout | null>('/dashboard/layout')
export const saveDashboardLayoutApi = (layout: DashboardLayout) => client.put<DashboardLayout>('/dashboard/layout', layout)

/** 概览仅取首批及总数；明细默认继续读取完整列表。 */
export const getLowStockPageApi = (page = 1, listMode?: 'summary') => client.get<import('@/types').PaginatedData<LowStockItem>>('/dashboard/low-stock', {params:{page,pageSize:10}, listMode}, lowStockIdentity)
export const getCreditRiskPageApi = (page = 1) => client.get<import('@/types').PaginatedData<CreditWarning['top'][number]>>('/dashboard/credit-warning', {params:{page,pageSize:10}}, creditRiskIdentity)
