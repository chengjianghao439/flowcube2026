import { useRef } from 'react'
import type { AxiosRequestConfig } from 'axios'
import { completeStockInitBatchApi, verifyStockInitItemApi } from '@/api/stock-init'
import PdaCriticalActionNotice from '@/components/pda/PdaCriticalActionNotice'
import { sameBoundWarehouse, useCriticalPdaAction } from '@/hooks/useCriticalPdaAction'
import type { PdaWorkScope } from '@/hooks/usePdaWorkScope'
import { usePendingRequests } from '@/hooks/usePendingRequests'
import { qty } from '@/lib/format'
import { getDeviceSession } from '@/lib/pdaDeviceBinding'
import { initAction, initWorkQuantity, isInitAction, readInitWork, validInitWork, type InitResult, type InitWork } from '@/lib/pdaStockInitRecovery'
import { formatPdaActionError } from '@/utils/displayFormatters'

interface Options {
  batchId?: number
  itemId?: number
  scope: PdaWorkScope
  canExecute: boolean
  onRecovered: (result: InitResult) => void
  onRejected: (message: string) => void
  onError: (message: string) => void
}

/** 详情优先核对本行或本批次；列表也能找回不再出现在待办中的原键。 */
export function useStockInitWork({ batchId, itemId, scope, canExecute, onRecovered, onRejected, onError }: Options) {
  const { records } = usePendingRequests()
  const pending = records.find(record => {
    if (!isInitAction(record.action) || !sameBoundWarehouse(record)) return false
    const original = readInitWork(record)
    return original && (!batchId || original.batchId === batchId)
  })
  const action = itemId ? initAction('verify', itemId) : pending?.action ?? (batchId ? initAction('complete', batchId) : '')
  const visible = useRef({ action, canExecute })
  visible.current = { action, canExecute }
  const current = () => scope.current() && visible.current.action === action
  const post = async (work: InitWork, key: string, config: AxiosRequestConfig): Promise<InitResult> => {
    // 写锁、内容校验及手动重试前的回查都有等待时间。发出请求的最后一刻再核对。
    if (!current() || !visible.current.canExecute || work.warehouseId !== getDeviceSession()?.warehouseId) {
      throw Object.assign(Error('作业页面、仓库或权限已变化，请重新核对'), { status: 403 })
    }
    const request = { ...config, ...scope.config, automaticReplay: false as const }
    return work.kind === 'verify'
      ? verifyStockInitItemApi(work.batchId, work.itemId, work.payload, key, request)
      : completeStockInitBatchApi(work.batchId, key, work.expectedReviewVersion, request)
  }
  const task = useCriticalPdaAction<InitResult>({
    action, requestAction: action, active: !!action, requireBoundWarehouse: true,
    label: action.startsWith('stock_init.verify.') ? '期初逐箱核实' : '期初落账',
    retryExecutor: canExecute ? (record, key, config) => {
      const original = readInitWork(record)
      if (!original) throw Error('原期初操作不完整，请保留记录核对')
      return post(original, key, config)
    } : undefined,
    onConfirmed: (result, ctx) => {
      if (ctx.recovered && scope.current()) onRecovered(result)
    },
    onRejected: message => { if (scope.current()) onRejected(message) },
  })

  const original = task.pendingRecord && readInitWork(task.pendingRecord)
  const showBlock = !!task.blockedReason && task.networkStatus === 'online' && !!action
  const submitting = task.phase === 'submitting'
  const notice = original || showBlock || submitting ? (
    <div className="mx-auto w-full max-w-md space-y-2 [overflow-wrap:anywhere]">
      {original && (
        <div className="space-y-1">
          <p className="text-sm font-semibold">{original.kind === 'verify' ? '逐箱核实' : '执行落账'} · {original.batchNo}</p>
          {original.kind === 'verify' && (
            <p className="text-xs text-muted-foreground tabular-nums">
              {original.productCode} · {original.payload.confirmZero ? '零实盘' : `实盘 ${qty(initWorkQuantity(original))} ${original.unit}`}
              {original.payload.newContainers.length > 0 && ` · 新建 ${original.payload.newContainers.length} 箱`}
            </p>
          )}
        </div>
      )}
      <PdaCriticalActionNotice
        pendingRecord={submitting ? null : task.pendingRecord} confirming={task.confirming} blockedReason={submitting ? null : task.blockedReason}
        phase={task.phase} phaseMessage={task.phaseMessage} readOnly={!canExecute}
        confirmDisabled={task.networkStatus !== 'online'}
        onConfirm={() => { void task.confirmPending() }}
        retryLabel={original?.kind === 'verify' ? '按原请求重试保存' : '按原请求重试落账'}
        onRetry={original && canExecute && task.canRetry && task.networkStatus === 'online'
          ? () => { void task.retryPending().catch(e => { if (current()) onError(formatPdaActionError(e, '请保留原请求继续核对')) }) }
          : undefined}
      />
    </div>
  ) : null

  return {
    notice,
    locked: !!task.pendingRecord || !!showBlock || submitting,
    pending: !!original,
    confirming: task.confirming,
    async submit(work: InitWork, valid: () => boolean) {
      const targetId = work.kind === 'verify' ? work.itemId : work.batchId
      if (!validInitWork(work) || action !== initAction(work.kind, targetId) || !canExecute || task.submitBlocked) {
        throw Error('期初操作信息不完整或原结果待确认，请核对明细')
      }
      const outcome = await task.run((key, config) => {
        if (!valid()) throw Object.assign(Error('期初内容已变化，请重新核对'), { status: 409 })
        return post(work, key, config)
      }, { taskId: work.batchId, itemId: work.kind === 'verify' ? work.itemId : undefined, requestBody: work })
      return outcome.kind === 'success' ? outcome.data : null
    },
  }
}
