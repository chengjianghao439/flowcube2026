import PdaCard from '@/components/pda/PdaCard'
import PdaCriticalActionNotice from '@/components/pda/PdaCriticalActionNotice'
import PdaDialog from '@/components/pda/PdaDialog'
import { Button } from '@/components/ui/button'
import { qty as formatQty } from '@/lib/format'
import type { Package, PackageItem } from '@/api/packages'
import type { PendingRequestRecord } from '@/hooks/usePendingRequests'
import type { CriticalPdaActionPhase } from '@/hooks/useCriticalPdaAction'

export function PackRecoveryNotice({
  frozenRecord,
  frozenRecordTrusted,
  creatingBox,
  recoveryBlockedReason,
  recoveryConfirming,
  phase,
  phaseMessage,
  lastErrorMessage,
  onConfirm,
  onRetry,
  onClear,
  onDismissError,
}: {
  frozenRecord: PendingRequestRecord | null
  frozenRecordTrusted: boolean
  creatingBox: boolean
  recoveryBlockedReason: string | null
  recoveryConfirming: boolean
  phase?: CriticalPdaActionPhase
  phaseMessage?: string | null
  lastErrorMessage?: string | null
  onConfirm: () => void
  onRetry?: () => void
  onClear: () => void
  onDismissError: () => void
}) {
  if (!frozenRecord) {
    return (
      <PdaCriticalActionNotice
        blockedReason={recoveryBlockedReason}
        pendingRecord={null}
        confirming={recoveryConfirming}
        phase={phase}
        phaseMessage={phaseMessage}
        lastErrorMessage={lastErrorMessage}
        onConfirm={onConfirm}
        onRetry={onRetry}
        onClear={onClear}
        onDismissError={onDismissError}
      />
    )
  }

  return (
    <PdaCard className="border-warning/30 bg-warning/10 text-warning-ink space-y-3">
      <div role="status" aria-atomic="true" className="space-y-1">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm font-semibold">
            {frozenRecord.action === 'package.add'
              ? '上次装箱提交（结果待确认）'
              : frozenRecord.action === 'package.remove-item'
                ? '上次移出提交（结果待确认）'
                : frozenRecord.action === 'package.void'
                  ? '上次作废提交（结果待确认）'
                  : `上次${frozenRecord.label}（结果待确认）`}
          </p>
          <span className="font-mono text-xs text-warning-ink/80">
            记录号:{frozenRecord.requestKey.slice(-12)}
          </span>
        </div>
        <p className="text-xs leading-5 text-warning-ink">
          {phaseMessage || recoveryBlockedReason || '上次关键操作结果仍待确认，请先确认后再重试。'}
        </p>
      </div>

      <div className="rounded-xl border border-warning/20 bg-background/60 p-2.5">
        {frozenRecordTrusted ? (
          <div className="grid grid-cols-2 gap-2 text-xs text-warning-ink">
            <div className="min-w-0">
              任务 <span className="font-mono font-semibold [overflow-wrap:anywhere]">{String(frozenRecord.metadata?.taskNo ?? frozenRecord.metadata?.taskId ?? '—')}</span>
            </div>
            {!creatingBox && (
              <>
                <div className="min-w-0">
                  箱子 <span className="font-mono font-semibold [overflow-wrap:anywhere]">{String(frozenRecord.metadata?.packageBarcode ?? frozenRecord.metadata?.packageId ?? '—')}</span>
                </div>
                <div className="min-w-0">
                  条码 <span className="font-mono font-semibold break-all">
                    {String(frozenRecord.metadata?.labelBarcode ?? frozenRecord.metadata?.productCode ?? '—')}
                  </span>
                </div>
                {frozenRecord.metadata?.productName != null && (
                  <div className="min-w-0">
                    商品 <span className="font-mono break-all">{String(frozenRecord.metadata.productName)}</span>
                  </div>
                )}
                <div className="tabular-nums">
                  数量 <span className="font-mono font-semibold">{frozenRecord.metadata?.qty == null ? '整份' : String(frozenRecord.metadata.qty)}</span>
                </div>
                {frozenRecord.metadata?.itemId != null && (
                  <div>明细 <span className="font-mono font-semibold">#{String(frozenRecord.metadata.itemId)}</span></div>
                )}
              </>
            )}
          </div>
        ) : (
          <p className="text-xs leading-5 text-warning-ink">
            这条待确认记录的<strong>归属无法确认</strong>（关键字段缺失或与任务不一致），
            因此不展示原内容，以免张冠李戴。已继续阻止重复提交：请人工核对实物后，
            用「结果未生效，清除记录」显式清除，或先点「确认上次结果」再查一次。
          </p>
        )}
      </div>

      <div className="flex flex-wrap gap-2">
        <Button type="button" size="lg" className="min-h-11 px-3 flex-1" onClick={onConfirm} disabled={recoveryConfirming}>
          {recoveryConfirming ? '确认中…' : '确认上次结果'}
        </Button>
        {onRetry && (
          <Button type="button" size="lg" variant="outline" className="min-h-11 px-3 flex-1" onClick={onRetry} disabled={recoveryConfirming || phase === 'submitting'}>
            按原内容重试
          </Button>
        )}
        {frozenRecord.unverifiedOwner && (
          <Button type="button" size="lg" variant="outline" className="h-auto min-h-11 flex-1 whitespace-normal px-3 py-2" onClick={onClear}>
            结果未生效，清除记录
          </Button>
        )}
      </div>
    </PdaCard>
  )
}

export function RemovePackageItemDialog({
  pkg,
  item,
  disabled,
  onCancel,
  onConfirm,
}: {
  pkg: Package
  item: PackageItem
  disabled: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  return (
    <PdaDialog
      title="确认移出明细"
      description={pkg.status === 2
        ? `确认将「${item.productName}（${formatQty(item.qty)} ${item.unit}）」移出已封箱 ${pkg.barcode}？移出后本箱将退回打包中并作废原箱贴，需重新封箱并打印新箱贴。`
        : `确认将「${item.productName}（${formatQty(item.qty)} ${item.unit}）」从 ${pkg.barcode} 移回未装明细？`}
      onDismiss={onCancel}
      footer={(
        <div className="flex gap-2">
          <Button type="button" variant="outline" className="min-h-11 flex-1" onClick={onCancel}>
            取消
          </Button>
          <Button
            type="button"
            variant="destructive"
            className="min-h-11 flex-1"
            disabled={disabled}
            onClick={onConfirm}
          >
            确认移出
          </Button>
        </div>
      )}
    />
  )
}
