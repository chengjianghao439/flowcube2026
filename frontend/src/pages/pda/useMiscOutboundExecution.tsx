import { useRef } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { AxiosRequestConfig } from 'axios'
import { executeStockOutboundOrderApi } from '@/api/stock-outbound'
import { disposeDisposalApi } from '@/api/disposal'
import PdaCriticalActionNotice from '@/components/pda/PdaCriticalActionNotice'
import { useCriticalPdaAction } from '@/hooks/useCriticalPdaAction'
import { getDeviceSession } from '@/lib/pdaDeviceBinding'
import { outboundTarget, readOutboundBody, type OutboundBody } from '@/lib/pdaMiscOutboundRecovery'
import { originalOutboundBoxes } from '@/lib/pdaMiscOutboundAllocation'
import { qty } from '@/lib/format'
import { formatPdaActionError } from '@/utils/displayFormatters'

type Execution = NonNullable<Awaited<ReturnType<typeof executeStockOutboundOrderApi | typeof disposeDisposalApi>>>
export type OutboundDone = { action: string; message: string; jobIds: number[] }

export function useMiscOutboundExecution(
  action: string, canExecute: boolean, onDone: (done: OutboundDone) => void, onError: (message: string) => void,
) {
  const qc = useQueryClient()
  const target = outboundTarget(action)
  const current = useRef({ action, canExecute })
  current.current = { action, canExecute }

  // 等待本机持久化或重试前查询时，操作者可能已换单、换仓或失去执行权。
  function post(body: OutboundBody, key: string, config: AxiosRequestConfig) {
    if (!target || current.current.action !== action || !current.current.canExecute
      || getDeviceSession()?.warehouseId !== body.warehouseId) {
      throw Object.assign(Error('当前作业单、仓库或执行权限已变化，请重新核对'), { status: 403 })
    }
    return (target.scrap
      ? disposeDisposalApi(target.id, key, config, body.scans)
      : executeStockOutboundOrderApi(target.id, body.scans, key, config)).then(data => data!)
  }

  const task = useCriticalPdaAction<Execution>({
    action, requestAction: action, label: target?.label ?? '出库', active: !!target, requireBoundWarehouse: true,
    retryExecutor: canExecute ? (record, key, config) => {
      const body = readOutboundBody(record)
      if (!body) throw Error('原出库内容不完整，请保留记录并核对')
      return post(body, key, config)
    } : undefined,
    onConfirmed: data => {
      void qc.invalidateQueries({ queryKey: [target?.scrap ? 'pda-disposal-pending' : 'pda-stock-outbound-pending'] })
      void qc.invalidateQueries({ queryKey: ['pda-todo-counts'] })
      if (current.current.action !== action) return
      const message = 'orderNo' in data
        ? `其他出库 ${data.orderNo} 已按实扫来源箱完成扣减`
        : `报废单 ${data.disposalNo} 已按实扫来源箱完成报废扣减`
      onDone({ action, message, jobIds: data.printJobIds ?? [] })
    },
  })
  const original = task.pendingRecord && readOutboundBody(task.pendingRecord)
  const notice = (
    <>
      {original && (
        <div className="space-y-1 rounded-xl border bg-card p-3 text-sm [overflow-wrap:anywhere]">
          <p className="font-semibold">{target?.label} · {original.docNo}</p>
          <p className="text-xs text-muted-foreground">请核对原扫码内容，勿换箱或重复扣减。</p>
          <ul className="max-h-32 overflow-y-auto font-mono text-xs tabular-nums">
            {originalOutboundBoxes(original).map(box => (
              <li key={box.key}>
                {box.barcode} × {qty(box.total)}
                {box.parts.length > 1 && <span className="text-muted-foreground">（{box.parts.map(qty).join(' + ')}）</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
      <PdaCriticalActionNotice
        blockedReason={task.blockedReason} pendingRecord={task.pendingRecord} confirming={task.confirming}
        confirmDisabled={task.networkStatus !== 'online' || task.phase === 'submitting'}
        phase={task.phase} phaseMessage={task.phaseMessage} lastErrorMessage={task.lastErrorMessage}
        readOnly={!canExecute}
        onConfirm={() => { void task.confirmPending() }}
        onDismissError={task.clearError}
        onRetry={original && task.canRetry && task.networkStatus === 'online'
          ? () => { void task.retryPending().catch(e => onError(formatPdaActionError(e, '请保留原记录并核对'))) }
          : undefined}
      />
    </>
  )
  return {
    notice,
    hasOriginal: !!original,
    blocked: task.submitBlocked,
    submitting: task.phase === 'submitting',
    submit: (body: OutboundBody) => {
      if (!target || !canExecute || task.submitBlocked) throw Error('请先核对原单和执行权限')
      if (body.warehouseId !== getDeviceSession()?.warehouseId) throw Error('请在单据所属仓库执行')
      return task.run((key, config) => post(body, key, config), { taskId: target.id, requestBody: body })
    },
  }
}
