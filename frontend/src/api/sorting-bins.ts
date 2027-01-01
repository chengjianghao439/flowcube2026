import { submitLabelIssue } from '@/lib/printReprintIntent'
import { withRequestKeyHeaders } from '@/lib/requestKey'
import { desktopLocalPrintRequestHeaders } from '@/lib/desktopLocalPrint'
import type { PrintDispatchHint } from './racks'
import { payloadClient as client } from './client'

export type SortingBinPickStage = 'done' | 'partial' | 'not_started'

export interface SortingBin {
  id: number
  code: string
  warehouseId: number
  warehouseName?: string
  status: 1 | 2          // 1=空闲 2=占用
  statusName: string
  currentTaskId: number | null
  currentTaskNo: string | null
  currentTaskPriority?: number | null
  customerName: string | null
  taskStatus?: number | null
  totalRequired?: number
  totalPicked?: number
  totalSorted?: number
  pickStage?: SortingBinPickStage | null
  remark: string | null
  capacity: number | null
  createdAt: string
  updatedAt: string
}

interface SortScanResult {
  productCode: string
  productName: string
  unit: string
  requiredQty: number
  pickedQty: number
  itemId: number
  taskId: number
  taskNo: string
  priority?: number
  customerName: string
  warehouseId: number
  sortingBinId: number | null
  sortingBinCode: string | null
  taskItemCount: number
  /** 商品码路径：该明细全部盒取货量（含未分拣标签）与旧码可报份额 = pickedQty - labelTotalQty */
  labelTotalQty?: number
  sortableQty?: number
  /** 扫的是取货码（整件 I 码）时才有的字段 */
  isPickCode?: boolean
  containerId?: number
  qty?: number
}

export const scanProductForSortApi = (code: string) =>
  client.get<SortScanResult | null>('/sorting-bins/scan', { params: { code }, skipGlobalError: true })

export interface SortingBinOrderItem {
  itemId: number
  productId: number
  productCode: string
  productName: string
  unit: string
  articleNumber: string | null
  spec: string | null
  color: string | null
  requiredQty: number
  pickedQty: number
  sortedQty: number
  checkedQty: number
  unpickedQty: number
  pendingSortQty: number
}

export interface SortingBinSortedRecord {
  id: number
  containerId: number | null
  barcode: string | null
  productId: number
  productCode: string
  productName: string
  unit: string
  articleNumber: string | null
  spec: string | null
  color: string | null
  qty: number
  isPickLabel: boolean
  isLegacyProductSort: boolean
  sorterId: number | null
  sorterName: string | null
  pickerName: string | null
  sortedAt: string | null
  pickedAt: string | null
}

export interface SortingBinPendingSortRecord {
  itemId: number
  containerId: number | null
  barcode: string | null
  productId: number
  productCode: string
  productName: string
  unit: string
  articleNumber: string | null
  spec: string | null
  color: string | null
  qty: number
  isPickLabel: boolean
  locationCode: string | null
  pickerId: number | null
  pickerName: string
  pickedAt: string | null
}

export interface SortingBinDetail {
  bin: SortingBin
  task: {
    id: number
    taskNo: string
    taskType: string
    saleOrderId: number | null
    saleOrderNo: string | null
    customerName: string | null
    warehouseId: number
    warehouseName: string | null
    status: number
    statusName: string
    priority: number
    remark: string | null
    createdAt: string
  } | null
  summary: {
    totalRequired: number
    totalPicked: number
    totalSorted: number
    totalPendingSort: number
    totalUnpicked: number
  }
  orderItems: SortingBinOrderItem[]
  sortedRecords: SortingBinSortedRecord[]
  pendingSortRecords: SortingBinPendingSortRecord[]
}

export const getSortingBinsApi = (params?: { keyword?: string; status?: number; warehouseId?: number }) =>
  client.get<SortingBin[]>('/sorting-bins', { params })

export const getSortingBinDetailApi = (binId: number) =>
  client.get<SortingBinDetail>(`/sorting-bins/${binId}/detail`, { skipGlobalError: true })

export const createSortingBinApi = (data: { code: string; warehouseId: number; remark?: string }) =>
  client.post<{ id: number; code: string }>('/sorting-bins', data)

export const batchCreateSortingBinsApi = (data: { warehouseId: number; prefix: string; from: number; to: number }) =>
  client.post<{ id: number; code: string }[]>('/sorting-bins/batch', data)

export const updateSortingBinApi = (id: number, data: { remark?: string; capacity?: number | null }) =>
  client.patch(`/sorting-bins/${id}`, data)

export type SortingBinRelease = { binId: number; taskId: number; replayed?: boolean }
export const releaseSortingBinApi = (id: number, expectedTaskId: number, requestKey: string) =>
  client.post<SortingBinRelease>(`/sorting-bins/${id}/release`, { expectedTaskId }, {
    headers: withRequestKeyHeaders(requestKey), skipGlobalError: true,
  })

export const deleteSortingBinApi = (id: number) =>
  client.delete(`/sorting-bins/${id}`)

export const autoAssignSortingBinsApi = (requestKey: string) =>
  client.post<{ assignedCount: number }>(
    '/sorting-bins/auto-assign',
    {},
    { skipGlobalError: true, headers: withRequestKeyHeaders(requestKey, { 'X-Client': 'pda' }) },
  )

export interface SortingBinPrintLabelResult {
  replayed?: boolean
  queued: boolean
  jobId: number | null
  printerCode: string | null
  printerName: string | null
  dispatchHint?: PrintDispatchHint | null
  contentType?: string | null
  content?: string | null
}

export interface SortingBinBatchPrintResult {
  replayed?: boolean
  total: number
  queuedCount: number
  unprintableCount: number
  jobIds: number[]
  printerName: string | null
  dispatchHint?: PrintDispatchHint | null
}

export const printSortingBinLabelApi = (id: number) =>
  submitLabelIssue<SortingBinPrintLabelResult>('print.sortingBin', [id], (key, config) =>
    client.post<SortingBinPrintLabelResult>('/sorting-bins/' + id + '/print-label', {}, {
      ...config, headers: withRequestKeyHeaders(key, desktopLocalPrintRequestHeaders()),
    }), result => result.queued === true
      ? Number.isSafeInteger(result.jobId) && Number(result.jobId) > 0
      : result.queued === false && result.jobId === null)

export const printSortingBinLabelsApi = (ids: number[]) => {
  const original = [...ids]
  return submitLabelIssue<SortingBinBatchPrintResult>('print.sortingBins', original, (key, config) =>
    client.post<SortingBinBatchPrintResult>('/sorting-bins/print-labels', { ids: original }, {
      ...config, headers: withRequestKeyHeaders(key, desktopLocalPrintRequestHeaders()),
    }), result => result.total === new Set(original).size
      && Array.isArray(result.jobIds) && result.jobIds.length === result.queuedCount
      && result.jobIds.every(id => Number.isSafeInteger(id) && id > 0)
      && result.queuedCount === new Set(result.jobIds).size
      && Number.isSafeInteger(result.unprintableCount) && result.unprintableCount >= 0
      && result.total === result.queuedCount + result.unprintableCount)
}
