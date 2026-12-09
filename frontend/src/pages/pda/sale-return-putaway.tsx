import { useState, useCallback, useRef, useEffect, useMemo } from 'react'
import { MapPin } from 'lucide-react'
import { qty as formatQty } from '@/lib/format'
import { roundQuantity } from '@/lib/qtyStep'
import { useParams, useNavigate } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import PdaHeader, { PdaRefreshButton } from '@/components/pda/PdaHeader'
import PdaCard from '@/components/pda/PdaCard'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaScanner, { type PdaScanOutcome } from '@/components/pda/PdaScanner'
import PdaFlash from '@/components/pda/PdaFlash'
import PdaFlowSteps from '@/components/pda/PdaFlowSteps'
import { PdaTaskState } from '@/components/pda/PdaTaskState'
import { PdaLoading, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import { useCriticalPdaAction } from '@/hooks/useCriticalPdaAction'
import {
  getReturnTaskByIdApi,
  getReturnPutawayContainerApi,
  getReturnPutawayLocationApi,
  getReturnPutawaySuggestionApi,
  putawayReturnApi,
  type ReturnPutawaySuggestion,
} from '@/api/returns'
import {
  CONTAINER_STATUS_PENDING_PUTAWAY,
  RETURN_TASK_STATUS,
} from '@/constants/pdaDocumentStatus'
import PdaCriticalActionNotice from '@/components/pda/PdaCriticalActionNotice'
import { parseBarcode } from '@/utils/barcode'

const PUTAWAY_STEPS = [
  { id: 'container', label: '扫描库存条码' },
  { id: 'location', label: '扫描库位条码' },
] as const

export default function PdaSaleReturnPutawayPage() {
  const { id } = useParams<{ id: string }>()
  const taskId = Number(id)
  const nav = useNavigate()
  const { flash, ok, err, warn } = usePdaFeedback()
  const [step, setStep] = useState<'container' | 'location'>('container')
  const [containerId, setContainerId] = useState<number | null>(null)
  const [containerBarcode, setContainerBarcode] = useState('')
  const [suggestion, setSuggestion] = useState<ReturnPutawaySuggestion | null>(null)
  const [deviationArmedCode, setDeviationArmedCode] = useState<string | null>(null)
  const [scanning, setScanning] = useState(false)
  const scanInFlight = useRef(false)
  const scanGeneration = useRef(0)
  const taskLifetime = useMemo(() => ({ taskId, active: true }), [taskId])
  useEffect(() => {
    taskLifetime.active = true
    scanGeneration.current += 1
    scanInFlight.current = false
    setScanning(false)
    setStep('container')
    setContainerId(null)
    setContainerBarcode('')
    setSuggestion(null)
    setDeviationArmedCode(null)
    return () => { scanGeneration.current += 1; taskLifetime.active = false }
  }, [taskId, taskLifetime])

  const isOnline = useNetworkStatus() === 'online'
  const { data: task, isLoading, isFetching, isError, refetch } = useQuery({
    queryKey: ['pda-return-task', taskId],
    queryFn: () => getReturnTaskByIdApi(taskId),
    enabled: !!taskId,
    refetchInterval: isOnline ? 10_000 : false,
  })

  // 结果不确定时依照同一操作回执确认，不将扫码当作自动重放。
  const putawayAction = useCriticalPdaAction({
    action: `return.putaway.${taskId}`,
    requestAction: 'return.putaway',
    label: `退货上架 ${task?.taskNo || ''}`,
    onConfirmed: () => {
      if (!taskLifetime.active) return
      setStep('container')
      setContainerId(null)
      setContainerBarcode('')
      setSuggestion(null)
      setDeviationArmedCode(null)
      void refetch()
    },
    retryExecutor: (record, requestKey, config) => {
      const body = record.metadata?.requestBody as { containerId?: number; locationId?: number } | undefined
      if (!body?.containerId || !body.locationId || record.metadata?.taskId !== taskId) {
        throw new Error('原退货上架内容不完整，请核对后再重试')
      }
      return putawayReturnApi(taskId, { containerId: body.containerId, locationId: body.locationId }, requestKey, config).then(r => r!)
    },
  })

  const handleScan = useCallback(async (raw: string): Promise<PdaScanOutcome> => {
    if (scanInFlight.current || putawayAction.submitBlocked || !task) return 'ignored'
    if (task.status !== RETURN_TASK_STATUS.WAITING_PUTAWAY) { err('只有待上架状态可以执行上架'); return 'rejected' }
    const barcode = raw.trim()
    const parsed = parseBarcode(barcode)
    if (step === 'container') {
      if (parsed.type !== 'container') {
        err('请扫描待上架库存条码')
        return 'rejected'
      }
    } else if (!barcode || parsed.type === 'container' || parsed.type === 'box') {
      err('请扫描或输入库位条码/编码')
      return 'rejected'
    }
    scanInFlight.current = true
    setScanning(true)
    const generation = scanGeneration.current
    try {
      if (step === 'container') {
        const container = await getReturnPutawayContainerApi(taskId, barcode)
        if (generation !== scanGeneration.current) return 'ignored'
        if (!Number.isSafeInteger(container.containerId) || container.containerId <= 0 || container.taskId !== taskId || container.warehouseId !== task.warehouseId || container.status !== CONTAINER_STATUS_PENDING_PUTAWAY) {
          throw new Error('该条码不是本退货单的待上架库存条码')
        }
        setContainerId(container.containerId)
        setContainerBarcode(container.barcode)
        setDeviationArmedCode(null)
        setStep('location')
        let sug: ReturnPutawaySuggestion | null = null
        try {
          sug = await getReturnPutawaySuggestionApi(taskId, container.containerId)
        } catch { /* 推荐查询失败不阻断上架 */ }
        if (generation !== scanGeneration.current) return 'ignored'
        setSuggestion(sug)
        const primaryCode = sug?.suggestions?.[0]?.locationCode
        ok(primaryCode ? `已扫 ${container.barcode} · 推荐库位 ${primaryCode}` : `库存条码 ${container.barcode}`)
        return 'accepted'
      } else {
        if (containerId == null) throw new Error('请先扫描待上架库存条码')
        const location = await getReturnPutawayLocationApi(taskId, barcode)
        if (generation !== scanGeneration.current) return 'ignored'
        if (!Number.isSafeInteger(location.id) || location.id <= 0 || location.warehouseId !== task.warehouseId || location.status !== 1) {
          throw new Error('库位不可用或不在当前退货任务仓库')
        }
        const suggestedList = suggestion?.suggestions ?? []
        const isRecommended = suggestedList.length === 0
          || suggestedList.some(s => s.locationCode.toUpperCase() === location.code.toUpperCase())
        if (!isRecommended) {
          const primaryCode = suggestedList[0].locationCode
          if (deviationArmedCode?.toUpperCase() !== location.code.toUpperCase()) {
            setDeviationArmedCode(location.code)
            warn(`库位 ${location.code} 非推荐库位（推荐 ${primaryCode}），确认上架此位请再扫一次 ${location.code}`)
            return 'rejected'
          }
        }
        const requestBody = !isRecommended && suggestedList[0]?.locationCode
          ? { containerId, locationId: location.id, deviatedFromSuggestion: true, suggestedLocationCode: suggestedList[0].locationCode }
          : { containerId, locationId: location.id }
        const result = await putawayAction.run((requestKey, config) =>
          putawayReturnApi(taskId, requestBody, requestKey, config).then(r => r!),
          { taskId, containerId, containerBarcode, locationId: location.id, locationCode: location.code, requestBody },
        )
        if (generation !== scanGeneration.current) return 'ignored'
        if (result.kind === 'success') {
          ok(`上架成功 → ${location.code}`)
          return 'accepted'
        }
        return 'ignored'
      }
    } catch (error) {
      if (generation === scanGeneration.current) err(error instanceof Error ? error.message : '扫码上架失败，请重试')
      return 'rejected'
    } finally {
      if (generation === scanGeneration.current) {
        scanInFlight.current = false
        setScanning(false)
      }
    }
  }, [step, containerId, containerBarcode, suggestion, deviationArmedCode, ok, err, warn, putawayAction, taskId, task])

  const recoveryNotice = <PdaCriticalActionNotice {...putawayAction}
    onConfirm={() => void putawayAction.confirmPending()}
    onRetry={putawayAction.canRetry ? () => { void putawayAction.retryPending().catch(e => err(e instanceof Error ? e.message : '重试失败')) } : undefined}
    onClear={putawayAction.clearPending}
    onDismissError={putawayAction.clearError} />

  if (isError) return <div className="flex min-h-screen flex-col bg-background"><PdaHeader title="退货上架" onBack={() => nav('/pda/sale-return')} />{recoveryNotice}<div className="mx-auto w-full max-w-md p-4"><PdaQueryError onRetry={() => { void refetch() }} /></div></div>
  if (isLoading) return <div className="flex min-h-screen flex-col bg-background"><PdaHeader title="退货上架" onBack={() => nav('/pda/sale-return')} />{recoveryNotice}<PdaLoading className="h-40" /></div>
  if (!task) return (
    <PdaTaskState
      notice={recoveryNotice}
      title="任务不存在"
      description="未找到该退货任务，请返回退货列表重新选择。"
      actionText="返回退货列表"
      onAction={() => nav('/pda/sale-return')}
    />
  )

  const totals = (task.items ?? []).reduce((sum, item) => {
    const qualified = Math.max(0, roundQuantity(Number(item.checkedQty) - Number(item.rejectedQty)))
    return {
      expected: roundQuantity(sum.expected + Number(item.expectedQty)),
      qualified: roundQuantity(sum.qualified + qualified),
      putaway: roundQuantity(sum.putaway + Number(item.putawayQty)),
      rejected: roundQuantity(sum.rejected + Number(item.rejectedQty)),
      remaining: roundQuantity(sum.remaining + Math.max(0, roundQuantity(qualified - Number(item.putawayQty)))),
    }
  }, { expected: 0, qualified: 0, putaway: 0, rejected: 0, remaining: 0 })
  const putawayPct = totals.qualified > 0 ? Math.min(100, Math.round((totals.putaway / totals.qualified) * 100)) : 0
  const itemByProductId = new Map((task.items ?? []).map(item => [item.productId, item]))
  const pendingContainers = task.pendingPutawayContainers ?? []
  const scannedContainer = containerId != null
    ? pendingContainers.find(c => c.id === containerId) ?? null
    : null
  const scannedProductMeta = scannedContainer ? itemByProductId.get(scannedContainer.productId) : undefined

  if (task.status === RETURN_TASK_STATUS.COMPLETED) return (
    <PdaTaskState
      notice={recoveryNotice}
      title="退货入仓已完成"
      description={`已上架 ${formatQty(totals.putaway)} · 合格待上架 ${formatQty(totals.remaining)}；应收 ${formatQty(totals.expected)} · 拒收 ${formatQty(totals.rejected)}`}
      actionText="返回退货列表"
      onAction={() => nav('/pda/sale-return')}
    />
  )
  if (task.status !== RETURN_TASK_STATUS.WAITING_PUTAWAY) return (
    <PdaTaskState
      notice={recoveryNotice}
      title="退货上架"
      description="当前任务不在待上架状态，请先核对质检进度与任务状态。"
      actionText="返回退货列表"
      onAction={() => nav('/pda/sale-return')}
    />
  )

  return (
    <div className="flex min-h-screen flex-col bg-background">
      <PdaHeader
        title="退货上架"
        subtitle={task.taskNo}
        onBack={() => nav('/pda/sale-return')}
        right={<PdaRefreshButton loading={isFetching} onRefresh={() => { void refetch() }} />}
      />
      <PdaFlash flash={flash} />

      <div className="w-full border-b border-border bg-muted/40">
        <div className="mx-auto flex max-w-md flex-wrap items-center justify-between gap-2 px-4 py-2 text-xs">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {task.warehouseName && (
              <span className="rounded-md bg-primary/10 px-2 py-0.5 font-semibold text-primary">
                {task.warehouseName}
              </span>
            )}
            <span className="font-medium text-foreground [overflow-wrap:anywhere]">
              {task.partyName || task.returnNo}
            </span>
          </div>
          <span className="shrink-0 font-medium tabular-nums text-muted-foreground">
            已上 {formatQty(totals.putaway)} / {formatQty(totals.qualified)}
          </span>
        </div>
      </div>

      <PdaFlowSteps steps={PUTAWAY_STEPS} currentId={step} />

      <div className="flex-1 overflow-y-auto px-4 py-3.5 max-w-md mx-auto w-full space-y-3">
        {recoveryNotice}

        {containerBarcode && (
          <div className="rounded-2xl border border-primary/40 bg-primary/5 px-4 py-3">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex items-center gap-1.5 text-xs font-medium text-primary">
                  <MapPin className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>已扫库存条码 · 请扫目标库位</span>
                </div>
                <p className="font-mono text-xl font-bold leading-tight text-primary [overflow-wrap:anywhere]">
                  {containerBarcode}
                </p>
                {scannedContainer && (
                  <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                    {scannedContainer.productName} · {formatQty(scannedContainer.qty)} {scannedProductMeta?.unit || ''}
                  </p>
                )}
              </div>
              {step === 'location' && (
                <button
                  type="button"
                  disabled={scanning || putawayAction.phase === 'submitting' || putawayAction.confirming || Boolean(putawayAction.pendingRecord)}
                  onClick={() => {
                    setContainerId(null)
                    setContainerBarcode('')
                    setSuggestion(null)
                    setDeviationArmedCode(null)
                    setStep('container')
                  }}
                  className="inline-flex min-h-11 shrink-0 items-center rounded-xl border border-primary/30 bg-background px-3 text-xs font-medium text-primary disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  取消重扫
                </button>
              )}
            </div>
          </div>
        )}

        {step === 'location' && Array.isArray(suggestion?.suggestions) && suggestion.suggestions.length > 0 && (
          <PdaCard active className="space-y-2">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="inline-flex items-center gap-1.5 font-medium text-muted-foreground">
                <MapPin className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
                <span>推荐目标库位</span>
              </span>
              <span className="rounded-md bg-primary/10 px-2 py-0.5 font-medium text-primary">
                {suggestion.strategy === 'same_product' ? '同品聚集' : '推荐空库位'}
              </span>
            </div>
            <p className="font-mono text-2xl font-black text-primary [overflow-wrap:anywhere]">
              {suggestion.suggestions[0].locationCode}
            </p>
            {suggestion.suggestions.length > 1 && (
              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                <span className="text-muted-foreground">备选：</span>
                {suggestion.suggestions.slice(1).map(s => (
                  <span key={s.locationId} className="rounded-md bg-muted px-2 py-0.5 font-mono text-foreground">
                    {s.locationCode}
                  </span>
                ))}
              </div>
            )}
            {deviationArmedCode && (
              <p role="alert" className="rounded-xl border border-warning/40 bg-warning/10 px-3 py-2 text-xs font-medium text-warning-ink">
                库位 {deviationArmedCode} 非推荐库位，再扫一次 {deviationArmedCode} 确认偏离上架。
              </p>
            )}
          </PdaCard>
        )}

        {/* 上架进度摘要卡 */}
        <PdaCard padding="sm" className="space-y-2.5">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="font-semibold text-foreground">上架进度</span>
            <span className="font-semibold tabular-nums text-primary">{putawayPct}%</span>
          </div>
          <div className="h-1.5 rounded-full bg-muted">
            <div
              className={`h-1.5 rounded-full transition-all motion-reduce:transition-none ${putawayPct >= 100 ? 'bg-success' : 'bg-primary'}`}
              style={{ width: `${putawayPct}%` }}
            />
          </div>
          <div className="grid grid-cols-4 gap-2 pt-0.5 text-center tabular-nums">
            <div className="rounded-xl bg-primary/10 py-1.5 px-1">
              <p className="text-xs text-primary/80">待上架</p>
              <p className="mt-0.5 text-sm font-bold text-primary">{formatQty(totals.remaining)}</p>
            </div>
            <div className="rounded-xl bg-success/10 py-1.5 px-1">
              <p className="text-xs text-success-ink/80">已上架</p>
              <p className="mt-0.5 text-sm font-bold text-success-ink">{formatQty(totals.putaway)}</p>
            </div>
            <div className="rounded-xl bg-muted/60 py-1.5 px-1">
              <p className="text-xs text-muted-foreground">应收</p>
              <p className="mt-0.5 text-sm font-bold text-foreground">{formatQty(totals.expected)}</p>
            </div>
            <div className={`rounded-xl py-1.5 px-1 ${totals.rejected > 0 ? 'bg-warning/10' : 'bg-muted/60'}`}>
              <p className={`text-xs ${totals.rejected > 0 ? 'text-warning-ink/80' : 'text-muted-foreground'}`}>拒收</p>
              <p className={`mt-0.5 text-sm font-bold ${totals.rejected > 0 ? 'text-warning-ink' : 'text-muted-foreground'}`}>{formatQty(totals.rejected)}</p>
            </div>
          </div>
        </PdaCard>

        {pendingContainers.length > 0 && (
          <section aria-label="待上架库存条码" className="space-y-2">
            <div className="flex items-center justify-between px-1 text-xs">
              <span className="font-semibold text-muted-foreground">待上架库存条码</span>
              <span className="tabular-nums text-muted-foreground">{pendingContainers.length} 个待扫</span>
            </div>
            <div className="space-y-2">
              {pendingContainers.map(container => {
                const itemMeta = itemByProductId.get(container.productId)
                const isSelected = containerId === container.id
                const subtitleParts = [itemMeta?.productCode, itemMeta?.spec, itemMeta?.color].filter(Boolean)
                return (
                  <PdaCard key={container.id} padding="sm" active={isSelected}>
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono text-base font-bold text-foreground [overflow-wrap:anywhere]">
                            {container.barcode}
                          </span>
                          {isSelected && (
                            <span className="rounded-md bg-primary/10 px-1.5 py-0.5 text-xs font-medium text-primary">
                              当前已扫
                            </span>
                          )}
                        </div>
                        <p className="text-sm font-medium text-foreground/90 [overflow-wrap:anywhere]">
                          {container.productName}
                        </p>
                        {subtitleParts.length > 0 && (
                          <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                            {subtitleParts.join(' · ')}
                          </p>
                        )}
                      </div>
                      <div className="shrink-0 rounded-xl bg-primary/10 px-2.5 py-1.5 text-center tabular-nums">
                        <p className="text-xs text-primary/80">待上架</p>
                        <p className="text-base font-black leading-tight text-primary">
                          {formatQty(container.qty)}
                          {itemMeta?.unit && <span className="ml-0.5 text-xs font-semibold">{itemMeta.unit}</span>}
                        </p>
                      </div>
                    </div>
                  </PdaCard>
                )
              })}
            </div>
          </section>
        )}
      </div>

      <PdaBottomBar>
        <PdaScanner
          onScan={handleScan}
          allowIntentionalRepeat={step === 'location' && Boolean(deviationArmedCode)}
          disabled={scanning || putawayAction.submitBlocked || task.status !== RETURN_TASK_STATUS.WAITING_PUTAWAY}
          placeholder={step === 'container' ? '扫描库存条码…' : '扫描库位条码或输入库位编码…'}
        />
      </PdaBottomBar>
    </div>
  )
}
