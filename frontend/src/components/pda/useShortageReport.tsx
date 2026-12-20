import { reportTaskShortageApi, type WarehouseTaskShortage } from '@/api/warehouse-tasks'
import { useCriticalPdaAction } from '@/hooks/useCriticalPdaAction'
import type { FlashState } from '@/hooks/usePdaFeedback'
import { shortageAction, readShortageBody, type ShortageBody } from '@/lib/pdaShortageRecovery'
import { hasQuantityPrecision } from '@/lib/qtyStep'
import { formatPdaActionError } from '@/utils/displayFormatters'
import PdaCriticalActionNotice from './PdaCriticalActionNotice'

export type ReportOptions = {
  taskId: number
  taskNo?: string
  skuProductId?: number
  canPick: boolean
  ok: (message: string) => void
  err: (message: string) => void
  flash?: FlashState | null
  clearFlash?: () => void
  refresh: (taskId: number) => Promise<void>
}

const reasons = { missing: '实物短缺', damaged: '商品破损', not_found: '库位无货' }

export function useShortageReport({ taskId, taskNo, skuProductId, canPick, ok, err, flash = null, clearFlash, refresh }: ReportOptions) {
  const active = canPick && taskId > 0
  const confirmed = async (id: number) => {
    ok('已登记现场异常，等待负责人审查（不影响当前订单）')
    try { await refresh(id) } catch { err('报缺已登记，列表刷新失败，请重新打开任务核对') }
  }
  const action = useCriticalPdaAction<WarehouseTaskShortage>({
    action: shortageAction(taskId),
    label: `拣货报缺 · ${taskNo || `任务 #${taskId}`}`,
    requireBoundWarehouse: true,
    active,
    retryExecutor: (record, key, config) => {
      const original = readShortageBody(record)
      if (!original || original.taskId !== taskId) throw Error('报缺原内容不完整，请先核对')
      return reportTaskShortageApi(original.taskId, original.body, key, config)
    },
    onConfirmed: async (data, ctx) => { if (ctx.recovered) await confirmed(data.taskId) },
    onRejected: async message => {
      err(message)
      try { await refresh(taskId) } catch { err('报缺未登记，余量刷新失败，请重新打开任务核对') }
    },
  })
  const submitting = action.phase === 'submitting'
  const blocked = !active || submitting || action.submitBlocked
  const submit = async (
    item: { productId: number; productCode: string; productName: string; unit: string },
    body: ShortageBody['body'],
  ) => {
    if (blocked) {
      err(action.blockedReason || '请先核对原拣货任务')
      return false
    }
    if (!(body.shortageQty > 0) || !hasQuantityPrecision(body.shortageQty)) {
      err('当前未拣数量有变化，请刷新核对')
      return false
    }
    const { productId, productCode, productName, unit } = item
    if (!Number.isSafeInteger(productId) || productId < 1 || !Number.isSafeInteger(body.itemId) || body.itemId < 1
      || (skuProductId != null && productId !== skuProductId)) {
      err('报缺商品与原任务不一致，请刷新核对')
      return false
    }
    const requestBody: ShortageBody = {
      taskId, productId, fromSku: skuProductId != null, taskNo, productCode, productName, unit, body,
    }
    try {
      const result = await action.run((key, config) => config
        ? reportTaskShortageApi(taskId, body, key, config)
        : reportTaskShortageApi(taskId, body, key),
      { taskId, itemId: body.itemId, requestBody })
      if (result.kind === 'success') await confirmed(taskId)
      return true
    } catch (e) {
      err(formatPdaActionError(e, '上报失败，请先核对'))
      return false
    }
  }

  const original = action.pendingRecord && readShortageBody(action.pendingRecord)
  const reportError = (e: unknown) => err(formatPdaActionError(e, '暂时无法确认原报缺结果'))
  // 失败反馈仍触发声音和震动。同一条错误已有内联提示时，只展示一处。
  const showFailure = active && !action.pendingRecord && !!action.lastErrorMessage
  const sameFailure = showFailure && flash?.type === 'err' && flash.msg === action.lastErrorMessage
  const notice = active && (action.pendingRecord || action.lastErrorMessage || (action.submitBlocked && action.networkStatus === 'online')) ? (
    <div className="space-y-1">
      {original && <p className="break-all text-xs text-muted-foreground">
        原上报 · {original.taskNo || `任务 #${original.taskId}`} · {original.productName || `商品 #${original.productId}`}
        {original.productCode && `（${original.productCode}）`} · {reasons[original.body.reasonType]} {original.body.shortageQty}{original.unit}
        {original.body.remark && ` · ${original.body.remark}`}
      </p>}
      <PdaCriticalActionNotice
        blockedReason={action.blockedReason}
        pendingRecord={action.pendingRecord}
        confirming={action.confirming}
        phase={action.phase}
        phaseMessage={action.phaseMessage}
        lastErrorMessage={action.lastErrorMessage}
        readOnly={showFailure}
        onDismissError={() => {
          if (sameFailure) clearFlash?.()
          action.clearError()
        }}
        onConfirm={() => void action.confirmPending().catch(reportError)}
        onRetry={action.canRetry && original ? () => void action.retryPending().catch(reportError) : undefined}
      />
    </div>
  ) : null
  return { submit, notice, flash: sameFailure ? null : flash, blocked, submitting, awaiting: !!action.pendingRecord && !submitting }
}
