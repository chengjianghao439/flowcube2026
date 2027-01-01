import { PdaTaskCount } from '@/components/pda/PdaTaskCount'
/**
 * PDA 上架（收货订单）— 路由 /pda/putaway 与 /pda/putaway/:id
 * - /pda/putaway：展示待上架收货单列表 + 支持盲扫待上架库存条码直达对应收货单上架
 * - /pda/putaway/:id：扫库存条码 → 扫库位条码或输入库位编码 → 调用 POST /inbound-tasks/:id/putaway，
 *   并展示当前收货单的待上架容器清单与进度。
 */
import { waitingBoxSummary } from './waitingBoxSummary'
import { progressPercent } from '@/lib/progressPercent'
import { ArrowUpFromLine, CircleCheck, Hourglass, MapPin } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { getInboundTaskByIdApi, getInboundTasksApi, putawayInboundApi, getInboundTaskContainersApi } from '@/api/inbound-tasks'
import { getContainerByBarcodeApi } from '@/api/inventory'
import type { InboundTask } from '@/types/inbound-tasks'
import PdaHeader, { PdaRefreshButton } from '@/components/pda/PdaHeader'
import PdaCard from '@/components/pda/PdaCard'
import PdaTaskListCard from '@/components/pda/PdaTaskListCard'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaScanner, { type PdaScanOutcome } from '@/components/pda/PdaScanner'
import PdaEmptyState, { PdaEmptyCard, PdaListSkeleton, PdaLoading, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { usePdaFlow } from '@/hooks/usePdaFlow'
import PdaFlowSteps from '@/components/pda/PdaFlowSteps'
import PdaFlash from '@/components/pda/PdaFlash'
import PdaProductIdentity from '@/components/pda/PdaProductIdentity'
import { formatPutawaySuggestionSource, makePutawayFlow, type PutawayFlowContext } from '@/flows/putawayFlow'
import { parseBarcode } from '@/utils/barcode'
import { formatPdaInventoryError, PDA_TRANSFER_IN_TRANSIT } from '@/utils/displayFormatters'
import { qty as formatQty } from '@/lib/format'
import { useNetworkStatus } from '@/hooks/useNetworkStatus'

import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { usePdaWriteAccess } from '@/hooks/usePdaWriteAccess'
import { PERMISSIONS } from '@/lib/permission-codes'
import { useCriticalPdaAction } from '@/hooks/useCriticalPdaAction'
import PdaInboundReceiptNotice from '@/components/pda/PdaInboundReceiptNotice'
import PdaCriticalActionNotice from '@/components/pda/PdaCriticalActionNotice'

function PutawaySelectStep() {
  const navigate = useNavigate()
  const isOnline = useNetworkStatus() === 'online'
  const canPutaway = usePdaWriteAccess(PERMISSIONS.INBOUND_PUTAWAY_EXECUTE)
  const { flash, ok, err } = usePdaFeedback()
  const [scanning, setScanning] = useState(false)

  const { data, isLoading, isFetching, isError, refetch } = useQuery({
    queryKey: ['pda-putaway-tasks'],
    refetchOnMount: 'always',
    queryFn: () => getInboundTasksApi({ page: 1, pageSize: 200, status: [2, 3], submittedOnly: 1 }).then(r => r?.list ?? []),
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
      // 整箱调拨保留原入库来源，先按当前调拨判断，避免误入历史任务。
      if (c.transferOrderId != null) {
        err(PDA_TRANSFER_IN_TRANSIT)
        return 'rejected'
      }
      if (c.sourceType === 'return' && c.sourceRefId) {
        ok(`已识别销售退货待上架条码，正在前往退货上架 #${c.sourceRefId}`)
        navigate(`/pda/sale-return/${c.sourceRefId}/putaway`)
        return 'accepted'
      }
      if (!c.inboundTaskId) {
        err('该库存条码未关联收货单，请从对应作业列表进入')
        return 'rejected'
      }
      ok(`已定位到收货单 #${c.inboundTaskId}`)
      navigate(`/pda/putaway/${c.inboundTaskId}?barcode=${encodeURIComponent(trimmed)}`)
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
        title={canPutaway ? '扫码上架' : '上架进度'}
        onBack={() => navigate('/pda')}
        right={<PdaRefreshButton loading={isFetching} onRefresh={() => refetch()} />}
      />
      <PdaFlash flash={flash} />

      <div className="flex-1 overflow-y-auto">
        <div className="max-w-md mx-auto px-4 py-4 pb-[max(1.5rem,var(--pda-padding-bottom,0px))] space-y-3">
          {!isLoading && !isError && tasks.length > 0 && (
            <PdaTaskCount label="待上架" total={tasks.length} unit="单" />
          )}
          {isLoading && <PdaListSkeleton />}
          {isError && <PdaQueryError onRetry={() => { void refetch() }} />}
          {!isLoading && !isError && tasks.length === 0 && (
            <PdaEmptyCard
              icon={<ArrowUpFromLine className="h-12 w-12 text-muted-foreground" />}
              title="暂无待上架收货单"
              description={canPutaway ? '收货登记后也可以直接扫描待上架库存条码进入对应收货单。' : '收货登记后会显示待上架任务。'}
            />
          )}
          {!isError && tasks.map(t => {
            const waiting = t.putawaySummary?.waitingContainers ?? 0
            const stored = t.putawaySummary?.storedContainers ?? 0
            const totalBoxes = waiting + stored
            const pct = progressPercent(stored, totalBoxes)
            const lineCount = t.lineCount ?? t.items?.length ?? 0
            return (
              <PdaTaskListCard
                key={t.id}
                code={t.taskNo}
                badges={t.status !== 3 && <SoftStatusLabel label="收货中" tone="active" className="shrink-0" />}
                actionLabel={canPutaway ? '去上架 →' : '查看进度 →'}
                title={t.supplierName ?? '未知供应商'}
                meta={[t.warehouseName, t.purchaseOrderNo ? `采购单 ${t.purchaseOrderNo}` : null].filter(Boolean).join(' · ')}
                remark={t.remark}
                progress={{
                  summary: `已上架 ${stored} / 共 ${totalBoxes} 箱`,
                  trailing: `待上 ${waitingBoxSummary(t)}`,
                  trailingTone: waiting > 0 ? 'primary' : 'success',
                  pct,
                }}
                footerLeft={lineCount > 0 ? `${lineCount} 种商品` : undefined}
                time={t.submittedAt || t.createdAt}
                onClick={() => navigate(`/pda/putaway/${t.id}`)}
              />
            )
          })}
        </div>
      </div>

      {canPutaway ? (
        <PdaBottomBar>
          <PdaScanner
            onScan={handleBlindScan}
            placeholder="直接扫描待上架库存条码（I…）"
            disabled={scanning}
            busy={scanning}
          />
        </PdaBottomBar>
      ) : (
        <div className="mx-auto w-full max-w-md px-4 pb-6">
          <p className="rounded-xl border border-border bg-muted/40 px-3 py-2 text-center text-xs text-muted-foreground">
            当前为同仓只读查看模式，具备上架权限的仓员可扫码上架。
          </p>
        </div>
      )}
    </div>
  )
}

function PutawayRunner({ taskId, task }: { taskId: number; task: InboundTask }) {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const canPutaway = usePdaWriteAccess(PERMISSIONS.INBOUND_PUTAWAY_EXECUTE)
  const { warn, err, flash } = usePdaFeedback()
  const resetScanner = useRef<(() => void) | null>(null)
  const { data: containersData } = useQuery({
    queryKey: ['pda-inbound-task-containers', taskId],
    queryFn: () => getInboundTaskContainersApi(taskId, { skipGlobalError: true }),
    enabled: taskId > 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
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
    retryExecutor: (record, requestKey, config) => {
      const body = record.metadata?.requestBody as {
        containerId?: number
        locationId?: number
        deviatedFromSuggestion?: boolean
        suggestedLocationCode?: string
      } | undefined
      if (!body?.containerId || !body.locationId || record.metadata?.taskId !== taskId) {
        throw new Error('原上架内容不完整，请核对原任务后再重试')
      }
      return putawayInboundApi(taskId, {
        containerId: body.containerId,
        locationId: body.locationId,
        deviatedFromSuggestion: body.deviatedFromSuggestion,
        suggestedLocationCode: body.suggestedLocationCode,
      }, requestKey, config).then(() => undefined)
    },
  })
  const flowDef = useMemo(
    () =>
      makePutawayFlow({
        submitPutaway: async ({ taskId: nextTaskId, containerId, locationId, deviatedFromSuggestion, suggestedLocationCode }) => {
          const requestBody = { containerId, locationId, deviatedFromSuggestion, suggestedLocationCode }
          const result = await putawayAction.run(
            (requestKey, config) => (config
              ? putawayInboundApi(nextTaskId, requestBody, requestKey, config)
              : putawayInboundApi(nextTaskId, requestBody, requestKey)
            ).then(() => undefined),
            { taskId: nextTaskId, containerId, requestBody },
          )
          if (result.kind === 'pending') {
            throw new Error('网络中断，上架结果待确认。请先确认结果，再决定是否重试。')
          }
        },
      }),
    [putawayAction],
  )

  const [searchParams, setSearchParams] = useSearchParams()
  const [pendingBarcodeScan, setPendingBarcodeScan] = useState<string | null>(() => searchParams.get('barcode'))
  const initialContext = useMemo<PutawayFlowContext>(() => ({
    taskId,
    warehouseId: task.warehouseId ?? null,
    containerId: null,
    barcode: null,
    productName: null,
    qty: null,
    unit: null,
  }), [taskId, task.warehouseId])
  const engine = usePdaFlow<PutawayFlowContext>(flowDef, initialContext, `inbound-putaway-${taskId}`)
  useLayoutEffect(() => {
    resetScanner.current = engine.reset
    return () => { resetScanner.current = null }
  }, [engine.reset])

  // 仅在首屏加载完成时检查一次本地持久化草稿：若残留旧箱已不在待上架清单中（已被他人或之前上架），自动清空防止错箱上架；
  // 不在后续扫码过程中根据旧缓存重置用户刚扫入的新箱。
  const hydratedDraftCheckedRef = useRef(false)
  useEffect(() => {
    if (hydratedDraftCheckedRef.current || !containersData) return
    hydratedDraftCheckedRef.current = true
    if (engine.context.containerId == null || putawayAction.pendingRecord) return
    const stillWaiting = containersData.waiting.some(c => c.id === engine.context.containerId)
    if (!stillWaiting) {
      engine.reset()
    }
  }, [containersData, engine, putawayAction.pendingRecord])

  // 盲扫条码直达时自动消费 ?barcode= 推进到「扫库位」步；若与缓存旧箱不同则先清空再扫新箱
  useEffect(() => {
    const code = pendingBarcodeScan
    if (!code || !containersData) return
    if (engine.context.containerId != null) {
      const currentBc = String(engine.context.barcode ?? '').trim().toUpperCase()
      if (currentBc === code.trim().toUpperCase()) {
        setPendingBarcodeScan(null)
        setSearchParams(prev => {
          const next = new URLSearchParams(prev)
          next.delete('barcode')
          return next
        }, { replace: true })
        return
      }
      engine.reset()
      return
    }
    setPendingBarcodeScan(null)
    setSearchParams(prev => {
      const next = new URLSearchParams(prev)
      next.delete('barcode')
      return next
    }, { replace: true })
    void engine.scan(code)
  }, [containersData, engine, pendingBarcodeScan, setSearchParams])

  const waitingList = containersData?.waiting ?? []
  const storedList = containersData?.stored ?? []
  const waitingContainers = containersData ? waitingList.length : (task.putawaySummary?.waitingContainers ?? 0)
  const storedContainers = containersData ? storedList.length : (task.putawaySummary?.storedContainers ?? 0)
  const totalContainers = waitingContainers + storedContainers
  const suggestedLocations = engine.context.suggestedLocations ?? []
  const primarySuggestion = suggestedLocations[0] ?? null
  const primarySuggestionSource = formatPutawaySuggestionSource(primarySuggestion)
  const boundRacks = engine.context.boundRacks ?? []
  const boundRackWithoutLocations = boundRacks.length > 0
    && engine.context.suggestionStrategy !== 'bound_location'
    && engine.context.suggestionStrategy !== 'bound_rack'
  const receivedItems = useMemo(
    () => (task.items ?? []).filter(item => (item.receivedQty ?? 0) > 0),
    [task.items],
  )

  return (
    <div className="flex min-h-screen flex-col bg-background">
      <PdaHeader
        title={canPutaway ? '扫码上架' : '上架进度'}
        subtitle={task.taskNo ? `${task.taskNo}${task.warehouseName ? ` · ${task.warehouseName}` : ''}` : `任务 #${taskId}`}
        progress={totalContainers > 0 ? { current: storedContainers, total: totalContainers, label: '本单上架进度' } : undefined}
        backLabel="← 上架列表"
        onBack={() => navigate('/pda/putaway')}
        right={waitingContainers !== waitingList.length && (
          <span className="text-xs tabular-nums text-muted-foreground">待上架 {waitingContainers} 箱</span>
        )}
      />
      {canPutaway && <PdaFlowSteps steps={flowDef.steps} currentId={engine.stepId} />}

      <div className="flex-1 overflow-y-auto">
        <div className="max-w-md mx-auto px-4 py-3 w-full space-y-3">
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
            onRetry={putawayAction.canRetry ? () => { void putawayAction.retryPending().catch(e => err(e instanceof Error ? e.message : '重试失败')) } : undefined}
            onClear={() => putawayAction.clearPending()}
            onDismissError={() => putawayAction.clearError()}
          />

          {engine.stepId === 'scan-location' ? (
            <div className="space-y-3">
              {/* 当前已扫待上架箱信息 + 取消重扫，避免切页/重挂后错箱上架 */}
              {(() => {
                const matchedWaiting = waitingList.find(c => c.id === engine.context.containerId)
                const scannedBc = engine.context.barcode || matchedWaiting?.barcode || (engine.context.containerId ? `#${engine.context.containerId}` : '')
                const scannedName = engine.context.productName || matchedWaiting?.productName || null
                const scannedQty = engine.context.qty ?? matchedWaiting?.qty ?? null
                const scannedUnit = engine.context.unit || matchedWaiting?.unit || ''
                return (
                  <div className="rounded-2xl border border-primary/40 bg-primary/5 px-4 py-3">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <p className="text-xs font-medium text-primary">当前待上架库存条码</p>
                        <p className="font-mono text-xl font-bold leading-tight text-primary [overflow-wrap:anywhere]">
                          {scannedBc}
                        </p>
                        {scannedName && (
                          <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                            {scannedName}
                            {scannedQty != null ? ` · ${formatQty(scannedQty)}${scannedUnit ? ` ${scannedUnit}` : ''}` : ''}
                          </p>
                        )}
                      </div>
                      <button
                        type="button"
                        disabled={engine.scanning || putawayAction.submitBlocked || Boolean(putawayAction.pendingRecord)}
                        onClick={() => engine.reset()}
                        className="inline-flex min-h-11 shrink-0 items-center rounded-md border border-primary/30 bg-background px-3 text-xs font-medium text-primary disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        取消重扫
                      </button>
                    </div>
                  </div>
                )
              })()}
              <PdaCard active className="space-y-2.5">
                <div className="flex items-center justify-between gap-2 text-xs font-medium text-muted-foreground">
                  <div className="flex items-center gap-2">
                    <MapPin className="h-4 w-4 shrink-0 text-primary" />
                    <span>{primarySuggestion ? '推荐目标库位' : '目标库位'}</span>
                  </div>
                  {primarySuggestionSource && (
                    <span className={`rounded-label px-2 py-0.5 text-xs font-semibold ${
                      primarySuggestion?.source?.startsWith('bound_')
                        ? 'bg-primary/10 text-primary'
                        : 'bg-muted text-muted-foreground'
                    }`}>
                      {primarySuggestionSource}
                    </span>
                  )}
                </div>
                {primarySuggestion ? (
                  <div className="space-y-2">
                    <p className="font-mono text-2xl font-black text-primary [overflow-wrap:anywhere]">
                      {primarySuggestion.locationCode}
                    </p>
                    {suggestedLocations.length > 1 && (
                      <div className="flex flex-wrap items-center gap-1.5 text-xs">
                        <span className="text-muted-foreground">备选：</span>
                        {suggestedLocations.slice(1).map((loc) => (
                          <span key={loc.locationId} className="rounded-label border border-border bg-muted/50 px-2 py-0.5 font-mono text-foreground [overflow-wrap:anywhere]">
                            {loc.locationCode}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                ) : (
                  <p className="text-sm font-medium text-foreground">暂无指定推荐库位，请扫本仓可用库位</p>
                )}
                {boundRackWithoutLocations && (
                  <p className="rounded-xl border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning-ink">
                    该商品已绑定货架 {boundRacks.map(r => r.rackCode).join(' / ')}，但对应货架暂无启用库位，当前已回落至备选推荐。
                  </p>
                )}
                <p className="text-xs text-muted-foreground">
                  使用本仓的库位标签（如 R000123），也可手动输入库位编码。
                </p>
              </PdaCard>
            </div>
          ) : (!containersData && receivedItems.length > 0 ? (
            <PdaCard className="space-y-2">
              <p className="text-xs font-medium text-muted-foreground">本单已收待上架商品</p>
              <div className="space-y-1.5">
                {receivedItems.map((item) => (
                  <div key={item.id} className="flex items-center justify-between gap-2 rounded-xl bg-muted/30 px-3 py-2 text-xs">
                    <div className="min-w-0 flex-1">
                      {item.productName || item.productCode ? (
                        <PdaProductIdentity code={item.productCode} name={item.productName} view="overview" />
                      ) : (
                        <p className="font-medium text-foreground">商品 #{item.productId}</p>
                      )}
                    </div>
                    <span className="shrink-0 font-semibold tabular-nums text-foreground">
                      已收 {item.receivedQty}{item.unit ? ` ${item.unit}` : ''}
                    </span>
                  </div>
                ))}
              </div>
            </PdaCard>
          ) : null)}

          {/*
            偏离推荐库位需要「同一库位连扫两次」确认，此前只弹一条一闪而过的提示，
            现场很容易当成扫了没反应（2026-09-17 验收 ISSUE-014）。这里把待确认状态
            常驻显示，直到再扫一次或改扫推荐库位。
          */}
          {engine.context.deviationArmedCode ? (
            <div role="status" className="rounded-2xl border border-warning/30 bg-warning/10 px-4 py-3 text-xs text-warning-ink">
              <p className="font-semibold">与推荐库位不同，需要再扫一次确认</p>
              <p className="mt-1">
                已扫库位 <span className="font-mono font-bold [overflow-wrap:anywhere]">{engine.context.deviationArmedCode}</span>
                {engine.context.suggestedLocations?.[0]?.locationCode
                  ? <>，建议库位 <span className="font-mono font-bold [overflow-wrap:anywhere]">{engine.context.suggestedLocations[0].locationCode}</span></>
                  : null}
                。请再次扫描或输入同一库位以确认，也可改用建议库位的条码或编码。
              </p>
            </div>
          ) : null}

          {waitingList.length > 0 && (
            <PdaCard className="space-y-2">
              <p className="text-xs font-medium text-muted-foreground tabular-nums">待上架条码清单（{waitingList.length}）</p>
              <div className="divide-y divide-border/60">
                {waitingList.map(item => (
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
            </PdaCard>
          )}
        </div>
      </div>

      {canPutaway ? (
        <PdaBottomBar>
          {(flash ?? engine.flash) && (
            <PdaFlash flash={flash ?? engine.flash} inline />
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
      ) : (
        <div className="mx-auto w-full max-w-md px-4 pb-6">
          <p className="rounded-xl border border-border bg-muted/40 px-3 py-2 text-center text-xs text-muted-foreground">
            当前为同仓只读查看模式，具备上架权限的仓员可扫码上架。
          </p>
        </div>
      )}
    </div>
  )
}

export default function PdaPutawayPage() {
  const canPutaway = usePdaWriteAccess(PERMISSIONS.INBOUND_PUTAWAY_EXECUTE)
  const pageTitle = canPutaway ? '扫码上架' : '上架进度'
  const canReceive = usePdaWriteAccess(PERMISSIONS.INBOUND_RECEIVE_EXECUTE)
  const navigate = useNavigate()
  const { id } = useParams<{ id?: string }>()
  const taskId = id ? Number(id) : 0

  const { data: task, isLoading, isError, refetch } = useQuery({
    queryKey: ['pda-inbound-task', taskId],
    queryFn: () => getInboundTaskByIdApi(taskId),
    enabled: taskId > 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
  })

  if (!taskId) {
    return <PutawaySelectStep />
  }

  const recoveryNotice = <PdaInboundReceiptNotice taskId={taskId} operation="putaway" />
  if (isError || (!isLoading && !task)) {
    return <div className="min-h-screen bg-background">
      <PdaHeader title={pageTitle} onBack={() => navigate('/pda/putaway')} />{recoveryNotice}
      <PdaEmptyState title="加载失败" description="上架任务暂时无法读取，请检查网络后重试" actionText="重试" onAction={() => { void refetch() }} />
    </div>
  }

  if (isLoading || !task) {
    return (
      <div className="min-h-screen bg-background">
        <PdaHeader title={pageTitle} onBack={() => navigate('/pda/putaway')} />{recoveryNotice}
        <PdaLoading className="h-40 mt-8" />
      </div>
    )
  }

  if (task.status === 1) {
    return (
      <div className="min-h-screen bg-background">
        <PdaHeader title={pageTitle} onBack={() => navigate('/pda/putaway')} />{recoveryNotice}
        <PdaEmptyState
          icon={<Hourglass className="h-12 w-12 text-muted-foreground" />}
          title="尚未收货"
          description="这张收货单还没有开始收货，登记实收数量后即可上架。"
          actionText="返回上架列表"
          onAction={() => navigate('/pda/putaway')}
        />
      </div>
    )
  }

  if (!task.submittedAt) {
    return (
      <div className="min-h-screen bg-background">
        <PdaHeader title={pageTitle} onBack={() => navigate('/pda/putaway')} />{recoveryNotice}
        <PdaEmptyState
          icon={<ArrowUpFromLine className="h-12 w-12 text-muted-foreground" />}
          title="未提交"
          description="收货订单尚未提交，请先在 ERP 中提交。"
          actionText="返回上架列表"
          onAction={() => navigate('/pda/putaway')}
        />
      </div>
    )
  }

  if (task.status === 4 || task.status === 5) {
    return (
      <div className="min-h-screen bg-background">
        <PdaHeader title={pageTitle} onBack={() => navigate('/pda/putaway')} />{recoveryNotice}
        <PdaEmptyState
          icon={<CircleCheck className="h-12 w-12 text-muted-foreground" />}
          title={task.status === 5 ? '已取消' : '已完成'}
          description={task.status === 5 ? '该收货订单已取消，不能继续上架。' : '该订单上架已完成。'}
          actionText="返回上架列表"
          onAction={() => navigate('/pda/putaway')}
        />
      </div>
    )
  }

  if (task.status === 2 && (task.putawaySummary?.waitingContainers ?? 0) === 0) {
    return <div className="min-h-screen bg-background">
      <PdaHeader title={pageTitle} onBack={() => navigate('/pda/putaway')} />{recoveryNotice}
      <PdaEmptyState
        title="暂无待上架货物"
        description={canReceive ? '已收到的货已全部上架，仍可继续收货' : '已收到的货已全部上架，整单仍在收货中。'}
        actionText={canReceive ? '继续收货' : '查看收货进度'}
        onAction={() => navigate(`/pda/receive/${taskId}`)}
      />
    </div>
  }
  return <PutawayRunner key={taskId} taskId={taskId} task={task} />
}
