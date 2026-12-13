import { PRINT_DEFAULTS } from '@/generated/printDefaults'
import { withSalePrintTotals } from '@/lib/salePrintTemplate'
import { payloadClient as client } from './client'

import type { PrintTemplate, TemplateListItem, CreateTemplateParams, UpdateTemplateParams } from '@/types/print-template'

export const getPrintCompanyInfoApi = (signal?: AbortSignal) =>
  client.get<{ companyName: string; companyContactLine: string; companyAddress: string }>(
    '/print-templates/company-info', { signal, skipGlobalError: true },
  )

// 混合版本期间，旧服务可能仍返回已停用的模板。
export const getPrintTemplateListApi = (params?: { type?: number }, signal?: AbortSignal) =>
  client.get<TemplateListItem[]>('/print-templates', { params, signal, skipGlobalError: true })
    .then(list => list.filter(t => Object.hasOwn(PRINT_DEFAULTS, t.type)).map(t => t.invalidReason !== undefined ? t : withSalePrintTotals(t)))
export const getPrintTemplateDetailApi = async (id: number) => {
  const template = await client.get<PrintTemplate>(`/print-templates/${id}`)
  if (!Object.hasOwn(PRINT_DEFAULTS, template.type)) throw new Error('模板不存在')
  return withSalePrintTotals(template)
}
export const createPrintTemplateApi    = (data: CreateTemplateParams)  => client.post<{ id: number }>('/print-templates', data, { skipGlobalError: true })
export const updatePrintTemplateApi = ({ id, ...data }: UpdateTemplateParams) =>
  client.put<{ revision: string }>(`/print-templates/${id}`, data, { skipGlobalError: true })
export const setDefaultPrintTemplateApi = ({ id, revision }: TemplateListItem) =>
  client.post<null>(`/print-templates/${id}/default`, { revision }, { skipGlobalError: true })
export const deletePrintTemplateApi = ({ id, revision }: TemplateListItem) =>
  client.delete<null>(`/print-templates/${id}`, { params: { revision }, skipGlobalError: true })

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
