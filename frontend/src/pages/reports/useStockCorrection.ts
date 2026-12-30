import { useLayoutEffect, useRef, useState } from 'react'
import { onlineManager, useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query'
import { resyncStockApi } from '@/api/inventory'
import type { AvgCostResult, useAvgCostReconciliation } from '@/hooks/useAvgCostReconciliation'
import { useInvalidate } from '@/hooks/useInvalidate'
import type { OperatorReadScope } from '@/hooks/useOperatorReadScope'
import { correctionFeedback, stockReview } from './stockReconciliation'

interface Confirmation {
  version: string
  hasAccess: () => boolean
}

export function useStockCorrection(
  scope: OperatorReadScope,
  report: ReturnType<typeof useAvgCostReconciliation>,
  canAdjust: boolean,
) {
  const client = useQueryClient()
  const invalidate = useInvalidate()
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null)
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const current = () => mounted.current && scope.isCurrent()
  const review = stockReview(report.data)
  const mutationKey = ['inventory-reconcile', scope.key] as const
  const pending = useIsMutating({ mutationKey }) > 0
  const disabled = !canAdjust || pending || report.isError || report.isFetching || report.isPaused
    || !review.changed || !review.validVersion
  const active = !disabled && confirmation?.version === report.data?.reviewVersion && confirmation?.hasAccess()
  useLayoutEffect(() => {
    if (confirmation && !active) setConfirmation(null)
  }, [active, confirmation])

  const correction = useMutation({
    mutationKey, retry: false, networkMode: 'always', gcTime: 0,
    mutationFn: async ({ version, hasAccess }: Confirmation) => {
      const latest = client.getQueryState<AvgCostResult>(report.queryKey)
      if (!current() || !hasAccess() || !canAdjust || latest?.status !== 'success'
        || latest.fetchStatus !== 'idle' || latest.data?.reviewVersion !== version) {
        throw Error('对账结果或权限已变更，请重新核对')
      }
      if (!onlineManager.isOnline()) throw Error('网络不可用，请恢复连接后重新核对')
      return correctionFeedback(await resyncStockApi(version, scope.config))
    },
    onSettled: async () => {
      if (!scope.isCurrent()) return
      // 各商品与仓库分别提交。请求中断时也要重读，不能假定全部回滚或自动重发。
      invalidate('inventory_reconcile')
      await client.invalidateQueries({ queryKey: report.queryKey, exact: true })
    },
  })

  function open() {
    const version = report.data?.reviewVersion
    if (!version || disabled || !current()) return
    correction.reset()
    setConfirmation({ version, hasAccess: report.captureAccess() })
  }
  function confirm() {
    if (!confirmation || !active || !current() || client.isMutating({ mutationKey })) return
    setConfirmation(null)
    correction.mutate(confirmation)
  }
  return {
    review, pending, disabled, open,
    message: correction.isError ? correction.error.message || '未收到校正结果，请重新核对库存与预占' : correction.data,
    failed: correction.isError,
    clearResult: correction.reset,
    dialog: { open: !!active, onConfirm: confirm, onCancel: () => setConfirmation(null) },
  }
}
