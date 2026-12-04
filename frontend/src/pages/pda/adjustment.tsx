import PdaOverviewText from '@/components/pda/PdaOverviewText'
import PdaProductIdentity from '@/components/pda/PdaProductIdentity'
import PdaHandoffSummary from '@/components/pda/PdaHandoffSummary'
/**
 * PDA 改单确认 — 销售单执行期改单，减量命中已拣/已打包实物时需要仓库物理确认
 * 路由：/pda/adjustments（任务池列表）、/pda/adjustments/:id（逐项扫码确认，:id 为改单记录ID）
 *
 * 镜像"拣货退回"（cancel-return.tsx）的逐容器扫码归还 + 逐箱扫码拆箱确认结构：
 * 箱子在改单发起时已由系统作废（决策已在ERP侧做完），这里只是procedural确认物理已拆箱；
 * 容器归还需要额外扫目标库位条码，确认放回后才真正解锁容器、降低已拣数量。
 */
import { useState } from 'react'
import {PencilLine, CircleCheck, Loader2} from 'lucide-react'
import { useNavigate, useParams } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import {
  confirmAdjustmentPackageVoidApi, confirmAdjustmentContainerReturnApi,
  type AdjustmentPackageVoid, type AdjustmentContainerReturn,
} from '@/api/warehouse-tasks'
import { getLocationByCodeApi } from '@/api/locations'
import PdaHeader, { PdaRefreshButton } from '@/components/pda/PdaHeader'
import PdaCard from '@/components/pda/PdaCard'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaScanner, { type PdaScanOutcome } from '@/components/pda/PdaScanner'
import PdaFlash from '@/components/pda/PdaFlash'
import { PdaEmptyCard, PdaLoading, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { useCriticalPdaAction } from '@/hooks/useCriticalPdaAction'
import { usePdaPendingAdjustments, usePdaAdjustmentDetail } from '@/hooks/usePdaAdjustment'
import PdaCriticalActionNotice from '@/components/pda/PdaCriticalActionNotice'
import { formatPdaErrorMessage } from '@/utils/displayFormatters'
import { parseBarcode } from '@/utils/barcode'

// ── 列表：待处理的改单确认任务池 ──────────────────────────────────────────────
function AdjustmentListPage() {
  const navigate = useNavigate()
  const { data, isLoading, isFetching, isError, refetch } = usePdaPendingAdjustments()
  const tasks = data ?? []
  const checkingEmpty = isLoading || (isFetching && !tasks.length)

  return (
    <div className="min-h-screen bg-background">
      <PdaHeader title="改单确认" subtitle="拆箱 / 归还库位确认" onBack={() => navigate('/pda')}
        right={<PdaRefreshButton onRefresh={() => refetch()} />} />
      <div className="max-w-md mx-auto px-4 py-5 space-y-4">
        {!checkingEmpty && !isError && <p className="text-xs text-muted-foreground">{tasks.length} 个任务待处理</p>}
        {checkingEmpty && <PdaLoading className="h-32" />}
        {isError && <PdaQueryError onRetry={() => { void refetch() }} />}
        {!checkingEmpty && !isError && tasks.length === 0 && (
          <PdaEmptyCard icon={<PencilLine className="h-12 w-12 text-muted-foreground" />} title="暂无待确认改单" description="没有因订单修改而需要归还/拆箱的任务" />
        )}
        {!isError && tasks.map(t => (
          <PdaCard key={t.adjustmentId} className="w-full" onClick={() => navigate(`/pda/adjustments/${t.adjustmentId}`)}>
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="font-mono font-semibold text-foreground whitespace-normal [overflow-wrap:anywhere]">{t.taskNo}</p>
                <PdaOverviewText>{t.customerName ?? '未知客户'}</PdaOverviewText>
                <p className="text-sm text-muted-foreground mt-0.5">{t.warehouseName}</p>
              </div>
              <SoftStatusLabel
                tone="warning"
                className="shrink-0 tabular-nums"
                label={`待归还 ${t.containerReturnsRemaining}${t.packageVoidsRemaining > 0 ? ` · 待拆箱 ${t.packageVoidsRemaining}` : ''}`}
              />
            </div>
          </PdaCard>
        ))}
      </div>
    </div>
  )
}

// ── 详情：逐箱拆箱确认 + 逐容器扫码归还 ────────────────────────────────────────
type Step = 'scan' | 'scan-location'

type PendingAdjustmentReturn = AdjustmentContainerReturn & {
  productName: string
  productCode: string
}

function AdjustmentDetailPage({ adjustmentId }: { adjustmentId: number }) {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const [step, setStep] = useState<Step>('scan')
  const [target, setTarget] = useState<PendingAdjustmentReturn | null>(null)
  const [scanning, setScanning] = useState(false)
  const { flash, ok, err, warn } = usePdaFeedback()

  const { data: detail, isLoading, isError, refetch } = usePdaAdjustmentDetail(adjustmentId)

  const pendingReturns: PendingAdjustmentReturn[] = (detail?.items ?? []).flatMap(i =>
    i.containerReturns
      .filter(r => r.status === 1)
      .map(r => ({ ...r, productCode: i.productCode, productName: i.productName })),
  )
  const pendingVoids = (detail?.items ?? []).flatMap(i => i.packageVoids.filter(v => v.status === 1))

  const returnAction = useCriticalPdaAction<{ finalized: boolean }>({
    action: `warehouse.adjustment-return.${adjustmentId}`,
    label: '改单归还扫码',
    retryExecutor: (record, key, config) => {
      const body = record.metadata?.requestBody as {returnId?: number; locationId?: number; adjustmentId?: number} | undefined
      if (body?.adjustmentId !== adjustmentId || !body.returnId || body.returnId !== record.metadata?.returnId || !body.locationId) throw Error('原归还位置不完整，请只查询原结果')
      return confirmAdjustmentContainerReturnApi(body.returnId, body.locationId, key, config)
    },
    onConfirmed: async () => {
      await qc.invalidateQueries({ queryKey: ['pda-adjustment-detail', adjustmentId] })
      await qc.invalidateQueries({ queryKey: ['pda-adjustments-pending'] })
    },
  })

  const voidAction = useCriticalPdaAction<{ finalized: boolean }>({
    action: `warehouse.adjustment-void.${adjustmentId}`,
    label: '改单拆箱确认',
    retryExecutor: (record, key, config) => {
      const body = record.metadata?.requestBody as {voidId?: number; adjustmentId?: number} | undefined
      if (body?.adjustmentId !== adjustmentId || !body.voidId || body.voidId !== record.metadata?.voidId) throw Error('原拆箱明细不完整，请只查询原结果')
      return confirmAdjustmentPackageVoidApi(body.voidId, key, config)
    },
    onConfirmed: async () => {
      await qc.invalidateQueries({ queryKey: ['pda-adjustment-detail', adjustmentId] })
      await qc.invalidateQueries({ queryKey: ['pda-adjustments-pending'] })
    },
  })

  async function handleVoidScan(found: AdjustmentPackageVoid): Promise<PdaScanOutcome> {
    if (voidAction.submitBlocked) { err(voidAction.blockedReason || '当前不可提交'); return 'rejected' }
    setScanning(true)
    try {
      const submitted = await voidAction.run(
        (requestKey, config) => confirmAdjustmentPackageVoidApi(found.id, requestKey, config),
        { voidId: found.id, requestBody: { adjustmentId, voidId: found.id } },
      )
      if (submitted.kind === 'pending') {
        warn('网络中断，拆箱确认结果待确认。请先确认结果，再决定是否重扫。')
        return 'accepted'
      }
      if (submitted.data.finalized) {
        ok(`✓ 已确认拆箱 ${found.barcode}，该笔改单已全部处理完成`)
        await qc.invalidateQueries({ queryKey: ['pda-adjustments-pending'] })
        navigate('/pda/adjustments')
        return 'accepted'
      }
      ok(`✓ 已确认拆箱 ${found.barcode}`)
      await refetch()
      return 'accepted'
    } catch (error: unknown) {
      err(formatPdaErrorMessage((error as { message?: string })?.message, '拆箱确认失败，请重试'))
      return 'rejected'
    } finally {
      setScanning(false)
    }
  }

  async function handleScan(raw: string): Promise<PdaScanOutcome> {
    const code = raw.trim()
    if (!code || !detail) return 'ignored'
    if (parseBarcode(code).type === 'box') {
      const found = pendingVoids.find(v => v.barcode.toUpperCase() === code.toUpperCase())
      if (!found) { err('该箱子不属于本次改单的待拆箱清单，请确认条码'); return 'rejected' }
      return handleVoidScan(found)
    }
    const found = pendingReturns.find(r => r.barcode.toUpperCase() === code.toUpperCase())
    if (!found) { err('该条码不属于本次改单的待归还清单'); return 'rejected' }
    setTarget(found)
    setStep('scan-location')
    return 'accepted'
  }

  async function handleLocationScan(raw: string): Promise<PdaScanOutcome> {
    const code = raw.trim()
    if (!code || !target) return 'ignored'
    if (returnAction.submitBlocked) { err(returnAction.blockedReason || '当前不可提交'); return 'rejected' }
    setScanning(true)
    try {
      const loc = await getLocationByCodeApi(code)
      if (!loc) { err('库位不对，请重扫'); return 'rejected' }
      const submitted = await returnAction.run(
        (requestKey, config) => confirmAdjustmentContainerReturnApi(target.id, loc.id, requestKey, config),
        { returnId: target.id, requestBody: { adjustmentId, returnId: target.id, locationId: loc.id } },
      )
      if (submitted.kind === 'pending') {
        warn('网络中断，归还结果待确认。请先确认结果，再决定是否重扫。')
        setStep('scan')
        setTarget(null)
        return 'accepted'
      }
      if (submitted.data.finalized) {
        ok(`✓ 已归还到 ${loc.code}，该笔改单已全部处理完成`)
        setStep('scan')
        setTarget(null)
        await qc.invalidateQueries({ queryKey: ['pda-adjustments-pending'] })
        navigate('/pda/adjustments')
        return 'accepted'
      }
      ok(`✓ 已归还到 ${loc.code}`)
      setStep('scan')
      setTarget(null)
      await refetch()
      return 'accepted'
    } catch (error: unknown) {
      err(formatPdaErrorMessage((error as { message?: string })?.message, '归还失败，请重试'))
      return 'rejected'
    } finally {
      setScanning(false)
    }
  }

  function handleScannerInput(code: string): Promise<PdaScanOutcome> {
    if (step === 'scan-location') return handleLocationScan(code)
    return handleScan(code)
  }

  const recoveryNotice = (
    <>
      <PdaCriticalActionNotice
        blockedReason={returnAction.blockedReason}
        pendingRecord={returnAction.pendingRecord}
        confirming={returnAction.confirming}
        phase={returnAction.phase}
        phaseMessage={returnAction.phaseMessage}
        lastErrorMessage={returnAction.lastErrorMessage}
        onConfirm={() => {
          void returnAction.confirmPending().then((status) => {
            if (!status) return
            if (status.status === 'pending') warn(formatPdaErrorMessage(status.message, '系统还未确认结果，请稍后再查'))
            if (status.status === 'state_unconfirmed') warn(formatPdaErrorMessage(status.message, '归还状态还未确认，请稍后再查'))
            if (status.status === 'not_found') warn(formatPdaErrorMessage(status.message, '未找到上次归还记录；请先刷新确认是否已落账，再决定是否重扫'))
            if (status.status === 'failed') err(formatPdaErrorMessage(status.message, '归还失败，请刷新后重试'))
          })
        }}
        onRetry={returnAction.canRetry ? () => { void returnAction.retryPending().catch(e => err(e.message)) } : undefined}
          onClear={() => returnAction.clearPending()}
        onDismissError={() => returnAction.clearError()}
      />
      <PdaCriticalActionNotice
        blockedReason={voidAction.blockedReason && voidAction.blockedReason !== returnAction.blockedReason ? voidAction.blockedReason : null}
        pendingRecord={voidAction.pendingRecord}
        confirming={voidAction.confirming}
        phase={voidAction.phase}
        phaseMessage={voidAction.phaseMessage}
        lastErrorMessage={voidAction.lastErrorMessage}
        onConfirm={() => {
          void voidAction.confirmPending().then((status) => {
            if (!status) return
            if (status.status === 'pending') warn(formatPdaErrorMessage(status.message, '系统还未确认结果，请稍后再查'))
            if (status.status === 'state_unconfirmed') warn(formatPdaErrorMessage(status.message, '拆箱确认状态还未确认，请稍后再查'))
            if (status.status === 'not_found') warn(formatPdaErrorMessage(status.message, '未找到上次拆箱确认记录；请先刷新确认是否已落账，再决定是否重扫'))
            if (status.status === 'failed') err(formatPdaErrorMessage(status.message, '拆箱确认失败，请刷新后重试'))
          })
        }}
        onRetry={voidAction.canRetry ? () => { void voidAction.retryPending().catch(e => err(e.message)) } : undefined}
          onClear={() => voidAction.clearPending()}
        onDismissError={() => voidAction.clearError()}
      />
    </>
  )

  if (isError || (!isLoading && !detail)) {
    return <div className="min-h-screen bg-background">
      <PdaHeader title="改单确认" onBack={() => navigate('/pda/adjustments')} />
      <div className="max-w-md mx-auto px-4 pt-6">{recoveryNotice}<PdaQueryError onRetry={() => { void refetch() }} /></div>
    </div>
  }

  if (isLoading || !detail) {
    return (
      <div className="min-h-screen bg-background">
        <PdaHeader title="改单确认" onBack={() => navigate('/pda/adjustments')} />
        {recoveryNotice}
        <PdaLoading className="h-40 mt-8" />
      </div>
    )
  }

  return (
    <div className="flex min-h-screen flex-col bg-background">
      <PdaHeader title="改单确认" subtitle={detail.taskNo}
        backLabel="← 改单确认" onBack={() => navigate('/pda/adjustments')}
        right={<PdaRefreshButton onRefresh={() => refetch()} />} />

      <div className="max-w-md mx-auto flex-1 px-4 pb-8 space-y-4 py-4 w-full">
        <PdaFlash flash={flash} />
        <PdaHandoffSummary handoff={detail.handoff} confirmations={detail.items.flatMap(i => [
          ...i.packageVoids.filter(v => v.status === 2).map(v => ({id:`void-${v.id}`,kind:'package_void' as const,barcode:v.barcode,qty:null,confirmedBy:v.confirmedBy || null,confirmedAt:v.confirmedAt || null})),
          ...i.containerReturns.filter(r => r.status === 2).map(r => ({id:`return-${r.id}`,kind:'container_return' as const,barcode:r.barcode,qty:r.qty,confirmedBy:r.confirmedBy || null,confirmedAt:r.confirmedAt || null})),
        ])}>
          <ul className="space-y-1">{detail.items.map(i => <li key={i.id} className="whitespace-normal break-words">{i.productCode} {i.productName} · 原应发 {i.oldRequiredQty.toFixed(2)} → 本次应发 {i.newRequiredQty.toFixed(2)}</li>)}</ul>
        </PdaHandoffSummary>
        {recoveryNotice}

        <div className={`rounded-2xl border-2 px-4 py-3 text-center transition-all motion-reduce:transition-none ${
          scanning ? 'border-warning/30 bg-warning/10' :
          step === 'scan' ? 'border-primary/30 bg-primary/5' : 'border-success/30 bg-success/10'
        }`}>
          <p className="text-sm font-semibold text-foreground">
            {scanning ? <span className="inline-flex items-center gap-1"><Loader2 className="h-3.5 w-3.5 motion-safe:animate-spin" />处理中…</span> :
             step === 'scan' ? '扫描待拆箱的箱子条码，或待归还的库存条码' :
             target?.suggestedLocationCode
               ? `扫描原库位条码确认放回：${target.suggestedLocationCode}`
               : '原库位缺失，请扫描本仓可用库位条码确认放回'}
          </p>
        </div>

        {target && step === 'scan-location' && (
          <PdaCard>
            <div className="space-y-2 text-sm">
              <p className="text-xs text-muted-foreground">
                {target.suggestedLocationCode
                  ? '必须放回原库位，系统仅接受下方指定库位的条码'
                  : '原库位记录缺失，请扫描本仓任意可用库位条码放回'}
              </p>
              <div className="rounded-xl bg-primary/5 border border-primary/20 p-4 text-center">
                <p className="font-mono text-3xl font-black text-primary tracking-widest [overflow-wrap:anywhere]">{target.suggestedLocationCode ?? '本仓可用库位'}</p>
                <p className="text-xs text-muted-foreground mt-1">{target.suggestedLocationCode ? '请放回此库位' : '扫描目标库位条码确认'}</p>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="min-w-0">
                  <p className="text-xs text-muted-foreground">商品 / 条码</p>
                  <p className="font-semibold text-foreground min-w-0 whitespace-normal [overflow-wrap:anywhere]">{target.productName}</p>
                  <p className="font-mono text-xs text-muted-foreground min-w-0 whitespace-normal [overflow-wrap:anywhere]">{target.productCode} · {target.barcode}</p>
                </div>
                <div className="min-w-0"><p className="text-xs text-muted-foreground">数量</p><p className="font-bold tabular-nums text-primary">{target.qty}</p></div>
              </div>
              <button type="button" className="min-h-11 rounded-md px-2 text-xs text-muted-foreground hover:text-foreground disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                disabled={scanning || returnAction.submitBlocked || voidAction.submitBlocked}
                onClick={() => { setStep('scan'); setTarget(null) }}
              >← 取消，重新扫描</button>
            </div>
          </PdaCard>
        )}

        <div>
          <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-2">待归还库存条码（{pendingReturns.length}）</p>
          {pendingReturns.length === 0 && pendingVoids.length === 0 && (
            <PdaEmptyCard icon={<CircleCheck className="h-12 w-12 text-success-ink" />} title="已全部处理完成" description="系统将自动应用本次改单" />
          )}
          <div className="space-y-2">
            {pendingReturns.map(r => (
              <div key={r.id} className="rounded-xl border border-border bg-card p-3 flex items-center justify-between gap-2">
                <div className="min-w-0 flex-1 space-y-0.5">
                  {(r.productCode || r.productName) && (
                    <PdaProductIdentity code={r.productCode} name={r.productName} view="detail" />
                  )}
                  <p className="font-mono text-xs text-muted-foreground min-w-0 whitespace-normal [overflow-wrap:anywhere]">
                    {r.barcode}
                    {r.suggestedLocationCode ? ` · 原库位 ${r.suggestedLocationCode}` : ' · 原库位缺失'}
                  </p>
                </div>
                <p className="text-sm font-bold tabular-nums text-primary shrink-0">{r.qty}</p>
              </div>
            ))}
          </div>
        </div>

        {pendingVoids.length > 0 && (
          <div>
            <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-2">待拆箱箱子（{pendingVoids.length}）</p>
            <p className="text-xs text-muted-foreground mb-2">这些箱子因改单被作废，需要人工拆箱后扫描箱子条码确认处理</p>
            <div className="space-y-2">
              {pendingVoids.map(v => (
                <div key={v.id} className="rounded-xl border border-border bg-card p-3">
                  <div className="flex items-center justify-between gap-2">
                    <p className="font-mono text-xs font-semibold text-foreground min-w-0 [overflow-wrap:anywhere]">{v.barcode}</p>
                    <span className="text-xs text-muted-foreground shrink-0">{v.otherProductsSnapshot.length > 0 ? `另有 ${v.otherProductsSnapshot.length} 种商品需重新装箱` : ''}</span>
                  </div>
                  {v.otherProductsSnapshot.length > 0 && (
                    <p className="text-xs text-muted-foreground min-w-0 whitespace-normal [overflow-wrap:anywhere] mt-1">
                      {v.otherProductsSnapshot.map(i => `${i.productName}×${i.qty}`).join('、')}
                    </p>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
      <PdaBottomBar>
        <PdaScanner
          onScan={handleScannerInput}
          placeholder={step === 'scan-location' ? `扫描原库位条码确认放回：${target?.suggestedLocationCode ?? ''}` : '扫描待拆箱箱子条码或待归还库存条码'}
          busy={scanning}
          disabled={scanning || returnAction.submitBlocked || voidAction.submitBlocked}
          onDuplicate={() => err('重复扫码，请稍候')}
        />
      </PdaBottomBar>
    </div>
  )
}

export default function PdaAdjustmentPage() {
  const { id } = useParams<{ id?: string }>()
  const adjustmentId = id ? Number(id) : 0
  if (!adjustmentId) return <AdjustmentListPage />
  return <AdjustmentDetailPage key={adjustmentId} adjustmentId={adjustmentId} />
}
