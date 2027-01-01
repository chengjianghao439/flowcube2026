import { payloadClient as apiClient } from './client'
import { desktopLocalPrintRequestHeaders } from '@/lib/desktopLocalPrint'
import type { PaginatedData, QueryParams } from '@/types'
import type { Location, CreateLocationParams, UpdateLocationParams } from '@/types/locations'
import type { PrintDispatchHint } from './racks'

export async function getLocationsApi(
  params: QueryParams & { warehouseId?: number; zone?: string; codeOrZone?: string; includeContainerCount?: 1 },
  config?: Parameters<typeof apiClient.get>[1],
): Promise<PaginatedData<Location>> {
  const res = await apiClient.get<PaginatedData<Location>>('/locations', { ...config, params })
  return res
}

export async function createLocationApi(data: CreateLocationParams, config?: Parameters<typeof apiClient.post>[2]): Promise<{ id: number }> {
  const res = await apiClient.post<{ id: number }>('/locations', data, config)
  return res
}

export async function updateLocationApi(id: number, data: UpdateLocationParams, config?: Parameters<typeof apiClient.put>[2]): Promise<void> {
  await apiClient.put(`/locations/${id}`, data, config)
}

export async function deleteLocationApi(id: number, config?: Parameters<typeof apiClient.delete>[1]): Promise<void> {
  await apiClient.delete(`/locations/${id}`, config)
}

interface ScannedLocation {
  id: number
  code: string
  barcode?: string | null
  warehouseId?: number | null
  status?: number
}

/** 按库位编码或标签查找当前仓库的启用库位。 */
export async function getLocationByCodeApi(
  code: string,
  config?: Parameters<typeof apiClient.get>[1],
): Promise<ScannedLocation | null> {
  const res = await apiClient.get<ScannedLocation>(`/locations/code/${encodeURIComponent(code)}`, { skipGlobalError: true, ...config })
  return res ?? null
}

/** 库位标签打印（与货架标签打印同构：入队 + 桌面端本机 RAW 出纸） */
interface PrintLocationLabelResult {
  queued: boolean
  jobId: number | null
  printerCode: string | null
  printerName: string | null
  dispatchHint?: PrintDispatchHint | null
  /** 入队成功时返回 ZPL，供桌面端本机 RAW 出纸 */
  contentType?: string | null
  content?: string | null
}

export async function printLocationLabelApi(id: number): Promise<PrintLocationLabelResult> {
  const res = await apiClient.post<PrintLocationLabelResult>(
    `/locations/${Number(id)}/print-label`,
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
