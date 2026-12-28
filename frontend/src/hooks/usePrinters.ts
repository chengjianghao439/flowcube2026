import { submitLabelIssue } from '@/lib/printReprintIntent'
import { withRequestKeyHeaders } from '@/lib/requestKey'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { payloadClient as apiClient } from '@/api/client'
import { useSectionActive } from '@/components/layout/SectionVisibilityContext'
import { triggerPrintPoll } from '@/lib/printQueue'

const PRINTERS_QUERY_KEY = 'printers'

export type PrinterPrintMode = 'driver' | 'zpl_raw' | 'tspl_raw'

export const PRINT_MODE_LABELS: Record<PrinterPrintMode, string> = {
  driver: '系统驱动（通用）',
  zpl_raw: 'ZPL 直打',
  tspl_raw: 'TSPL 直打',
}

export const PRINT_MODE_OPTIONS: ReadonlyArray<{ value: PrinterPrintMode; label: string; hint: string }> = [
  { value: 'driver', label: '系统驱动（通用・推荐）', hint: '通过 Windows / 系统驱动打印 1-bit 高清标签，适配斑马、佳博、芯烨、汉印、得力、TSC 等已装驱动的打印机' },
  { value: 'zpl_raw', label: 'ZPL 直打', hint: '以压缩分段 ZPL RAW 直发，适用于斑马及已开启 ZPL 仿真模式的热敏机' },
  { value: 'tspl_raw', label: 'TSPL 直打', hint: '以 TSPL 位图指令 RAW 直发，适用于佳博、芯烨、汉印、TSC 等原生 TSPL 热敏机' },
]

export interface Printer {
  id: number
  name: string
  code: string
  type: number
  typeName: string
  printMode?: PrinterPrintMode
  description: string
  status: number
  warehouseId?: number | null
  warehouseName?: string | null
  online?: boolean
  source?: string
  clientId?: string
  clientAliasName?: string | null
  clientHostname?: string | null
  clientDisplayName?: string | null
  createdAt: string
}

function getPrintersApi() {
  return apiClient.get<Printer[]>('/printers')
}
function createPrinterApi(
  payload: { name: string; code: string; type: number; description: string | null; clientId?: string | null; warehouseId?: number | null },
  config?: Parameters<typeof apiClient.post>[2],
) {
  return apiClient.post('/printers', { ...payload, source: 'local_desktop' }, config)
}
export function updatePrinterApi(id: number, data: Record<string, unknown>, config?: Parameters<typeof apiClient.put>[2]) {
  return apiClient.put(`/printers/${id}`, data, config)
}
function deletePrinterApi(id: number, config?: Parameters<typeof apiClient.delete>[1]) {
  return apiClient.delete<{ warning?: string }>(`/printers/${id}`, config)
}
function updatePrinterClientAliasApi(clientId: string, aliasName: string, config?: Parameters<typeof apiClient.put>[2]) {
  return apiClient.put(`/printers/clients/${clientId}/alias`, { aliasName }, config)
}

export function usePrinters(ownerKey?: string) {
  const active = useSectionActive()
  return useQuery<Printer[]>({
    queryKey: ownerKey ? [PRINTERS_QUERY_KEY, ownerKey] : [PRINTERS_QUERY_KEY],
    queryFn: getPrintersApi,
    enabled: active,
    staleTime: 0,
    refetchInterval: active ? 15_000 : false,
    refetchOnWindowFocus: true,
  })
}

export function useCreatePrinter() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (payload: { name: string; code: string; type: number; description: string | null; clientId?: string | null; warehouseId?: number | null }) =>
      createPrinterApi(payload, { skipGlobalError: true }),
    onSuccess: () => qc.invalidateQueries({ queryKey: [PRINTERS_QUERY_KEY] }),
  })
}

export function useDeletePrinter() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: number) => deletePrinterApi(id, { skipGlobalError: true }),
    onSuccess: () => qc.invalidateQueries({ queryKey: [PRINTERS_QUERY_KEY] }),
  })
}

export function useTogglePrinterStatus() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (p: Printer) => apiClient.put<{ warning?: string }>(`/printers/${p.id}`, { status: p.status === 1 ? 0 : 1 }),
    onSuccess: () => qc.invalidateQueries({ queryKey: [PRINTERS_QUERY_KEY] }),
  })
}

export function useUpdatePrinterClientAlias() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ clientId, aliasName }: { clientId: string; aliasName: string }) =>
      updatePrinterClientAliasApi(clientId, aliasName, { skipGlobalError: true }),
    onSuccess: () => qc.invalidateQueries({ queryKey: [PRINTERS_QUERY_KEY] }),
  })
}

export function useUpdatePrinterMode() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, printMode }: { id: number; printMode: PrinterPrintMode }) =>
      apiClient.put<Printer>(`/printers/${id}`, { printMode }, { skipGlobalError: true }),
    onSuccess: () => qc.invalidateQueries({ queryKey: [PRINTERS_QUERY_KEY] }),
  })
}

interface TestPrintResult {
  jobId: number
  printerId: number
  printMode: PrinterPrintMode
  online?: boolean
  replayed?: boolean
}

export function useTestPrintPrinter() {
  return useMutation({
    mutationFn: (id: number) =>
      submitLabelIssue<TestPrintResult>('print.printerTest', [id], (key, config) =>
        apiClient.post<TestPrintResult>('/printers/' + id + '/test-print', {}, {
          ...config, headers: withRequestKeyHeaders(key),
        }), result => result.printerId === id && Number.isSafeInteger(result.jobId) && result.jobId > 0
          && Object.hasOwn(PRINT_MODE_LABELS, result.printMode)),
    onSuccess: result => {
      if (result && !result.replayed) triggerPrintPoll()
    },
  })
}
