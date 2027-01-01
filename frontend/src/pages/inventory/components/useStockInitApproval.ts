import { useLayoutEffect, useRef, useState } from 'react'
import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  getErpStockInitBatchesApi,
  cancelStockInitBatchApi,
  approveStockInitBatchApi,
  rejectStockInitBatchApi,
  revokeStockInitApprovalApi,
  type StockInitBatch,
} from '@/api/stock-init'
import type { useApprovalReadScope } from '@/hooks/useApprovalReadScope'
import { toast } from '@/lib/toast'
import { sameInitReview } from '@/lib/stockInitReview'

export const needsRecheck = (batch: StockInitBatch) => batch.items.some(it => it.evidenceInvalid || (it.driftedBoxes?.length ?? 0) > 0)

type ReviewScope = ReturnType<typeof useApprovalReadScope>
type ReviewAction = 'approve' | 'reject' | 'revoke' | 'cancel'
type Command = { batch: StockInitBatch; action: ReviewAction; reason: string }

async function processBatch({ batch, action, reason }: Command, config: ReviewScope['config']) {
  const { id, batchNo, reviewVersion } = batch
  const mismatch = '处理结果与原操作不一致，请核对最新批次状态'
  if (action === 'cancel') {
    if (await cancelStockInitBatchApi(id, reviewVersion, config) !== null) throw Error(mismatch)
    return `期初批次 ${batchNo} 已取消`
  }
  if (action === 'approve') {
    const result = await approveStockInitBatchApi(id, reviewVersion, config)
    if (result?.id !== id || result.batchNo !== batchNo || result.status !== 6) throw Error(mismatch)
    return `期初批次 ${batchNo} 已确认通过，请由本仓 PDA 执行落账`
  }
  const note = reason || '撤回批准，退回 PDA 重核'
  const result = action === 'reject'
    ? await rejectStockInitBatchApi(id, note, reviewVersion, config)
    : await revokeStockInitApprovalApi(id, note, reviewVersion, config)
  if (result?.id !== id || result.batchNo !== batchNo || result.status !== 2 || result.rejectReason !== note) throw Error(mismatch)
  return action === 'reject'
    ? `已驳回期初批次 ${batchNo}，已退回 PDA 重核`
    : `已撤回期初批次 ${batchNo} 批准，已保留原核实记录并退回 PDA 重核`
}

export function useStockInitApproval(scope: ReviewScope, canApprove: boolean, canCancel: boolean) {
  const qc = useQueryClient()
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const visible = () => mounted.current && scope.isCurrent()
  const [decision, setDecision] = useState<{
    batchId: number; version: string; kind: 'reject' | 'revoke'; reason: string
  } | null>(null)

  const queryKey = ['erp-stock-init-batches', scope.key] as const
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => getErpStockInitBatchesApi(undefined, { ...scope.config, signal, skipGlobalError: true }),
    gcTime: 0, staleTime: 0, refetchOnMount: 'always', retry: false,
  })
  const batches: StockInitBatch[] = query.isFetchedAfterMount && !query.isError && !query.isPaused ? query.data ?? [] : []
  // 关窗不会终止服务端已收到的操作。重开后等待同一权限范围的原请求结束，再取最新版本。
  const mutationKey = ['erp-stock-init-review', scope.key] as const
  const pending = useIsMutating({ mutationKey }) > 0
  const command = useMutation({
    mutationKey, retry: false, networkMode: 'always', gcTime: 0,
    mutationFn: (input: Command) => {
      const latest = qc.getQueryState<StockInitBatch[]>(queryKey)
      const current = latest?.data?.find(b => b.id === input.batch.id)
      if (!visible() || latest?.status !== 'success' || latest.fetchStatus !== 'idle'
        || !sameInitReview(input.batch, current) || input.batch.batchNo !== current.batchNo) {
        throw Error('期初批次或审批范围已更新，请重新核对')
      }
      return processBatch(input, scope.config)
    },
    onSuccess: (message, { action }) => {
      if (!visible()) return
      toast.success(message)
      setDecision(null)
      if (action === 'approve') void qc.invalidateQueries({ queryKey: ['inventory'] })
    },
    onError: error => {
      if (visible()) toast.error(error?.message || '未收到处理结果，请核对批次状态')
    },
    onSettled: () => {
      if (scope.isCurrent()) return qc.invalidateQueries({ queryKey, exact: true })
    },
  })
  const busyId = command.isPending ? command.variables?.batch.id : null
  const blocked = pending || !query.isFetchedAfterMount || !query.isSuccess || query.fetchStatus !== 'idle'
  const deciding = decision && batches.find(b => b.id === decision.batchId)
  // 原因只属于当时打开的批次、审批轮次和动作。关窗或撤权后不能再恢复原输入。
  if (decision && (!canApprove || !deciding || deciding.warehouseDeleted
    || decision.version !== deciding.reviewVersion || deciding.status !== (decision.kind === 'reject' ? 5 : 6))) {
    setDecision(null)
  }

  function submit(batch: StockInitBatch, action: ReviewAction) {
    if (!visible() || blocked || qc.isMutating({ mutationKey })) return
    const current = qc.getQueryData<StockInitBatch[]>(queryKey)?.find(b => b.id === batch.id)
    if (!sameInitReview(batch, current)) return
    if (action === 'cancel') {
      if (!canCancel || !current.warehouseDeleted || ![1, 2, 5, 6].includes(current.status)) return
    } else {
      if (!canApprove || current.warehouseDeleted || current.status !== (action === 'revoke' ? 6 : 5)) return
      if (action === 'approve') {
        if (needsRecheck(current) || deciding?.id === batch.id) return
      } else if (deciding?.id !== batch.id || decision?.kind !== action || decision.version !== batch.reviewVersion) return
    }
    const reason = decision?.reason.trim() ?? ''
    if (action === 'reject' && !reason) {
      toast.error('请填写驳回重核原因')
      return
    }
    command.mutate({ batch, action, reason })
  }

  return { query, batches, pending, busyId, blocked, decision, setDecision, submit }
}
