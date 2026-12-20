import { useId, useRef } from 'react'
import { useQuery, useMutation } from '@tanstack/react-query'
import { getPurchaseListApi, getPurchaseDetailApi, createPurchaseApi, updatePurchaseApi, confirmPurchaseApi, withdrawConfirmPurchaseApi, approvePurchaseApi, rejectPurchaseApi, cancelPurchaseApi, updatePurchaseExpectedDateApi } from '@/api/purchase'
import { useInvalidate } from '@/hooks/useInvalidate'
import { useWarehouseHandoffQuery } from './useWarehouseHandoffQuery'
import { createRequestKey } from '@/lib/requestKey'
import { showOrderChangeError, useOrderChangeKey } from './useOrderChangeKey'
import { toast } from '@/lib/toast'
import type { CreatePurchaseParams } from '@/types/purchase'

export const usePurchaseList   = (params: object) => useQuery({ queryKey: ['purchase', params], queryFn: () => getPurchaseListApi(params) })
export const usePurchaseDetail = (id: number, options?: { refetchInterval?: number | false; visible?: boolean }) =>
  useWarehouseHandoffQuery({
    queryKey: ['purchase', id],
    queryFn: ({ signal }) => getPurchaseDetailApi(id, { signal, skipGlobalError: options?.visible !== undefined }),
    enabled: !!id,
    refetchInterval: options?.refetchInterval,
  }, options?.visible)

export const useCreatePurchase = () => {
  const invalidate = useInvalidate()
  // 稳定幂等键：整个组件生命周期内复用同一 key（重试/网络回退不建重单），成功后轮换供下次新建
  const keyRef = useRef(createRequestKey('purchase'))
  return useMutation({
    mutationFn: (data: CreatePurchaseParams) => createPurchaseApi(data, keyRef.current),
    onSuccess: () => {
      invalidate('purchase_create')
      keyRef.current = createRequestKey('purchase')
    },
  })
}

export const useUpdatePurchase = () => {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: ({ id, data }: { id: number; data: CreatePurchaseParams }) => updatePurchaseApi(id, data),
    onSuccess: () => invalidate('purchase_update'),
  })
}

export const useConfirmPurchase = () => {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: (id: number) => confirmPurchaseApi(id),
    onSuccess: () => invalidate('purchase_confirm'),
  })
}

export const useWithdrawConfirmPurchase = () => {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: (id: number) => withdrawConfirmPurchaseApi(id),
    onSuccess: () => invalidate('purchase_withdraw_confirm'),
  })
}

// 采购审批（审计 4.7）：待审批单审批通过/驳回
export const useApprovePurchase = () => {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: (id: number) => approvePurchaseApi(id),
    onSuccess: () => invalidate('purchase_approve'),
  })
}

export const useRejectPurchase = () => {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: ({ id, reason }: { id: number; reason: string }) => rejectPurchaseApi(id, reason),
    onSuccess: () => invalidate('purchase_reject'),
  })
}

export const useCancelPurchase = () => {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: (id: number) => cancelPurchaseApi(id),
    onSuccess: () => invalidate('purchase_cancel'),
  })
}

export const useUpdatePurchaseExpectedDate = () => {
  const invalidate = useInvalidate()
  const submit = useOrderChangeKey('purchase-date')
  const scope = useId()
  return useMutation({
    mutationFn: ({ id, expectedDate, reason }: { id: number; expectedDate: string | null; reason?: string }) =>
      submit(id, [expectedDate, reason?.trim() || ''], key => updatePurchaseExpectedDateApi(id, expectedDate, reason, key)),
    onSuccess: (_, { id }) => {
      invalidate('purchase_update')
      toast.success('预计到货日调整已确认', undefined, `${scope}:${id}`)
    },
    onError: (error, { id }) => showOrderChangeError(error, '预计到货日调整', `${scope}:${id}`),
  })
}

export { useClosePurchase } from './useClosePurchase'
