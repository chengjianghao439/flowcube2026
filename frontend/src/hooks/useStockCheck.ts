import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { getCheckListApi, getCheckDetailApi, createCheckApi, confirmCheckDraftApi, removeCheckDraftItemApi, updateCheckItemsApi, submitCheckApi, refreshCheckItemApi, cancelCheckApi } from '@/api/stockcheck'
import { useInvalidate } from '@/hooks/useInvalidate'
import { useWarehouseHandoffQuery } from './useWarehouseHandoffQuery'
import type { CreateCheckParams } from '@/types/stockcheck'

export const useCheckList   = (params: object) => useQuery({ queryKey: ['stockcheck', params], queryFn: () => getCheckListApi(params) })
export const useCheckDetail = (id: number, visible = true) => useWarehouseHandoffQuery({ queryKey: ['stockcheck', id], queryFn: () => getCheckDetailApi(id), enabled: !!id }, visible)

export const useCreateCheck = (requestKeyRef?: { current: string }) => {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: (data: CreateCheckParams) => createCheckApi(data, requestKeyRef?.current),
    onSuccess: () => invalidate('stockcheck_action'),
  })
}

export const useUpdateCheckItems = () => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, items }: { id: number; items: { id: number; actualQty: number }[] }) => updateCheckItemsApi(id, items),
    onSuccess: (_, v) => qc.invalidateQueries({ queryKey: ['stockcheck', v.id] }),
  })
}

export const useSubmitCheck = () => {
  const invalidate = useInvalidate()
  return useMutation({ mutationFn: (id: number) => submitCheckApi(id), onSuccess: () => invalidate('stockcheck_submit') })
}

export const useRefreshCheckItem = () => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, itemId }: { id: number; itemId: number }) => refreshCheckItemApi(id, itemId),
    onSuccess: (_, v) => qc.invalidateQueries({ queryKey: ['stockcheck', v.id] }),
  })
}

export const useConfirmCheckDraft = () => {
  const invalidate = useInvalidate()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: number) => confirmCheckDraftApi(id),
    onSuccess: (_, id) => {
      void qc.invalidateQueries({ queryKey: ['stockcheck', id] })
      invalidate('stockcheck_action')
    },
  })
}

export const useRemoveCheckDraftItem = () => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, itemId }: { id: number; itemId: number }) => removeCheckDraftItemApi(id, itemId),
    onSuccess: (_, v) => qc.invalidateQueries({ queryKey: ['stockcheck', v.id] }),
  })
}

export const useCancelCheck = () => {
  const invalidate = useInvalidate()
  return useMutation({ mutationFn: (id: number) => cancelCheckApi(id), onSuccess: () => invalidate('stockcheck_action') })
}
