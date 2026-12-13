import { payloadClient as client } from './client'
import { withRequestKeyHeaders } from '@/lib/requestKey'
import { recordIdentityByFields } from './allRecords'

import type { BarcodePrintCategory, BarcodePrintRecordPage } from '@/types/print-jobs'
import type { PrintQueueDispatchHint } from '@/lib/printQueue'

const barcodeRecordIdentity = recordIdentityByFields('category', 'recordId')

export const getBarcodePrintRecordsApi = (params: {
  category: BarcodePrintCategory
  keyword?: string
  status?: string
  page?: number
  pageSize?: number
  inboundTaskId?: number
  recovery?: boolean
  inboundTaskItemId?: number
}) =>
  client.get<BarcodePrintRecordPage>('/print-jobs/barcodes', { params: { ...params, recovery: params.recovery ? '1' : undefined } }, barcodeRecordIdentity)

export const reprintBarcodeRecordApi = (data: {
  category: BarcodePrintCategory
  recordId: number
  recovery?: boolean
}, config?: Parameters<typeof client.post>[2], requestKey = '') =>
  client.post<{
    queued: boolean
    renderFailed?: boolean
    category: BarcodePrintCategory
    recordId: number
    requestId: number
    id?: number
    printStateLabel?: string
    printerCode?: string | null
    printerName?: string | null
    statusKey?: string
    dispatchHint?: PrintQueueDispatchHint | null
  }>('/print-jobs/barcodes/reprint', data, { ...config, headers: withRequestKeyHeaders(requestKey, config?.headers as Record<string, string>) })

export interface ReleasePrintJobsResult {
  releasedIds: number[]
  alreadyQueuedIds: number[]
  failedIds: number[]
  voidedIds: number[]
  noPrinterCount: number
  renderFailedCount: number
}

/**
 * 手动点击「打印」按钮：将待手动打印（status=4）的任务释放为待派发（status=0）立即出纸。
 * 幂等，不会对已在队列或已完成的任务重复出纸。
 */
export const releasePrintJobsApi = (jobIds: number[], batchAnchorId?: number) =>
  client.post<ReleasePrintJobsResult>('/print-jobs/release', { jobIds, batchAnchorId })
