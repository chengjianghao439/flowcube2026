import { useCompanyQueryKey } from '@/hooks/useCompanyQueryKey'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  getInvoicesApi, createInvoiceApi, updateInvoiceApi, changeInvoiceStatusApi, deleteInvoiceApi,
  getOrderInvoiceTrackingApi, setOrderInvoiceExemptApi,
  type InvoiceQuery, type OrderInvoiceTrackingQuery,
} from '@/api/accounting'
import type { CreateInvoiceParams } from '@/types/accounting'

const QK = 'acct-invoices'
const QK_TRACK = 'acct-invoice-order-tracking'

export const useInvoices = (params: InvoiceQuery) =>
  useQuery({ queryKey: useCompanyQueryKey([QK, 'list', params]), queryFn: () => getInvoicesApi(params) })

export const useOrderInvoiceTracking = (params: OrderInvoiceTrackingQuery, enabled = true) =>
  useQuery({
    queryKey: useCompanyQueryKey([QK_TRACK, params]),
    queryFn: () => getOrderInvoiceTrackingApi(params),
    enabled,
  })

function invalidate(qc: ReturnType<typeof useQueryClient>) {
  qc.invalidateQueries({ queryKey: [QK] })
  qc.invalidateQueries({ queryKey: [QK_TRACK] })
}

export function useCreateInvoice() {
  const qc = useQueryClient()
  return useMutation({ mutationFn: (d: CreateInvoiceParams) => createInvoiceApi(d), onSuccess: () => invalidate(qc) })
}
export function useUpdateInvoice() {
  const qc = useQueryClient()
  return useMutation({ mutationFn: ({ id, d }: { id: number; d: Partial<CreateInvoiceParams> }) => updateInvoiceApi(id, d), onSuccess: () => invalidate(qc) })
}
export function useChangeInvoiceStatus() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, action, certifiedAt }: { id: number; action: 'certify' | 'deduct' | 'redFlush'; certifiedAt?: string | null }) =>
      certifiedAt ? changeInvoiceStatusApi(id, action, certifiedAt) : changeInvoiceStatusApi(id, action),
    onSuccess: () => invalidate(qc),
  })
}
export function useDeleteInvoice() {
  const qc = useQueryClient()
  return useMutation({ mutationFn: (id: number) => deleteInvoiceApi(id), onSuccess: () => invalidate(qc) })
}
export function useSetOrderInvoiceExempt() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (d: { direction: 'sale' | 'purchase'; orderId: number; exempt: boolean }) => setOrderInvoiceExemptApi(d),
    onSuccess: () => invalidate(qc),
  })
}
