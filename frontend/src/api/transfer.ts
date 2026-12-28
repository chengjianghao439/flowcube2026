import type { AxiosRequestConfig } from 'axios'
import { payloadClient as client } from './client'
import { withRequestKeyHeaders } from '@/lib/requestKey'
import type { PaginatedData } from '@/types'
export interface TransferItem { id:number; productId:number; productCode:string; productName:string; unit:string; articleNumber?:string|null; spec?:string|null; color?:string|null; quantity:number; deductedQty?:number; receivedQty?:number; remark?:string }
export interface TransferInTransitContainer { id:number; barcode:string; productId:number; productName?:string|null; qty:number }
export interface TransferDiscrepancy {
  id: number
  transferOrderId: number
  reason: string
  responsibleWarehouseId: number | null
  missingContainers: TransferInTransitContainer[]
  status: 1 | 2 | 3 | 4
  reportedByName?: string | null
  reportedAt?: string | null
  approvedByName?: string | null
  approvedAt?: string | null
  rejectReason?: string | null
  executedByName?: string | null
  executedAt?: string | null
}
export interface TransferOrder { id:number; orderNo:string; fromWarehouseId:number; fromWarehouseName:string; toWarehouseId:number; toWarehouseName:string; status:1|2|3|4|5; statusName:string; closedReason?:string|null; discrepancyStatus?:0|1|2; discrepancy?:TransferDiscrepancy|null; inTransitContainers?:TransferInTransitContainer[]; remark?:string; submittedAt?:string|null; submittedByName?:string|null; operatorName:string; createdAt:string; items?:TransferItem[] }
interface CreateTransferParams { fromWarehouseId:number; fromWarehouseName:string; toWarehouseId:number; toWarehouseName:string; remark?:string; items:Omit<TransferItem,'id'>[] }
export const getTransferListApi   = (p:object) => client.get<PaginatedData<TransferOrder>>('/transfer', {params:p})
export const getTransferDetailApi = (id:number) => client.get<TransferOrder>(`/transfer/${id}`)
export const createTransferApi    = (d:CreateTransferParams, requestKey?:string, config?:AxiosRequestConfig) =>
  client.post<{id:number;orderNo:string}>('/transfer', d, {
    ...config,
    ...(requestKey ? { headers: { ...config?.headers, ...withRequestKeyHeaders(requestKey) } } : {}),
  })
export const updateTransferApi    = (id:number, d:CreateTransferParams) => client.put<TransferOrder>(`/transfer/${id}`, d)
export const confirmTransferApi   = (id:number) => client.post<null>(`/transfer/${id}/confirm`)
export const cancelTransferApi    = (id:number) => client.post<null>(`/transfer/${id}/cancel`)
/** 纯未发出短发结案（有在途容器时必须走 PDA 到货差异登记 → ERP 审批 → PDA 损耗核销） */
export const forceCloseTransferApi = (id:number, reason:string) => client.post<null>(`/transfer/${id}/force-close`, { reason })
export const approveTransferDiscrepancyApi = (id:number) =>
  client.post<{ discrepancyId:number; transferId:number; discrepancyStatus:number }>(`/transfer/${id}/discrepancy/approve`)
export const rejectTransferDiscrepancyApi = (id:number, reason:string) =>
  client.post<{ discrepancyId:number; transferId:number; discrepancyStatus:number }>(`/transfer/${id}/discrepancy/reject`, { reason })

// ── PDA 调拨执行（仅 PDA：后端校验 X-Client: pda + 设备会话）──
export interface TransferScanResult { transferId:number; containerBarcode:string; productId:number; productName?:string; qty:number; locationId?:number; completed?:boolean }
export const scanOutTransferApi = (id:number, containerBarcode:string, requestKey?:string, config?:AxiosRequestConfig) =>
  client.post<TransferScanResult>(`/transfer/${id}/scan-out`, { containerBarcode }, {
    ...config,
    skipGlobalError: true,
    headers: {
      ...config?.headers,
      ...(requestKey ? withRequestKeyHeaders(requestKey, { 'X-Client':'pda' }) : { 'X-Client':'pda' }),
    },
  })
export const scanInTransferApi = (id:number, containerBarcode:string, locationId:number, requestKey?:string, config?:AxiosRequestConfig) =>
  client.post<TransferScanResult>(`/transfer/${id}/scan-in`, { containerBarcode, locationId }, {
    ...config,
    skipGlobalError: true,
    headers: {
      ...config?.headers,
      ...(requestKey ? withRequestKeyHeaders(requestKey, { 'X-Client':'pda' }) : { 'X-Client':'pda' }),
    },
  })
export const reportTransferDiscrepancyApi = (
  id: number,
  body: { reason: string; responsibleWarehouseId?: number | null },
  requestKey?: string,
  config?: AxiosRequestConfig,
) =>
  client.post<{ discrepancyId:number; transferId:number; discrepancyStatus:number }>(
    `/transfer/${id}/discrepancy/report`,
    body,
    {
      ...config,
      skipGlobalError: true,
      headers: {
        ...config?.headers,
        ...(requestKey ? withRequestKeyHeaders(requestKey, { 'X-Client':'pda' }) : { 'X-Client':'pda' }),
      },
    },
  )
export const executeTransferDiscrepancyApi = (
  id: number,
  requestKey?: string,
  config?: AxiosRequestConfig,
) =>
  client.post<{ transferId:number; discrepancyId:number; voidedCount:number; completed:boolean }>(
    `/transfer/${id}/discrepancy/execute`,
    {},
    {
      ...config,
      skipGlobalError: true,
      headers: {
        ...config?.headers,
        ...(requestKey ? withRequestKeyHeaders(requestKey, { 'X-Client':'pda' }) : { 'X-Client':'pda' }),
      },
    },
  )
