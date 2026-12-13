import { withSalePrintTotals } from '@/lib/salePrintTemplate'
import { payloadClient as client } from './client'

import type { PrintTemplate, CreateTemplateParams, UpdateTemplateParams } from '@/types/print-template'

export const getPrintCompanyInfoApi = (signal?: AbortSignal) =>
  client.get<{ companyName: string; companyContactLine: string; companyAddress: string }>(
    '/print-templates/company-info', { signal, skipGlobalError: true },
  )

export const getPrintTemplateListApi   = (params?: { type?: number }) => client.get<PrintTemplate[]>('/print-templates', { params }).then(list => list.map(withSalePrintTotals))
export const getPrintTemplateDetailApi = (id: number)                  => client.get<PrintTemplate>(`/print-templates/${id}`).then(withSalePrintTotals)
export const createPrintTemplateApi    = (data: CreateTemplateParams)  => client.post<{ id: number }>('/print-templates', data)
export const updatePrintTemplateApi    = ({ id, ...data }: UpdateTemplateParams) => client.put<null>(`/print-templates/${id}`, data)
export const setDefaultPrintTemplateApi = (id: number) => client.post<null>(`/print-templates/${id}/default`)
export const deletePrintTemplateApi    = (id: number, config?: Parameters<typeof client.delete>[1]) => client.delete<null>(`/print-templates/${id}`, config)

/** 只取一条有权限的真实预览记录，不触发业务列表全量读取。 */
export const getPrintTemplatePreviewApi = (type: number, signal?: AbortSignal) => client.get<import('@/lib/printTemplatePreview').PrintTemplatePreview | null>('/print-templates/preview-data', { params: { type }, signal, listMode: 'summary', skipGlobalError: true })

/** Uses the same raster renderer as print enqueue; no source records are fetched here. */
export const renderLabelPreviewApi = (data: {
  layout: import('@/types/print-template').TemplateLayout
  data: Record<string, string>
  paperSize: import('@/types/print-template').PaperSize
}, signal?: AbortSignal) => client.post<{
  imageDataUrl: string; widthDots: number; heightDots: number; widthMm: number; heightMm: number; dpi: 203 | 300
}>('/print-templates/render-label', data, { signal, skipGlobalError: true })
