import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { payloadClient as apiClient } from '@/api/client'
import { useAuthStore } from '@/store/authStore'
import { hasPermission } from '@/lib/permissions'
import { PERMISSIONS } from '@/lib/permission-codes'

const PRINTER_BINDINGS_QUERY_KEY = 'printer-bindings'

export type BindingMap = Record<string, { print_type: string; printer_code: string; printer_name: string }>
type PrinterBindingsPayload = {
  defaultBindings: BindingMap
  routes: Array<{ printer_id: number; warehouse_id: number; print_type: string; area_ids: number[] | null }>
}

export function getPrinterBindingsApi() {
  return apiClient.get<PrinterBindingsPayload>('/printer-bindings', { skipGlobalError: true })
}
function bindPrinterApi(type: string, printerId: number, config?: Parameters<typeof apiClient.put>[2]) {
  return apiClient.put(`/printer-bindings/${type}`, { printerId }, config)
}
function unbindPrinterApi(type: string, config?: Parameters<typeof apiClient.delete>[1]) {
  return apiClient.delete(`/printer-bindings/${encodeURIComponent(type)}`, config)
}

function canReadPrinterBindings() {
  const { token, user } = useAuthStore.getState()
  return Boolean(token && user && hasPermission(user.permissions, PERMISSIONS.PRINT_PRINTER_VIEW, user.roleId))
}

export function usePrinterRoutes(ownerKey: string) {
  const user = useAuthStore(s => s.user)
  return useQuery({
    queryKey: [PRINTER_BINDINGS_QUERY_KEY, 'routes', user?.id, ownerKey],
    enabled: canReadPrinterBindings(),
    queryFn: async () => {
      const routes = canReadPrinterBindings() ? (await getPrinterBindingsApi())?.routes : undefined
      // 旧版返回的用途仍可读。缺少完整路由列表时绝不能把它当作没有绑定。
      if (!Array.isArray(routes) || routes.some(row => !row || !Number.isSafeInteger(row.printer_id)
        || row.printer_id < 1 || !Number.isSafeInteger(row.warehouse_id) || row.warehouse_id < 0
        || typeof row.print_type !== 'string' || !row.print_type)) throw Error('打印用途数据不完整')
      return routes
    },
  })
}

export function usePrinterBindings() {
  const token = useAuthStore(s => s.token)
  const user = useAuthStore(s => s.user)
  return useQuery<BindingMap>({
    queryKey: [PRINTER_BINDINGS_QUERY_KEY],
    enabled: Boolean(token && user && hasPermission(user.permissions, PERMISSIONS.PRINT_PRINTER_VIEW, user.roleId)),
    // refetch可绕过enabled；撤权或退出后也必须在请求边界检查。
    queryFn: async () => canReadPrinterBindings() ? (await getPrinterBindingsApi())?.defaultBindings ?? {} : {},
  })
}

export function useBindPrinter() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ type, printerId }: { type: string; printerId: number }) =>
      bindPrinterApi(type, printerId, { skipGlobalError: true }),
    onSuccess: () => qc.invalidateQueries({ queryKey: [PRINTER_BINDINGS_QUERY_KEY] }),
  })
}

export function useUnbindPrinter() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (type: string) => unbindPrinterApi(type, { skipGlobalError: true }),
    onSuccess: () => qc.invalidateQueries({ queryKey: [PRINTER_BINDINGS_QUERY_KEY] }),
  })
}
