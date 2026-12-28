import { useId, useRef } from 'react'
import { useMutation, type QueryFunctionContext } from '@tanstack/react-query'
import { useVisibleQuery } from './useVisibleQuery'
import { getPurchaseListApi, getPurchaseDetailApi, createPurchaseApi, updatePurchaseApi, confirmPurchaseApi, withdrawConfirmPurchaseApi, approvePurchaseApi, rejectPurchaseApi, cancelPurchaseApi, updatePurchaseExpectedDateApi } from '@/api/purchase'
import { useInvalidate } from '@/hooks/useInvalidate'
import { useWarehouseHandoffQuery } from './useWarehouseHandoffQuery'
import { createRequestKey } from '@/lib/requestKey'
import { showOrderChangeError, useOrderChangeKey } from './useOrderChangeKey'
import { toast } from '@/lib/toast'
import type { CreatePurchaseParams } from '@/types/purchase'

function readPurchaseList(params: object, { client, queryKey, signal }: QueryFunctionContext) {
  const cache = client.getQueryCache()
  const query = cache.find({ queryKey, exact: true })
  const firstRead = query?.promise
  if (!query || !firstRead || query.state.data !== undefined || query.state.fetchFailureCount > 0) {
    return getPurchaseListApi(params, signal)
  }

  // 首读没有缓存时，invalidateQueries 默认沿用在途请求。失效先终止旧读，
  // 再由原失效操作为所有可见订阅者共同发起一次新读。已有数据时沿用库的刷新逻辑。
  // 隐藏期间的失效或上一次错误可能已置位。无数据始终过期，清标记才能收到下一次失效事件。
  if (query.state.isInvalidated) query.setState({ isInvalidated: false })
  let settledBeforeCancel = false
  const unsubscribe = cache.subscribe(event => {
    if (event.type !== 'updated' || event.query !== query || query.promise !== firstRead) return
    if (event.action.type === 'invalidate' && query.state.data === undefined) {
      void query.cancel({ revert: true })
      settledBeforeCancel = !signal.aborted
      return
    }
    const completed = event.action.type === 'error' || (event.action.type === 'success' && !event.action.manual)
    if (settledBeforeCancel && completed) {
      // 回包已完成、尚未入缓存的短暂间隔内无法取消。仅丢弃这一笔已失效的首读。
      void client.resetQueries({ predicate: item => item === query })
    }
  })
  // 一次读取（含库内重试）只订阅一次。取消也会立即结束此 promise，无需等待旧传输返回。
  void firstRead.then(unsubscribe, unsubscribe)
  return getPurchaseListApi(params, signal)
}

export const usePurchaseList = (params: object) => useVisibleQuery({
  queryKey: ['purchase', params],
  queryFn: context => readPurchaseList(params, context),
})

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
