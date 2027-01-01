import type { AxiosRequestConfig } from 'axios'
import { payloadClient as client } from './client'
import { withRequestKeyHeaders } from '@/lib/requestKey'

export interface StockInitBookContainer {
  containerId: number
  barcode: string
  locationCode: string | null
  remainingQty: number
}

export interface StockInitScan {
  id: number
  entryType: 'existing' | 'missing' | 'new_container'
  containerId: number
  barcode: string
  locationId: number | null
  locationCode: string | null
  qty: number
  missingReason?: string | null
  printJobId: number | null
  labelConfirmedAt: string | null
  scannedByName: string | null
  scannedAt: string
}

export interface StockInitChangedBox {
  containerId: number
  barcode: string
  locationCode: string | null
  beforeQty: number
  verifiedQty: number
  delta: number
}

export interface StockInitDriftedBox {
  containerId: number
  barcode: string
  expectedQty: number
  currentQty: number | null
  reason: string
}

export interface StockInitItem {
  formalVersion: string
  id: number
  batchId: number
  rowIndex: number
  productId: number
  productCode: string
  productName: string
  allowDecimalQty?: boolean | null
  unit: string
  bookQtySnapshot: number
  targetQty: number
  verifiedQty: number | null
  zeroConfirmed?: boolean
  itemMode: 'opening' | 'reconcile'
  status: number
  verifiedAt: string | null
  evidenceInvalid?: boolean
  bookContainers?: StockInitBookContainer[]
  verifiedSnapshot?: StockInitBookContainer[]
  changedBoxes?: StockInitChangedBox[]
  driftedBoxes?: StockInitDriftedBox[]
  scans: StockInitScan[]
}

export interface StockInitBatch {
  id: number
  reviewVersion: string
  batchNo: string
  warehouseId: number
  warehouseName: string
  warehouseDeleted?: boolean
  mode: 'opening' | 'reconcile'
  status: number
  statusName: string
  remark: string | null
  createdByName: string | null
  approvalRequestedAt?: string | null
  approvedByName?: string | null
  approvedAt?: string | null
  rejectReason?: string | null
  executedByName: string | null
  executedAt: string | null
  createdAt: string
  itemCount: number
  verifiedItemCount: number
  items: StockInitItem[]
}

export const getErpStockInitBatchesApi = (params?: { status?: number }, config?: AxiosRequestConfig) =>
  client.get<StockInitBatch[]>('/import/stock-batches', { ...config, params })

export const getPendingStockInitBatchesApi = (config?: AxiosRequestConfig) =>
  client.get<StockInitBatch[]>('/import/stock-batches/pending', config)

export const getStockInitBatchApi = (id: number) =>
  client.get<StockInitBatch>(`/import/stock-batches/${id}`)

export const cancelStockInitBatchApi = (id: number, expectedReviewVersion: string, config?: AxiosRequestConfig) =>
  client.post<null>(`/import/stock-batches/${id}/cancel`, { expectedReviewVersion }, { ...config, skipGlobalError: true, automaticReplay: false })

function requireStockInitKey(requestKey: string) {
  const key = requestKey?.trim()
  if (!key || key.length > 128) throw new Error('期初请求键无效，请核对原操作')
  return key
}

export const verifyStockInitItemApi = async (
  batchId: number,
  itemId: number,
  body: {
    expectedFormalVersion: string
    existingScans?: Array<{ containerId: number; qty: number; reverified?: boolean }>
    missingScans?: Array<{ containerId: number; reason: string; reverified?: boolean }>
    newContainers?: Array<{ locationId: number; qty: number }>
    keepScanIds?: number[]
    confirmZero?: boolean
    zeroReason?: string | null
  },
  requestKey: string,
  config?: AxiosRequestConfig,
) =>
  client.post<{
    batchId: number
    itemId: number
    verifiedQty: number
    zeroConfirmed?: boolean
    createdBarcodes: Array<{ containerId: number; barcode: string; qty: number; locationCode: string; printJobId?: number | null }>
    printJobIds: number[]
  }>(`/import/stock-batches/${batchId}/items/${itemId}/verify`, { ...body, receiptVersion: 1 }, {
    ...config,
    automaticReplay: false,
    headers: withRequestKeyHeaders(requireStockInitKey(requestKey), { 'X-Client': 'pda' }),
    skipGlobalError: true,
  })

export const confirmStockInitScanBarcodeApi = (batchId: number, scanId: number, barcode: string, config?: AxiosRequestConfig) =>
  client.post<{
    scanId: number
    barcode: string
    confirmed: boolean
    previousFormalVersion: string
    formalVersion: string
  }>(
    `/import/stock-batches/${batchId}/scans/${scanId}/confirm-barcode`,
    { barcode },
    { ...config, headers: { 'X-Client': 'pda' }, skipGlobalError: true },
  )

export const requestStockInitApprovalApi = (batchId: number, expectedReviewVersion: string, config?: AxiosRequestConfig) =>
  client.post<{ id: number; batchNo: string; status: number }>(
    `/import/stock-batches/${batchId}/request-approval`,
    { expectedReviewVersion },
    { ...config, headers: { 'X-Client': 'pda' }, skipGlobalError: true, automaticReplay: false },
  )

export const approveStockInitBatchApi = (batchId: number, expectedReviewVersion: string, config?: AxiosRequestConfig) =>
  client.post<{ id: number; batchNo: string; status: number }>(
    `/import/stock-batches/${batchId}/approve`,
    { expectedReviewVersion },
    { ...config, skipGlobalError: true, automaticReplay: false },
  )

export const rejectStockInitBatchApi = (batchId: number, reason: string, expectedReviewVersion: string, config?: AxiosRequestConfig) =>
  client.post<{ id: number; batchNo: string; status: number; rejectReason: string }>(
    `/import/stock-batches/${batchId}/reject`,
    { reason, expectedReviewVersion },
    { ...config, skipGlobalError: true, automaticReplay: false },
  )

export const revokeStockInitApprovalApi = (batchId: number, reason: string | undefined, expectedReviewVersion: string, config?: AxiosRequestConfig) =>
  client.post<{ id: number; batchNo: string; status: number; rejectReason: string }>(
    `/import/stock-batches/${batchId}/revoke-approval`,
    { reason: reason?.trim() || undefined, expectedReviewVersion },
    { ...config, skipGlobalError: true, automaticReplay: false },
  )

export const completeStockInitBatchApi = async (
  batchId: number, requestKey: string, expectedReviewVersion: string, config?: AxiosRequestConfig,
) =>
  client.post<{ id: number; batchNo: string; status: number }>(
    `/import/stock-batches/${batchId}/complete`,
    { expectedReviewVersion, receiptVersion: 1 },
    {
      ...config,
      skipGlobalError: true,
      automaticReplay: false,
      headers: withRequestKeyHeaders(requireStockInitKey(requestKey), { 'X-Client': 'pda' }),
    },
  )
