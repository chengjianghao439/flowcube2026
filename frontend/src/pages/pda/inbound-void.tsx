/**
 * PDA 采购收货撤回逐箱核实页  /pda/inbound-void
 *
 * ERP 发起「撤回收货」申请后，仓员在此按原收货单逐箱扫描核实全部容器
 * （区分展示未上架容器与已上架容器及原库位），全箱核实完成后才允许最终执行撤回冲回。
 */
import { pdaWorkRead } from '@/hooks/usePdaWorkResume'
import { progressPercent } from '@/lib/progressPercent'
import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Undo2, MapPin, CircleCheck } from 'lucide-react'
import PdaHeader, { PdaRefreshButton } from '@/components/pda/PdaHeader'
import PdaTaskListCard from '@/components/pda/PdaTaskListCard'
import PdaScanner, { type PdaScanOutcome } from '@/components/pda/PdaScanner'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaFlash from '@/components/pda/PdaFlash'
import PdaSection from '@/components/pda/PdaSection'
import { PdaEmptyCard, PdaListSkeleton, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { Button } from '@/components/ui/button'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { usePdaWriteAccess } from '@/hooks/usePdaWriteAccess'
import { PERMISSIONS } from '@/lib/permission-codes'
import {
  getPendingInboundVoidTasksApi,
  verifyInboundVoidContainerApi,
  voidInboundReceiptApi,
  type PendingInboundVoidTask,
} from '@/api/inbound-tasks'
import { qty as formatQty } from '@/lib/format'
import { formatPdaActionError } from '@/utils/displayFormatters'

export default function PdaInboundVoidPage() {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const isOnline = useNetworkStatus() === 'online'
  const canExecuteVoid = usePdaWriteAccess(PERMISSIONS.INBOUND_ORDER_VOID_EXECUTE)
  const { flash, ok, err } = usePdaFeedback()
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [scanBusy, setScanBusy] = useState(false)
  const [executing, setExecuting] = useState(false)

  const query = useQuery({
    queryKey: ['pda-inbound-void-pending'],
    queryFn: getPendingInboundVoidTasksApi,
    refetchOnMount: 'always',
    ...pdaWorkRead,
    refetchInterval: isOnline ? 15_000 : false,
  })

  const tasks = query.data ?? []
  const selected: PendingInboundVoidTask | null = selectedId != null
    ? (tasks.find(t => t.id === selectedId) ?? null)
    : null

  const handleScan = async (raw: string): Promise<PdaScanOutcome> => {
    if (!selected || scanBusy || executing) return 'ignored'
    const code = raw.trim()
    if (!code) return 'rejected'
    setScanBusy(true)
    try {
      const res = await verifyInboundVoidContainerApi(selected.id, code)
      await query.refetch()
      if (res.allVerified) {
        ok(`已核实 ${res.barcode}，全部 ${res.totalContainers} 箱核实完成，可确认撤回`)
      } else {
        ok(`已核实 ${res.barcode}（${res.verifiedCount}/${res.totalContainers}），请继续扫下一箱`)
      }
      return 'accepted'
    } catch (e: unknown) {
      err(formatPdaActionError(e, '条码核实失败，请核对后重扫'))
      return 'rejected'
    } finally {
      setScanBusy(false)
    }
  }

  const handleExecuteVoid = async () => {
    if (!selected || executing) return
    setExecuting(true)
    try {
      await voidInboundReceiptApi(selected.id, { skipGlobalError: true })
      ok(`收货单 ${selected.taskNo} 已完成整单撤回`)
      setSelectedId(null)
      await query.refetch()
      void qc.invalidateQueries({ queryKey: ['pda-todo-counts'] })
      void qc.invalidateQueries({ queryKey: ['pda-inbound-tasks'] })
    } catch (e: unknown) {
      err(formatPdaActionError(e, '执行撤回收货失败，请重试'))
    } finally {
      setExecuting(false)
    }
  }

  if (selected) {
    const waitingContainers = selected.containers.filter(c => !c.isPutaway)
    const putawayContainers = selected.containers.filter(c => c.isPutaway)
    const allVerified = selected.verifiedCount >= selected.totalContainers

    return (
      <div className="flex min-h-screen flex-1 flex-col bg-background">
        <PdaHeader
          title="收货撤回核实"
          subtitle={selected.taskNo}
          onBack={() => setSelectedId(null)}
          right={<PdaRefreshButton loading={query.isFetching} onRefresh={() => query.refetch()} />}
        />
        <PdaFlash flash={flash} />
        <div className="mx-auto w-full max-w-md flex-1 space-y-3 px-4 py-4">
          <div className="rounded-2xl border border-warning/40 bg-warning/10 p-3.5 text-xs space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono text-sm font-semibold text-foreground">{selected.taskNo}</span>
              <SoftStatusLabel
                label={`已核 ${selected.verifiedCount} / 共 ${selected.totalContainers} 箱`}
                tone={allVerified ? 'success' : 'warning'}
              />
            </div>
            <p className="text-muted-foreground">
              {selected.supplierName} · {selected.warehouseName}
            </p>
            {selected.voidReason && <p className="text-warning-ink">撤回原因：{selected.voidReason}</p>}
          </div>

          {waitingContainers.length > 0 && (
            <PdaSection title={`未上架库存条码（收货区 · ${waitingContainers.length} 箱）`}>
              <ul className="divide-y divide-border/60 p-3 space-y-2">
                {waitingContainers.map(c => (
                  <li key={c.containerId} className="flex items-center justify-between gap-2 pt-2 first:pt-0 text-xs">
                    <div className="min-w-0">
                      <p className="font-mono text-sm font-semibold text-foreground">{c.barcode}</p>
                      <p className="text-muted-foreground">{c.productName} · {formatQty(c.qty)}{c.unit}</p>
                    </div>
                    {c.verified ? (
                      <span className="inline-flex shrink-0 items-center gap-1 font-semibold text-success-ink">
                        <CircleCheck className="h-4 w-4" aria-hidden="true" />
                        已核实
                      </span>
                    ) : (
                      <SoftStatusLabel label="待扫码" tone="warning" />
                    )}
                  </li>
                ))}
              </ul>
            </PdaSection>
          )}

          {putawayContainers.length > 0 && (
            <PdaSection title={`已上架库存条码（需冲减现货 · ${putawayContainers.length} 箱）`}>
              <ul className="divide-y divide-border/60 p-3 space-y-2">
                {putawayContainers.map(c => (
                  <li key={c.containerId} className="flex items-center justify-between gap-2 pt-2 first:pt-0 text-xs">
                    <div className="min-w-0">
                      <p className="font-mono text-sm font-semibold text-foreground">{c.barcode}</p>
                      <p className="text-muted-foreground flex items-center gap-1.5 flex-wrap">
                        <span>{c.productName} · {formatQty(c.qty)}{c.unit}</span>
                        {c.locationCode && (
                          <span className="inline-flex items-center gap-0.5 font-mono text-foreground">
                            <MapPin className="h-3 w-3" aria-hidden="true" />
                            {c.locationCode}
                          </span>
                        )}
                      </p>
                    </div>
                    {c.verified ? (
                      <span className="inline-flex shrink-0 items-center gap-1 font-semibold text-success-ink">
                        <CircleCheck className="h-4 w-4" aria-hidden="true" />
                        已核实
                      </span>
                    ) : (
                      <SoftStatusLabel label="待扫码" tone="danger" />
                    )}
                  </li>
                ))}
              </ul>
            </PdaSection>
          )}
        </div>

        {canExecuteVoid ? (
          <PdaBottomBar>
            <Button
              type="button"
              size="pda"
              variant="destructive"
              className="w-full"
              disabled={!allVerified || executing}
              onClick={() => { void handleExecuteVoid() }}
            >
              {executing
                ? '正在撤回…'
                : !allVerified
                  ? `请先逐箱扫码核实（${selected.verifiedCount}/${selected.totalContainers}）`
                  : '确认整单撤回收货'}
            </Button>
            <PdaScanner
              onScan={handleScan}
              placeholder="扫描本单待撤回库存条码（I…）"
              busy={scanBusy || executing}
              disabled={scanBusy || executing}
            />
          </PdaBottomBar>
        ) : (
          <div className="mx-auto w-full max-w-md px-4 pb-6">
            <p className="rounded-xl border border-border bg-muted/40 px-3 py-2 text-center text-xs text-muted-foreground">
              当前为同仓只读查看模式，具备收货撤回操作权限的仓员可逐箱核实并撤回。
            </p>
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="min-h-screen bg-background">
      <PdaHeader
        title="收货撤回"
        onBack={() => navigate('/pda')}
        right={<PdaRefreshButton loading={query.isFetching} onRefresh={() => query.refetch()} />}
      />
      <PdaFlash flash={flash} />
      <div className="max-w-md mx-auto px-4 py-4 pb-[max(1.5rem,var(--pda-padding-bottom,0px))] space-y-3">
        {query.isLoading && <PdaListSkeleton />}
        {query.isError && <PdaQueryError onRetry={() => { void query.refetch() }} />}
        {!query.isLoading && !query.isError && tasks.length === 0 && (
          <PdaEmptyCard
            icon={<Undo2 className="h-12 w-12 text-muted-foreground" />}
            title="暂无待核实的收货撤回"
            description={canExecuteVoid ? '在 ERP 发起采购收货撤回申请后，会显示在这里逐箱核实并冲回' : '收货撤回申请会显示在这里'}
          />
        )}
        {!query.isLoading && !query.isError && tasks.map(t => (
          <PdaTaskListCard
            key={t.id}
            code={t.taskNo}
            title={t.supplierName || '采购收货撤回'}
            meta={[t.warehouseName, t.voidRequestedByName ? `申请人：${t.voidRequestedByName}` : null].filter(Boolean).join(' · ')}
            remark={t.voidReason}
            badges={<SoftStatusLabel label={`已核 ${t.verifiedCount}/${t.totalContainers} 箱`} tone={t.verifiedCount >= t.totalContainers ? 'success' : 'warning'} />}
            actionLabel={canExecuteVoid ? '逐箱核实 →' : '查看进度 →'}
            progress={{
              summary: t.containers.some(c => c.isPutaway)
                ? `含已上架 ${t.containers.filter(c => c.isPutaway).length} 箱`
                : '收货区核实',
              pct: t.totalContainers > 0 ? progressPercent(t.verifiedCount, t.totalContainers) : 100,
              barTone: t.verifiedCount >= t.totalContainers ? 'success' : 'primary',
            }}
            time={t.voidRequestedAt}
            onClick={() => setSelectedId(t.id)}
          />
        ))}
      </div>
    </div>
  )
}
