import { useState } from 'react'
import { useSectionActive } from '@/components/layout/SectionVisibilityContext'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import { ContentTabs } from '@/components/shared/ContentTabs'
import PageHeader from '@/components/shared/PageHeader'
import { ReportRefresh } from '@/components/shared/ReportRefresh'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { Button } from '@/components/ui/button'
import { useAvgCostReconciliation } from '@/hooks/useAvgCostReconciliation'
import { useOperatorReadScope, type OperatorReadScope } from '@/hooks/useOperatorReadScope'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { ReportQueryFeedback } from './ReportQueryFeedback'
import { PhysicalTable, ReservedTable } from './StockReconciliationTable'
import { useStockCorrection } from './useStockCorrection'

export default function AvgCostReconciliationPage() {
  const scope = useOperatorReadScope()
  const active = useSectionActive()
  return active ? <Reconciliation key={scope.key} scope={scope} /> : null
}

type View = 'stock' | 'reserved'

function Reconciliation({ scope }: { scope: OperatorReadScope }) {
  const report = useAvgCostReconciliation(scope)
  const { data, isLoading, isFetching, isError, error, isPaused, refetch } = report
  const [selected, setSelected] = useState<View>()
  const { can } = usePermission()
  const canAdjust = can(PERMISSIONS.INVENTORY_ADJUST)
  const action = useStockCorrection(scope, report, canAdjust)
  const { review, pending } = action
  const busy = isFetching || pending
  function refresh() {
    if (busy || !scope.isCurrent()) return
    action.clearResult()
    void refetch()
  }
  const state = { loading: isLoading, isFetching }
  const physical = <PhysicalTable {...state} list={data?.list ?? []} />
  const view = selected ?? (review.stock ? 'stock' : 'reserved')
  const limited = view === 'reserved' && data?.reservedTruncated
  const status = review.checkedReserved ? '库存与预占一致' : '库存数量一致'

  return (
    <div className="space-y-4">
      <PageHeader
        title="成本对账"
        description={<>
          <span className={review.changed ? 'text-destructive-ink tabular-nums' : undefined}>{review.description} </span>
          {review.range && <span className="tabular-nums">{review.range}</span>}
        </>}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {data && !isError && !isPaused && !review.changed && !busy && (
              <SoftStatusLabel label={status} tone="success" />
            )}
            {canAdjust && (
              <Button variant="outline" disabled={action.disabled} onClick={action.open}>
                {pending ? '校正中…' : '校正账面'}
              </Button>
            )}
            <ReportRefresh busy={isFetching} disabled={pending} onRefresh={refresh} />
          </div>
        }
      />
      {action.message && !report.revoked && (
        <p role={action.failed ? 'alert' : 'status'}
          className={`rounded-lg border px-4 py-3 text-sm ${action.failed
            ? 'border-warning/30 bg-warning/5 text-warning-ink' : 'border-success/30 bg-success/5 text-success-ink'}`}>
          {action.message}
        </p>
      )}
      {canAdjust && review.changed && !review.validVersion && (
        <p role="alert" className="text-sm text-warning-ink">缺少对账版本，请刷新。若仍无法校正，请先更新服务端。</p>
      )}
      {isPaused && <p role="alert" className="text-sm text-warning-ink">网络不可用，恢复连接后请重新核对。</p>}
      <ReportQueryFeedback title="成本对账" hasData={!!data} isError={isError} isFetching={isFetching}
        error={error} onRetry={refresh} />
      {((!isError && !isPaused) || data) && (data?.reservedList?.length ? (
        <ContentTabs<View>
          value={view} onValueChange={setSelected} label="核对明细"
          rightSlot={<span className="text-xs text-muted-foreground tabular-nums">
            {limited && `显示前 ${data.reservedList.length} 项 · `}
            {view === 'stock' ? '数量差异 = 账面数量 − 实际库存' : '预占差额 = 账面预占 − 有效预占'}
          </span>}
          tabs={[
            { value: 'stock', label: '库存数量', content: physical },
            { value: 'reserved', label: `预占差异 · ${review.reserved}`,
              content: <ReservedTable {...state} list={data.reservedList} /> },
          ]}
        />
      ) : physical)}
      <ConfirmDialog {...action.dialog} title="校正账面差异" description={review.confirmDescription} confirmText="确认校正" />
    </div>
  )
}
