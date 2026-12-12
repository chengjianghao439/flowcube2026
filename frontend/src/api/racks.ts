import { payloadClient as apiClient } from './client'
import { desktopLocalPrintRequestHeaders } from '@/lib/desktopLocalPrint'
import type { PaginatedData, QueryParams } from '@/types'
import type {
  Rack,
  CreateRackParams,
  UpdateRackParams,
  ProductRackBinding,
  RackBindingTarget,
  CreateRackBindingResult,
} from '@/types/racks'

export async function getRacksApi(
  params: QueryParams & { warehouseId?: number; zone?: string },
): Promise<PaginatedData<Rack>> {
  const res = await apiClient.get<PaginatedData<Rack>>('/racks', { params })
  return res
}

export async function createRackApi(data: CreateRackParams, config?: Parameters<typeof apiClient.post>[2]): Promise<Rack> {
  const res = await apiClient.post<Rack>('/racks', data, config)
  return res
}

export async function updateRackApi(id: number, data: UpdateRackParams, config?: Parameters<typeof apiClient.put>[2]): Promise<Rack> {
  const res = await apiClient.put<Rack>(`/racks/${id}`, data, config)
  return res
}

export async function deleteRackApi(id: number, config?: Parameters<typeof apiClient.delete>[1]): Promise<void> {
  await apiClient.delete(`/racks/${id}`, config)
}

export type PrintDispatchHint = {
  code: string
  message: string
  onlineClients: number
  sseClients?: number
}

interface PrintRackLabelResult {
  queued: boolean
  jobId: number | null
  printerCode: string | null
  printerName: string | null
  dispatchHint?: PrintDispatchHint | null
  /** 入队成功时返回 ZPL，供桌面端本机 RAW 出纸 */
  contentType?: string | null
  content?: string | null
}

export async function printRackLabelApi(id: number): Promise<PrintRackLabelResult> {
  const res = await apiClient.post<PrintRackLabelResult>(
    `/racks/${Number(id)}/print-label`,
    {},
    { skipGlobalError: true, headers: desktopLocalPrintRequestHeaders() },
  )
  return (
    res ?? {
      queued: false,
      jobId: null,
      printerCode: null,
      printerName: null,
    }
  )
}

type RackScanHintResult = {
  kind: 'invalid' | 'ok' | 'warn' | 'binding'
  message: string
}

export async function scanRackHintApi(body: {
  warehouseId: number
  rackCode: string
  scanRaw: string
  excludeRackId?: number
}, config?: Parameters<typeof apiClient.post>[2]): Promise<RackScanHintResult> {
  const res = await apiClient.post<RackScanHintResult>('/racks/scan-hint', body, config)
  return res
}

export async function resolveRackBindingTargetApi(code: string): Promise<RackBindingTarget> {
  return apiClient.get<RackBindingTarget>('/racks/bindings/resolve-target', {
    params: { code },
    skipGlobalError: true,
    headers: { 'X-Client': 'pda' },
  })
}

export async function getRackBindingsApi(params: {
  productId?: number
  rackId?: number
  locationId?: number
  warehouseId?: number
}): Promise<ProductRackBinding[]> {
  return apiClient.get<ProductRackBinding[]>('/racks/bindings', {
    params,
    skipGlobalError: true,
    headers: { 'X-Client': 'pda' },
  })
}

export async function createRackBindingApi(body: {
  rackId: number
  locationId?: number | null
  productId?: number
  scanCode?: string
  setAsPrimary?: boolean
}): Promise<CreateRackBindingResult> {
  return apiClient.post<CreateRackBindingResult>('/racks/bindings', body, {
    skipGlobalError: true,
    headers: { 'X-Client': 'pda' },
  })
}

export async function setPrimaryRackBindingApi(bindingId: number): Promise<ProductRackBinding> {
  return apiClient.patch<ProductRackBinding>(`/racks/bindings/${bindingId}/primary`, {}, {
    skipGlobalError: true,
    headers: { 'X-Client': 'pda' },
  })
}

export async function deleteRackBindingApi(bindingId: number): Promise<{ unboundId: number; promotedBindingId: number | null }> {
  return apiClient.delete<{ unboundId: number; promotedBindingId: number | null }>(`/racks/bindings/${bindingId}`, {
    skipGlobalError: true,
    headers: { 'X-Client': 'pda' },
  })
}
