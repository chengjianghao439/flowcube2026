import PdaCard from './PdaCard'
import { Button } from '@/components/ui/button'
import type { PendingRequestRecord } from '@/hooks/usePendingRequests'
import type { CriticalPdaActionPhase } from '@/hooks/useCriticalPdaAction'

// 只处理已知的默认建议和盘点冲突文案，保留原失败原因与核对指引。
function readOnlyMessage(message: string) {
  if (message === '网络已断开，关键操作已强制阻断。请恢复网络后再提交。') return '网络已断开，关键操作已强制阻断。'
  if (message === '上次关键操作结果仍待确认，请先确认后再重试。') return '上次关键操作结果仍待确认。'
  return message
    .replace(/未执行，可(?:检查|核对)原输入后重新提交。$/, '未执行。')
    .replace(/^(同事刚刚更新了本(?:商品|库位)的正式盘点结果，请先刷新核对)后再提交$/, '$1')
}

export default function PdaCriticalActionNotice({
  blockedReason,
  pendingRecord,
  confirming,
  confirmDisabled = false,
  phase,
  phaseMessage,
  lastErrorMessage,
  readOnly = false,
  onConfirm,
  onClear,
  onDismissError,
  onRetry,
  retryLabel = '按原内容重试',
}: {
  blockedReason: string | null
  pendingRecord?: PendingRequestRecord | null
  confirming?: boolean
  confirmDisabled?: boolean
  phase?: CriticalPdaActionPhase
  phaseMessage?: string | null
  lastErrorMessage?: string | null
  readOnly?: boolean
  onConfirm?: () => void
  onClear?: () => void
  onDismissError?: () => void
  onRetry?: () => void
  retryLabel?: string
}) {
  const pending = Boolean(pendingRecord)
  const offlineBlocked = Boolean(blockedReason) && !pending
  const submitting = phase === 'submitting'
  const confirmingState = phase === 'confirming'
  const failed = Boolean(lastErrorMessage)
  const original = pendingRecord?.metadata?.requestBody as {
    productId?: number
    locationId?: number
    qty?: number
    passedQty?: number
    passedPackages?: Array<{ qty: number }>
    rejectedQty?: number
    packages?: Array<{ qty: number }>
    scans?: Array<{ barcode: string; countedQty?: number }>
  } | undefined
  const originalPackages = Array.isArray(original?.packages) && original.packages.every(p => p && typeof p.qty === 'number' && Number.isFinite(p.qty)) ? original.packages : null
  const originalReceiveQty = pendingRecord?.action.startsWith('return.receive.') && !originalPackages && original && typeof original.qty === 'number' && Number.isFinite(original.qty) ? original.qty : null
  const originalPassedPackages = Array.isArray(original?.passedPackages) && original.passedPackages.every(p => p && typeof p.qty === 'number' && Number.isFinite(p.qty)) ? original.passedPackages : null
  const originalCheck = pendingRecord?.action.startsWith('return.check.') && original &&
    typeof original.passedQty === 'number' && Number.isFinite(original.passedQty) &&
    typeof original.rejectedQty === 'number' && Number.isFinite(original.rejectedQty) ? original : null
  const originalScans = Array.isArray(original?.scans) && original.scans.every(s => s && typeof s.barcode === 'string' && (s.countedQty === undefined || typeof s.countedQty === 'number' && Number.isFinite(s.countedQty))) ? original.scans : null

  if (!blockedReason && !submitting && !confirmingState && !failed) return null

  let title = '当前不可提交'
  let body = blockedReason ?? ''
  let tone = 'border-destructive/30 bg-destructive/10 text-destructive-ink'
  let bodyTone = 'text-destructive-ink'

  if (pending) {
    title = '结果待确认'
    body = phaseMessage || blockedReason || '上次关键操作结果仍待确认，请先确认后再重试。'
    tone = 'border-warning/30 bg-warning/10 text-warning-ink'
    bodyTone = 'text-warning-ink'
  } else if (confirmingState) {
    title = '确认中'
    body = phaseMessage || '正在确认刚才结果，请勿重复提交。'
    tone = 'border-warning/30 bg-warning/10 text-warning-ink'
    bodyTone = 'text-warning-ink'
  } else if (submitting) {
    title = '提交中'
    body = phaseMessage || '请求已提交，请等待处理完成。'
    tone = 'border-info/30 bg-info/10 text-info-ink'
    bodyTone = 'text-info-ink'
  } else if (failed) {
    title = '本次提交失败'
    body = readOnly
      ? lastErrorMessage ?? ''
      : `${lastErrorMessage}${lastErrorMessage?.includes('请') ? '' : '。请先核对当前任务状态，再决定是否重试。'}`
    tone = 'border-destructive/30 bg-destructive/10 text-destructive-ink'
    bodyTone = 'text-destructive-ink'
  }

  return (
    <PdaCard className={`${tone} space-y-3`}>
      <div role={failed ? 'alert' : 'status'} aria-atomic="true" className="space-y-1">
        <p className="text-sm font-semibold">{title}</p>
        <p className={`text-xs leading-5 ${bodyTone}`}>{readOnly ? readOnlyMessage(body) : body}</p>
        {pendingRecord ? (
          <p className="text-xs text-warning-ink [overflow-wrap:anywhere]">记录号:<span className="font-mono">{pendingRecord.requestKey.slice(-12)}</span>（报修时提供）</p>
        ) : null}
        {pendingRecord?.action.startsWith('return.putaway.') && pendingRecord.metadata?.containerId != null && (
          <p className="text-xs leading-5 [overflow-wrap:anywhere]">原上架：<span className="font-mono">{String(pendingRecord.metadata.containerBarcode || pendingRecord.metadata.containerId)}</span> → <span className="font-mono">{String(pendingRecord.metadata.locationCode || pendingRecord.metadata.locationId)}</span></p>
        )}
        {originalPackages && <p className="text-xs leading-5 tabular-nums [overflow-wrap:anywhere]">原收货：{String(pendingRecord?.metadata?.productName || `商品 #${original?.productId}`)} · {originalPackages.length} 箱 · 每箱数量 {originalPackages.map(p => p.qty).join('、')}</p>}
        {originalReceiveQty != null && <p className="text-xs leading-5 tabular-nums [overflow-wrap:anywhere]">原收货：{String(pendingRecord?.metadata?.productName || `商品 #${original?.productId}`)} · 实收数量 {originalReceiveQty}</p>}
        {originalCheck && (
          <p className="text-xs leading-5 tabular-nums [overflow-wrap:anywhere]">
            原质检：{String(pendingRecord?.metadata?.productName || `商品 #${originalCheck.productId}`)} · 合格 {originalCheck.passedQty}
            {originalPassedPackages ? `（${originalPassedPackages.length} 箱：${originalPassedPackages.map(p => p.qty).join('、')}）` : ''}
            、不合格 {originalCheck.rejectedQty}
          </p>
        )}
        {originalScans && <p className="text-xs leading-5 tabular-nums [overflow-wrap:anywhere]">原盘点：{String(pendingRecord?.metadata?.productName || '')} · {originalScans.map(s => `${s.barcode} ×${s.countedQty ?? 1}`).join('；')}</p>}
        {pendingRecord?.action.startsWith('stockcheck.surplus.') && original && (
          <p className="text-xs leading-5 tabular-nums [overflow-wrap:anywhere]">
            原盘盈登记　{String(pendingRecord.metadata?.productName || '')} · {String(pendingRecord.metadata?.locationCode || original.locationId)} · 数量 {original.qty}
          </p>
        )}
      </div>
      {pendingRecord ? (
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="lg" className="px-3 flex-1" onClick={onConfirm} disabled={confirming || confirmDisabled}>
            {confirming ? '确认中…' : '确认上次结果'}
          </Button>
          {onRetry && <Button type="button" size="lg" variant="outline" className="px-3 flex-1" onClick={onRetry} disabled={confirming || submitting}>{retryLabel}</Button>}
          {pendingRecord?.unverifiedOwner && <Button type="button" size="lg" variant="outline" className="px-3 h-auto min-h-11 flex-1 whitespace-normal py-2" onClick={onClear}>
            结果未生效，清除记录
          </Button>}
        </div>
      ) : null}
      {!pendingRecord && failed && onDismissError ? (
        <Button type="button" size="lg" variant="outline" className="px-3 w-full" onClick={onDismissError}>
          {readOnly ? '我已知晓' : '我已知晓，可重新提交'}
        </Button>
      ) : null}
      {!pendingRecord && offlineBlocked && !readOnly ? (
        <p className="text-xs text-destructive-ink">恢复网络后需重新提交，系统不会自动补录该操作。</p>
      ) : null}
    </PdaCard>
  )
}
