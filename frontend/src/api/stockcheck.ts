import apiClient, { getApiClientBaseRevision, payloadClient as client } from './client'
import { getOperationRequestStatusApi } from './operation-requests'
import { useAuthStore } from '@/store/authStore'
import type { PaginatedData } from '@/types'
import type { StockCheck, CreateCheckParams, CreatedStockcheck, AbcBasis, AbcClassRow, CycleCandidate, CycleRulesResult, CoverageRow, PendingScanCheck, ScanCheckDetail, SaveLocationScansResult } from '@/types/stockcheck'
import { SURPLUS_REQUEST_VERSION } from '@/types/stockcheck'
import { withRequestKeyHeaders } from '@/lib/requestKey'
export const getCheckListApi   = (params: object) => client.get<PaginatedData<StockCheck>>('/stockcheck', { params })
export const getCheckDetailApi = (id: number) => client.get<StockCheck>(`/stockcheck/${id}`)
export const createCheckApi    = (data: CreateCheckParams, requestKey?: string, config?: Parameters<typeof client.post>[2]) =>
  client.post<CreatedStockcheck>('/stockcheck', data, {
    ...config,
    automaticReplay: false,
    ...(requestKey ? { headers: { ...config?.headers, ...withRequestKeyHeaders(requestKey) } } : {}),
  })
export const requestCheckApprovalApi = (id: number) =>
  client.post<StockCheck>(`/stockcheck/${id}/request-approval`, {}, { headers: { 'X-Client': 'pda' }, skipGlobalError: true })

const decisionConfig = { automaticReplay: false, skipGlobalError: true } as const

export const approveCheckDiffApi = (id: number, expectedReviewVersion: string, requestKey: string) =>
  client.post<Pick<StockCheck, 'id' | 'status'>>(`/stockcheck/${id}/approve-diff`, { expectedReviewVersion }, {
    ...decisionConfig, headers: withRequestKeyHeaders(requestKey, { 'X-Client': 'pda' }),
  })

export const rejectCheckDiffApi = (id: number, reason: string, expectedReviewVersion: string, requestKey: string) =>
  client.post<Pick<StockCheck, 'id' | 'status'>>(`/stockcheck/${id}/reject-diff`, { reason, expectedReviewVersion }, {
    ...decisionConfig, headers: withRequestKeyHeaders(requestKey, { 'X-Client': 'pda' }),
  })

export const cancelCheckApi = (id: number, requestKey: string) =>
  client.post<null>(`/stockcheck/${id}/cancel`, {}, {
    ...decisionConfig, headers: withRequestKeyHeaders(requestKey, { 'X-Client': 'pda' }),
  })

export interface RegisterSurplusBody { locationId: number; qty: number; remark?: string }
export interface RegisterSurplusResult {
  checkId: number
  itemId: number
  locationId: number
  surplusId: number
  containerId: number
  barcode: string
  locationCode: string
  qty: number
  printJobId: number | null
  actualQty: number | null
}
export const registerCheckSurplusApi = (
  id: number, itemId: number, body: RegisterSurplusBody, requestKey: string, config: Parameters<typeof client.post>[2],
) =>
  client.post<RegisterSurplusResult>(`/stockcheck/${id}/items/${itemId}/surplus`, { surplusRequestVersion: SURPLUS_REQUEST_VERSION, payload: body }, {
    ...config, skipGlobalError: true, headers: { ...config?.headers, 'X-Client': 'pda', ...withRequestKeyHeaders(requestKey) },
  })

export const confirmCheckSurplusBarcodeApi = (id: number, surplusId: number, barcode: string) =>
  client.post<{ surplusId: number; barcode: string; confirmed: boolean }>(
    `/stockcheck/${id}/surplus/${surplusId}/confirm-barcode`,
    { barcode },
    { headers: { 'X-Client': 'pda' }, skipGlobalError: true },
  )

// 每份盘点仅能正式执行一次，仅限审批通过(5)后由 PDA 触发落账。
export async function submitCheckApi(id: number) {
  const { user, sessionGeneration } = useAuthStore.getState()
  if (!user?.id) throw new Error('登录状态已变化，请重新打开盘点单')
  const requestKey = `stockcheck-submit-${user.id}-${id}`
  const baseURL = apiClient.defaults.baseURL
  const revision = getApiClientBaseRevision()
  const config = { baseURL, automaticReplay: false as const, _erpApiFallbackTried: true, skipGlobalError: true }
  try {
    return await client.post<null>(`/stockcheck/${id}/submit`, undefined, {
      ...config, headers: withRequestKeyHeaders(requestKey, { 'X-Client': 'pda' }),
    })
  } catch (error) {
    const status = (error as { status?: number })?.status
    if (status && status < 500 && status !== 408) throw error
    if (revision !== getApiClientBaseRevision() || sessionGeneration !== useAuthStore.getState().sessionGeneration) throw error
    const receipt = await getOperationRequestStatusApi(requestKey, `stockcheck.submit.${id}`, config).catch(() => null)
    if (revision !== getApiClientBaseRevision() || sessionGeneration !== useAuthStore.getState().sessionGeneration) throw error
    if (receipt?.status === 'success' && receipt.resourceType === 'stockcheck' && Number(receipt.resourceId) === id) return null
    throw new Error('盘点执行结果待核对，请刷新详情；仍为待执行时可用原请求重试')
  }
}
export const refreshCheckItemApi = (id: number, itemId: number, expectedFormalVersion: string, requestKey: string) =>
  client.post<{ itemId: number; productName: string; bookQty: number }>(
    `/stockcheck/${id}/items/${itemId}/refresh`, { expectedFormalVersion }, { ...decisionConfig, headers: withRequestKeyHeaders(requestKey, { 'X-Client': 'pda' }) },
  )
export const confirmCheckDraftApi = (id: number) => client.post<null>(`/stockcheck/${id}/confirm`, undefined, { skipGlobalError: true })
export const removeCheckDraftItemApi = (id: number, itemId: number) => client.delete<null>(`/stockcheck/${id}/items/${itemId}`, { skipGlobalError: true })
export const cancelCheckDraftApi = (id: number) => client.post<null>(`/stockcheck/${id}/cancel-draft`, undefined, {
  skipGlobalError: true, automaticReplay: false, headers: withRequestKeyHeaders(`stockcheck-cancel-draft-${id}`),
})

// PDA 扫码盘点（文档13 §4.3）：一律扫容器码——个体扫到即计 1，数量容器扫码后填实盘数
/** PDA 任务池：进行中、待审批和待落账的盘点单 */
export const getPendingScanChecksApi = () => client.get<PendingScanCheck[]>('/stockcheck/scan/pending')
/** PDA 作业页：该盘点单的明细行（含账面/已扫容器数与已扫明细） */
export const getScanCheckItemsApi = (id: number) => client.get<ScanCheckDetail>(`/stockcheck/${id}/scan-items`)
/** 提交某行现场扫到的全部条码（整行替换语义，天然幂等；实盘数由各行实盘之和派生） */
export const saveCheckItemScansApi = (id: number, itemId: number, scans: { barcode: string; countedQty?: number; scannedLocationId?: number | null; confirmOverCount?: boolean }[], requestKey: string, config: Parameters<typeof client.post>[2], expectedFormalVersion: string | null) =>
  client.post<{ itemId: number; scannedContainers: number; actualQty: number; bookQty: number; diffQty: number }>(
    `/stockcheck/${id}/items/${itemId}/scan`,
    {
      scans,
      ...(expectedFormalVersion ? { expectedFormalVersion } : {}),
    },
    { ...config, skipGlobalError: true, headers: { ...config?.headers, 'X-Client': 'pda', ...(requestKey ? withRequestKeyHeaders(requestKey) : {}) } },
  )

/** 按库位提交本货架扫到的全部条码（按库位替换语义，自动识别串位货并回写对应盘点行） */
export const saveCheckLocationScansApi = (id: number, locationId: number, scans: { barcode: string; countedQty?: number; expectedScanVersion?: string }[], requestKey: string, config: Parameters<typeof client.post>[2], expectedFormalVersion: string | null) =>
  client.post<SaveLocationScansResult>(
    `/stockcheck/${id}/locations/${locationId}/scan`,
    {
      scans,
      ...(expectedFormalVersion ? { expectedFormalVersion } : {}),
    },
    { ...config, skipGlobalError: true, headers: { ...config?.headers, 'X-Client': 'pda', ...(requestKey ? withRequestKeyHeaders(requestKey) : {}) } },
  )

// 分批盘点 ABC / 候选（文档 08）
export const getAbcBasisApi = (warehouseId: number, signal?: AbortSignal) =>
  client.get<AbcBasis>('/stockcheck/abc/basis', {
    params: { warehouseId }, signal, listMode: 'summary', skipGlobalError: true, automaticReplay: false, _erpApiFallbackTried: true,
  })
export const recomputeAbcApi = (data: { warehouseId: number; metricType: string; windowDays?: number; expectedVersion: string }, config?: Parameters<typeof client.post>[2]) =>
  client.post<{ warehouseId: number; metricType: string; windowDays: number; classified: number; totalMetric: number }>('/stockcheck/abc/recompute', data, {
    ...config, automaticReplay: false, _erpApiFallbackTried: true,
  })
type AbcPage = PaginatedData<AbcClassRow> & { snapshotId: string }
export const getAbcListApi = (params: { warehouseId: number; abcClass?: string; keyword?: string }, signal?: AbortSignal) =>
  client.get<AbcPage | AbcClassRow[]>('/stockcheck/abc', { params, listBatchSize: 500, signal, skipGlobalError: true })
export const getCycleCandidatesApi = (params: { warehouseId: number; scopeType?: string; scopeValue?: string }) =>
  client.get<CycleCandidate>('/stockcheck/cycle/candidates', { params, skipGlobalError: true })
export const getCycleRulesApi = (warehouseId?: number) =>
  client.get<CycleRulesResult>('/stockcheck/cycle/rules', { params: warehouseId ? { warehouseId } : {} })
export const getCoverageApi = (params: { warehouseId?: number }) =>
  client.get<CoverageRow[]>('/stockcheck/cycle/coverage', { params })
export const saveCycleRulesApi = (data: { warehouseId?: number; expectedVersion?: string; rules: { abcClass: string; intervalDays: number; batchLimit: number; enabled?: boolean }[] }, config?: Parameters<typeof client.put>[2]) =>
  client.put<CycleRulesResult>('/stockcheck/cycle/rules', data, config)
