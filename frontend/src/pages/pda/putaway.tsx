/**
 * PDA 上架（收货订单）— 路由 /pda/putaway 与 /pda/putaway/:id
 * - /pda/putaway：展示待上架收货单列表 + 支持盲扫待上架库存条码直达对应收货单上架
 * - /pda/putaway/:id：扫库存条码 → 扫库位条码或输入库位编码 → 调用 POST /inbound-tasks/:id/putaway，
 *   并展示当前收货单的待上架容器清单与进度。
 */
import { ArrowUpFromLine, CircleCheck, Hourglass } from 'lucide-react'
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { getInboundTaskByIdApi, getInboundTasksApi, putawayInboundApi, getInboundTaskContainersApi } from '@/api/inbound-tasks'
import { getContainerByBarcodeApi } from '@/api/inventory'
import type { InboundTask } from '@/types/inbound-tasks'
import PdaHeader, { PdaRefreshButton } from '@/components/pda/PdaHeader'
import PdaCard from '@/components/pda/PdaCard'
import PdaOverviewText from '@/components/pda/PdaOverviewText'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaScanner, { type PdaScanOutcome } from '@/components/pda/PdaScanner'
import PdaEmptyState, { PdaEmptyCard, PdaLoading, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { usePdaFlow } from '@/hooks/usePdaFlow'
import PdaFlowSteps from '@/components/pda/PdaFlowSteps'
import PdaFlash from '@/components/pda/PdaFlash'
import { makePutawayFlow, type PutawayFlowContext } from '@/flows/putawayFlow'
import { parseBarcode } from '@/utils/barcode'
import { formatPdaInventoryError } from '@/utils/displayFormatters'
import { qty as formatQty } from '@/lib/format'
import { useNetworkStatus } from '@/hooks/useNetworkStatus'

import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { useCriticalPdaAction } from '@/hooks/useCriticalPdaAction'
import PdaInboundReceiptNotice from '@/components/pda/PdaInboundReceiptNotice'
import PdaCriticalActionNotice from '@/components/pda/PdaCriticalActionNotice'

function PutawaySelectStep() {
  const navigate = useNavigate()
  const isOnline = useNetworkStatus() === 'online'
  const { flash, ok, err } = usePdaFeedback()
  const [scanning, setScanning] = useState(false)

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['pda-putaway-tasks'],
    refetchOnMount: 'always',
    queryFn: () => getInboundTasksApi({ page: 1, pageSize: 200, status: [2, 3] }).then(r => r?.list ?? []),
    refetchInterval: isOnline ? 30_000 : false,
  })

  const tasks = useMemo(
    () => (data ?? []).filter((t: InboundTask) =>
      !!t.submittedAt && (t.status === 3 || (t.putawaySummary?.waitingContainers ?? 0) > 0),
    ),
    [data],
  )

  const handleBlindScan = useCallback(async (raw: string): Promise<PdaScanOutcome> => {
    const trimmed = raw.trim()
    if (!trimmed || scanning) return 'ignored'
    const parsed = parseBarcode(trimmed)
    if (parsed.type !== 'container') {
      err('请扫描待上架的库存条码（I…）')
      return 'rejected'
    }
    setScanning(true)
    try {
      const c = await getContainerByBarcodeApi(trimmed, { skipGlobalError: true })
      if (c.containerStatus !== 'waiting_putaway') {
        err('该库存条码不是待上架状态')
        return 'rejected'
      }
      if (!c.inboundTaskId) {
        err('该库存条码未关联收货单，请从收货订单列表进入')
        return 'rejected'
      }
      ok(`已定位到收货单 #${c.inboundTaskId}`)
      navigate(`/pda/putaway/${c.inboundTaskId}`)
      return 'accepted'
    } catch (e: unknown) {
      err(formatPdaInventoryError(e))
      return 'rejected'
    } finally {
      setScanning(false)
    }
  }, [err, navigate, ok, scanning])

  return (
    <div className="flex min-h-screen flex-col bg-background">
      <PdaHeader
        title="扫码上架"
        subtitle="扫待上架条码直达，或选单进入"
        onBack={() => navigate('/pda')}
        right={
          <div className="flex items-center gap-2">
            <span className="text-xs text-muted-foreground">{tasks.length} 单待上架</span>
            <PdaRefreshButton onRefresh={() => { void refetch() }} />
          </div>
        }
      />
      <PdaFlash flash={flash} />

      <div className="flex-1 overflow-y-auto">
        <div className="max-w-md mx-auto px-4 py-4 space-y-3">
          {isLoading && <PdaLoading className="h-32" />}
          {isError && <PdaQueryError onRetry={() => { void refetch() }} />}
          {!isLoading && !isError && tasks.length === 0 && (
            <PdaEmptyCard
              icon={<ArrowUpFromLine className="h-12 w-12 text-muted-foreground" />}
              title="暂无待上架收货单"
              description="收货登记后自动出现；也可以直接扫描待上架库存条码进入对应收货单。"
            />
          )}
          {!isError && tasks.map(t => {
            const waiting = t.putawaySummary?.waitingContainers ?? 0
            const stored = t.putawaySummary?.storedContainers ?? 0
            return (
              <PdaCard key={t.id} onClick={() => navigate(`/pda/putaway/${t.id}`)} className="w-full text-left space-y-2">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="font-mono text-sm font-semibold text-foreground [overflow-wrap:anywhere]">{t.taskNo}</p>
                    <PdaOverviewText>{t.supplierName ?? '未知供应商'}</PdaOverviewText>
                    <p className="text-xs text-muted-foreground mt-0.5">{t.warehouseName}</p>
                  </div>
                  <SoftStatusLabel label={t.status === 3 ? '待上架' : '收货中'} tone="active" />
                </div>
                <p className="text-xs text-muted-foreground">
                  待上架 <b className="tabular-nums text-foreground">{waiting}</b> 箱 · 已上架 <b className="tabular-nums text-foreground">{stored}</b> 箱
                  {t.putawaySummary?.waitingQty ? `（待上 ${formatQty(t.putawaySummary.waitingQty)}）` : ''}
                </p>
              </PdaCard>
            )
          })}
        </div>
      </div>

      <PdaBottomBar>
        <PdaScanner
          onScan={handleBlindScan}
          placeholder="直接扫描待上架库存条码（I…）"
          disabled={scanning}
          busy={scanning}
        />
      </PdaBottomBar>
    </div>
  )
}

function PutawayRunner({ taskId }: { taskId: number }) {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const { warn, err, flash } = usePdaFeedback()
  const resetScanner = useRef<(() => void) | null>(null)
  const { data: containersData } = useQuery({
    queryKey: ['pda-inbound-task-containers', taskId],
    queryFn: () => getInboundTaskContainersApi(taskId, { skipGlobalError: true }),
    enabled: taskId > 0,
  })
  const putawayAction = useCriticalPdaAction<void>({
    action: `inbound.putaway.${taskId}`,
    label: `收货单 ${taskId} 上架`,
    onConfirmed: async () => {
      // 刷新后若没有待上架箱，扫码组件会卸载；先清掉已完成箱的本地扫码草稿。
      resetScanner.current?.()
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['pda-inbound-task', taskId] }),
        qc.invalidateQueries({ queryKey: ['pda-inbound-task-containers', taskId] }),
        qc.invalidateQueries({ queryKey: ['pda-putaway-tasks'] }),
        qc.invalidateQueries({ queryKey: ['pda-inbound-tasks'] }),
        qc.invalidateQueries({ queryKey: ['inbound-tasks'] }),
      ])
    },
    // 网络波动导致提交结果不明时，用目标容器是否已经离开"待上架"清单来核实
    // 上一次上架请求是否其实已经生效，而不是让用户只能凭经验决定要不要重试。
    resolveServerState: async ({ record }) => {
      const containerId = Number(record.metadata?.containerId ?? 0)
      if (!containerId) return { effective: false }
      const containers = await getInboundTaskContainersApi(taskId, { skipGlobalError: true })
      if (containers.waiting.some((c) => c.id === containerId)) return { effective: false }
      const stored = containers.stored.find((c) => c.id === containerId)
      if (!stored) return { effective: false }
      return {
        effective: true,
        data: undefined,
        message: stored.locationCode ? `库存条码已上架到库位 ${stored.locationCode}。` : '库存条码已完成上架。',
      }
    },
  })
  const flowDef = useMemo(
    () =>
      makePutawayFlow({
        submitPutaway: async ({ taskId: nextTaskId, containerId, locationId, deviatedFromSuggestion, suggestedLocationCode }) => {
          const result = await putawayAction.run(
            (requestKey, config) => (config
              ? putawayInboundApi(nextTaskId, { containerId, locationId, deviatedFromSuggestion, suggestedLocationCode }, requestKey, config)
              : putawayInboundApi(nextTaskId, { containerId, locationId, deviatedFromSuggestion, suggestedLocationCode }, requestKey)
            ).then(() => undefined),
            { taskId: nextTaskId, containerId },
          )
          if (result.kind === 'pending') {
            throw new Error('网络中断，上架结果待确认。请先确认结果，再决定是否重试。')
          }
        },
      }),
    [putawayAction],
  )

  const initialContext = useMemo<PutawayFlowContext>(() => ({ taskId, containerId: null }), [taskId])
  const engine = usePdaFlow<PutawayFlowContext>(flowDef, initialContext, `inbound-putaway-${taskId}`)
  useLayoutEffect(() => {
    resetScanner.current = engine.reset
    return () => { resetScanner.current = null }
  }, [engine.reset])

  return (
    <div className="flex min-h-screen flex-col bg-background">
      <PdaHeader
        title="扫码上架"
        subtitle={`任务 #${taskId}`}
        backLabel="← 收货订单"
        onBack={() => navigate('/pda/inbound')}
        right={<span className="text-xs text-muted-foreground">库存上架</span>}
      />

      <div className="max-w-md mx-auto px-4 pt-3 w-full">
        <PdaCriticalActionNotice
          blockedReason={putawayAction.blockedReason}
          pendingRecord={putawayAction.pendingRecord}
          confirming={putawayAction.confirming}
          phase={putawayAction.phase}
          phaseMessage={putawayAction.phaseMessage}
          lastErrorMessage={putawayAction.lastErrorMessage}
          onConfirm={() => {
            void putawayAction.confirmPending().then((status) => {
              if (!status) return
              if (status.status === 'pending') warn(status.message || '系统还未确认结果，请稍后再查或刷新任务状态')
              if (status.status === 'state_unconfirmed') warn(status.message)
              if (status.status === 'not_found') warn(status.message || '未找到上次上架记录；请先刷新确认是否已落账，再手动重试')
              if (status.status === 'failed') err(status.message || '上架未成功，请检查后重试')
            })
          }}
          onClear={() => putawayAction.clearPending()}
          onDismissError={() => putawayAction.clearError()}
        />
        <PdaFlowSteps steps={flowDef.steps} currentId={engine.stepId} />
        <p className="text-xs text-muted-foreground mt-2">
          {engine.stepId === 'scan-location' ? '使用本仓的库位标签（如 R000123），也可手动输入库位编码。' : engine.currentStep.label}
        </p>
        {/*
          偏离推荐库位需要「同一库位连扫两次」确认，此前只弹一条一闪而过的提示，
          现场很容易当成扫了没反应（2026-09-17 验收 ISSUE-014）。这里把待确认状态
          常驻显示，直到再扫一次或改扫推荐库位。
        */}
        {engine.context.deviationArmedCode ? (
          <div className="mt-3 rounded-2xl border border-warning/30 bg-warning/10 px-4 py-3 text-xs text-warning-ink">
            <p className="font-semibold">与推荐库位不同，需要再扫一次确认</p>
            <p className="mt-1">
              已扫库位 <span className="font-mono">{engine.context.deviationArmedCode}</span>
              {engine.context.suggestedLocations?.[0]?.locationCode
                ? <>，建议库位 <span className="font-mono">{engine.context.suggestedLocations[0].locationCode}</span></>
                : null}
              。请再次扫描或输入同一库位以确认，也可改用建议库位的条码或编码。
            </p>
          </div>
        ) : null}
      </div>

      <div className="max-w-md mx-auto flex-1 w-full overflow-y-auto px-4 py-3">
        {containersData ? (() => {
          const waiting = containersData.waiting ?? []
          const stored = containersData.stored ?? []
          const total = waiting.length + stored.length
          const pct = total > 0 ? Math.round((stored.length / total) * 100) : 0
          return (
            <div className="space-y-2.5">
              <div className="rounded-2xl border border-border bg-card px-4 py-3 space-y-2">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-foreground">本单上架进度</span>
                  <span className="tabular-nums text-muted-foreground">
                    已上架 {stored.length} / 共 {total} 箱 · 待上架 {waiting.length} 箱
                  </span>
                </div>
                <div className="h-1.5 rounded-full bg-muted">
                  <div
                    className="h-1.5 rounded-full bg-primary transition-all motion-reduce:transition-none"
                    style={{ width: `${pct}%` }}
                  />
                </div>
              </div>
              {waiting.length > 0 && (
                <div className="rounded-2xl border border-border bg-card px-4 py-3 space-y-2">
                  <p className="text-xs font-medium text-muted-foreground">待上架条码清单（{waiting.length}）</p>
                  <div className="divide-y divide-border/60">
                    {waiting.map(item => (
                      <div key={item.id} className="flex items-start justify-between gap-2 py-2 first:pt-0 last:pb-0 text-xs">
                        <div className="min-w-0">
                          <p className="font-mono font-semibold text-foreground break-all">{item.barcode}</p>
                          <p className="text-muted-foreground [overflow-wrap:anywhere]">{item.productName ?? '未命名商品'}</p>
                        </div>
                        <span className="shrink-0 font-semibold tabular-nums text-foreground">
                          {formatQty(item.qty)} {item.unit ?? ''}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )
        })() : null}
      </div>

      <PdaBottomBar>
        {(flash ?? engine.flash) && (
          <div className="[&>*]:mx-0 [&>*]:mt-0"><PdaFlash flash={flash ?? engine.flash} /></div>
        )}
        <PdaScanner
          key={engine.stepId}
          allowIntentionalRepeat={engine.stepId === 'scan-location' && !!engine.context.deviationArmedCode}
          onScan={engine.scan}
          placeholder={engine.currentStep.placeholder}
          disabled={engine.scanning || putawayAction.submitBlocked}
          busy={engine.scanning}
        />
      </PdaBottomBar>
    </div>
  )
}

export default function PdaPutawayPage() {
  const navigate = useNavigate()
  const { id } = useParams<{ id?: string }>()
  const taskId = id ? Number(id) : 0

  const { data: task, isLoading, isError, refetch } = useQuery({
    queryKey: ['pda-inbound-task', taskId],
    queryFn: () => getInboundTaskByIdApi(taskId),
    enabled: taskId > 0,
  })

  if (!taskId) {
    return <PutawaySelectStep />
  }

  const recoveryNotice = <PdaInboundReceiptNotice taskId={taskId} operation="putaway" />
  if (isError || (!isLoading && !task)) {
    return <div className="min-h-screen bg-background">
      <PdaHeader title="扫码上架" onBack={() => navigate('/pda/inbound')} />{recoveryNotice}
      <PdaEmptyState title="加载失败" description="上架任务暂时无法读取，请检查网络后重试" actionText="重试" onAction={() => { void refetch() }} />
    </div>
  }

  if (isLoading || !task) {
    return (
      <div className="min-h-screen bg-background">
        <PdaHeader title="扫码上架" onBack={() => navigate('/pda/inbound')} />{recoveryNotice}
        <PdaLoading className="h-40 mt-8" />
      </div>
    )
  }

  if (task.status === 1) {
    return (
      <div className="min-h-screen bg-background">
        <PdaHeader title="扫码上架" onBack={() => navigate('/pda/inbound')} />{recoveryNotice}
        <PdaEmptyState
          icon={<Hourglass className="h-12 w-12 text-muted-foreground" />}
          title="尚未收货"
          description="这张收货单还没有开始收货，请先到收货页登记实收数量，已收到的货即可扫码上架。"
          actionText="返回收货订单"
          onAction={() => navigate('/pda/inbound')}
        />
      </div>
    )
  }

  if (!task.submittedAt) {
    return (
      <div className="min-h-screen bg-background">
        <PdaHeader title="扫码上架" onBack={() => navigate('/pda/inbound')} />{recoveryNotice}
        <PdaEmptyState
          icon={<ArrowUpFromLine className="h-12 w-12 text-muted-foreground" />}
          title="未提交"
          description="收货订单尚未提交，请先在 ERP 中提交。"
          actionText="返回收货订单"
          onAction={() => navigate('/pda/inbound')}
        />
      </div>
    )
  }

  if (task.status === 4 || task.status === 5) {
    return (
      <div className="min-h-screen bg-background">
        <PdaHeader title="扫码上架" onBack={() => navigate('/pda/inbound')} />{recoveryNotice}
        <PdaEmptyState
          icon={<CircleCheck className="h-12 w-12 text-muted-foreground" />}
          title={task.status === 5 ? '已取消' : '已完成'}
          description={task.status === 5 ? '该收货订单已取消，不能继续上架。' : '该订单上架已完成。'}
          actionText="返回收货订单"
          onAction={() => navigate('/pda/inbound')}
        />
      </div>
    )
  }

  if (task.status === 2 && (task.putawaySummary?.waitingContainers ?? 0) === 0) {
    return <div className="min-h-screen bg-background">
      <PdaHeader title="扫码上架" onBack={() => navigate('/pda/inbound')} />{recoveryNotice}
      <PdaEmptyState title="暂无待上架货物" description="已收到的货已全部上架，仍可继续收货" actionText="继续收货" onAction={() => navigate(`/pda/receive/${taskId}`)} />
    </div>
  }
  return <PutawayRunner key={taskId} taskId={taskId} />
}
