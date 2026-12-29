import { progressPercent } from '@/lib/progressPercent'
import PdaOverviewText from '@/components/pda/PdaOverviewText'
import PdaReturnContainerInfo, { PdaReturnQuantity } from '@/components/pda/PdaReturnContainerInfo'
/**
 * PDA 改单确认 — 销售单执行期改单，减量命中已拣/已打包实物时需要仓库物理确认
 * 路由：/pda/adjustments（任务池列表）、/pda/adjustments/:id（逐项扫码确认，:id 为改单记录ID）
 *
 * 镜像"拣货退回"（cancel-return.tsx）的逐容器扫码归还 + 逐箱扫码拆箱确认结构：
 * 箱子在改单发起时已由系统作废（决策已在ERP侧做完），这里只是procedural确认物理已拆箱；
 * 容器归还需要额外扫目标库位条码，确认放回后才真正解锁容器、降低已拣数量。
 */
import { useRef, useState } from 'react'
import { PencilLine, CircleCheck, Check, X, MapPin } from 'lucide-react'
import { useNavigate, useParams } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import {
  confirmAdjustmentPackageVoidApi, confirmAdjustmentContainerReturnApi,
  reportAdjustmentInterceptApi,
  type AdjustmentPackageVoid, type AdjustmentContainerReturn,
} from '@/api/warehouse-tasks'
import type { SaleAdjustmentRequest } from '@/api/sale'
import { getLocationByCodeApi } from '@/api/locations'
import PdaHeader, { PdaRefreshButton } from '@/components/pda/PdaHeader'
import PdaCard from '@/components/pda/PdaCard'
import PdaFlowSteps from '@/components/pda/PdaFlowSteps'
import PdaTaskListCard from '@/components/pda/PdaTaskListCard'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaScanner, { type PdaScanOutcome } from '@/components/pda/PdaScanner'
import PdaFlash from '@/components/pda/PdaFlash'
import PdaManualPrintButton from '@/components/pda/PdaManualPrintButton'
import PdaDialog from '@/components/pda/PdaDialog'
import { PdaEmptyCard, PdaListSkeleton, PdaLoading, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { usePdaWriteAccess } from '@/hooks/usePdaWriteAccess'
import { useCriticalPdaAction } from '@/hooks/useCriticalPdaAction'
import { usePdaPendingAdjustments, usePdaPendingAdjustmentRequests, usePdaAdjustmentDetail } from '@/hooks/usePdaAdjustment'
import { PERMISSIONS } from '@/lib/permission-codes'
import { createRequestKey } from '@/lib/requestKey'
import { WT_STATUS_NAME } from '@/generated/status'
import PdaCriticalActionNotice from '@/components/pda/PdaCriticalActionNotice'
import { formatPdaActionError, formatPdaErrorMessage } from '@/utils/displayFormatters'
import { parseBarcode } from '@/utils/barcode'

const REJECT_QUICK_REASONS = ['已打包封箱不便拆箱', '已装车即将发走', '实物数量核对不符']

// ── 列表：待审批改单申请 + 待拆箱/归还任务池 ───────────────────────────────────
function AdjustmentListPage() {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const { flash, ok, err } = usePdaFeedback()
  const canAdjust = usePdaWriteAccess(PERMISSIONS.WAREHOUSE_TASK_ADJUST)

  const reqQuery = usePdaPendingAdjustmentRequests()
  const { data, isLoading, isFetching, isError, refetch } = usePdaPendingAdjustments()
  const requests = reqQuery.data ?? []
  const tasks = data ?? []
  const loadingAll = (isLoading || reqQuery.isLoading) || ((isFetching || reqQuery.isFetching) && !tasks.length && !requests.length)
  const allError = isError && reqQuery.isError
  const partialError = (isError || reqQuery.isError) && !allError
  const failedSourceLabel = reqQuery.isError ? '待核查截停申请' : '待拆箱/归还任务'

  const [interceptOkTarget, setInterceptOkTarget] = useState<SaleAdjustmentRequest | null>(null)
  const [interceptBlockedTarget, setInterceptBlockedTarget] = useState<SaleAdjustmentRequest | null>(null)
  const [blockedRemark, setBlockedRemark] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const actionKeyRef = useRef(createRequestKey('pda-adr'))

  async function refreshAll() {
    await Promise.all([
      refetch(),
      reqQuery.refetch(),
      qc.invalidateQueries({ queryKey: ['pda-todo-counts'] }),
      qc.invalidateQueries({ queryKey: ['pda-my-tasks'] }),
      qc.invalidateQueries({ queryKey: ['pda-check-tasks'] }),
      qc.invalidateQueries({ queryKey: ['pda-pack-tasks'] }),
    ])
  }

  async function handleConfirmInterceptable() {
    if (!interceptOkTarget || submitting) return
    setSubmitting(true)
    try {
      const res = await reportAdjustmentInterceptApi(
        interceptOkTarget.id,
        { interceptable: true },
        actionKeyRef.current,
      )
      actionKeyRef.current = createRequestKey('pda-adr')
      setInterceptOkTarget(null)
      await refreshAll()
      ok(`已回报 ${res.requestNo} 现场可截停，等待 ERP 确认生效改单`)
    } catch (e: unknown) {
      setInterceptOkTarget(null)
      err(formatPdaActionError(e, '回报可截停失败，请核对任务状态后重试'))
    } finally {
      setSubmitting(false)
    }
  }

  async function handleConfirmNotInterceptable() {
    if (!interceptBlockedTarget || submitting) return
    const remark = blockedRemark.trim()
    if (!remark) {
      err('请填写现场无法截停的原因')
      return
    }
    setSubmitting(true)
    try {
      const res = await reportAdjustmentInterceptApi(
        interceptBlockedTarget.id,
        { interceptable: false, remark },
        actionKeyRef.current,
      )
      actionKeyRef.current = createRequestKey('pda-adr')
      setInterceptBlockedTarget(null)
      setBlockedRemark('')
      await refreshAll()
      ok(`已回报 ${res.requestNo} 无法截停，等待 ERP 终止改单`)
    } catch (e: unknown) {
      setInterceptBlockedTarget(null)
      err(formatPdaActionError(e, '回报无法截停失败，请稍后重试'))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="min-h-screen bg-background">
      <PdaHeader title="改单截停" onBack={() => navigate('/pda')}
        right={<PdaRefreshButton loading={isFetching || reqQuery.isFetching} onRefresh={() => refreshAll()} />} />
      <PdaFlash flash={flash} />
      <div className="max-w-md mx-auto px-4 py-4 pb-[max(1.5rem,var(--pda-padding-bottom,0px))] space-y-3">
        {!loadingAll && !allError && (requests.length > 0 || tasks.length > 0) && (
          <p className="text-xs text-muted-foreground tabular-nums">
            待核查截停 {reqQuery.isError ? '加载失败' : `${requests.length} 笔`} · 待拆箱/归还 {isError ? '加载失败' : `${tasks.length} 笔`}
          </p>
        )}
        {loadingAll && <PdaListSkeleton />}
        {allError && <PdaQueryError onRetry={() => void refreshAll()} />}
        {!loadingAll && partialError && (
          <div role="alert" className="rounded-2xl border border-destructive/35 bg-destructive/10 px-3.5 py-3 space-y-2">
            <p className="text-xs font-semibold text-destructive-ink">
              部分任务未加载：{failedSourceLabel}读取失败
            </p>
            <p className="text-xs text-destructive-ink/80">
              另一路已成功加载的任务仍可正常处理；请重试恢复未加载的数据源。
            </p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => { void (reqQuery.isError ? reqQuery.refetch() : refetch()) }}
            >
              重试加载{failedSourceLabel}
            </Button>
          </div>
        )}
        {!loadingAll && !allError && !partialError && requests.length === 0 && tasks.length === 0 && (
          <PdaEmptyCard icon={<PencilLine className="h-12 w-12 text-muted-foreground" />} title="暂无待处理改单" description="没有待核查截停的改单申请，也没有需要拆箱或归还库位的任务" />
        )}

        {!allError && !reqQuery.isError && requests.length > 0 && (
          <div className="space-y-3">
            <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">待核查现场可否截停（回报 ERP 后由 ERP 决定）</p>
            {requests.map(req => {
              const statusText = req.taskStatus != null ? WT_STATUS_NAME[String(req.taskStatus) as keyof typeof WT_STATUS_NAME] ?? null : null
              const diffItems = req.diffSnapshot?.items ?? []
              return (
                <PdaCard key={req.id} className="w-full space-y-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="font-mono font-semibold text-foreground whitespace-normal [overflow-wrap:anywhere]">
                        {req.taskNo || `任务 #${req.warehouseTaskId}`}
                      </p>
                      <p className="text-xs text-muted-foreground font-mono mt-0.5">
                        {req.saleOrderNo} · {req.requestNo}
                      </p>
                      <PdaOverviewText>{req.customerName ?? '未知客户'}</PdaOverviewText>
                    </div>
                    <SoftStatusLabel
                      tone="info"
                      className="shrink-0"
                      label={statusText ? `待核查 · ${statusText}` : '待核查'}
                    />
                  </div>

                  <div className="rounded-lg bg-muted/50 px-3 py-2 space-y-1.5 text-xs">
                    <div className="text-muted-foreground">
                      申请人：{req.requestedByName || '销售员'}{req.reason ? ` · 原因：${req.reason}` : ''}
                    </div>
                    {diffItems.map(item => (
                      <div key={item.productId} className="flex items-center justify-between gap-2 text-foreground">
                        <span className="min-w-0 font-medium break-words">{item.productName}</span>
                        <span className="shrink-0 tabular-nums">
                          {item.oldQty} → {item.newQty} {item.unit}{' '}
                          <strong className={item.delta > 0 ? 'text-primary' : (item.delta < 0 ? 'text-warning-ink' : 'text-muted-foreground')}>
                            ({item.delta > 0 ? `+${item.delta}` : item.delta})
                          </strong>
                        </span>
                      </div>
                    ))}
                  </div>

                  {canAdjust && (
                    <div className="flex gap-2 pt-0.5">
                      <Button
                        size="pda"
                        variant="outline"
                        className="flex-1 border-destructive/40 text-destructive-ink"
                        disabled={submitting}
                        onClick={() => {
                          actionKeyRef.current = createRequestKey('pda-adr-blocked')
                          setBlockedRemark('')
                          setInterceptBlockedTarget(req)
                        }}
                      >
                        <X className="h-4 w-4 mr-1" />无法截停
                      </Button>
                      <Button
                        size="pda"
                        className="flex-1"
                        disabled={submitting}
                        onClick={() => {
                          actionKeyRef.current = createRequestKey('pda-adr-ok')
                          setInterceptOkTarget(req)
                        }}
                      >
                        <Check className="h-4 w-4 mr-1" />可截停，回报 ERP
                      </Button>
                    </div>
                  )}
                </PdaCard>
              )
            })}
          </div>
        )}

        {!allError && !isError && tasks.length > 0 && (
          <div className="space-y-3">
            {requests.length > 0 && (
              <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">待拆箱 / 归还库位确认</p>
            )}
            {tasks.map(t => {
              const totalSteps = Math.max(
                t.containerReturnsRemaining + t.packageVoidsRemaining,
                (t.containerReturnsTotal ?? t.containerReturnsRemaining) + (t.packageVoidsTotal ?? t.packageVoidsRemaining),
              )
              const remainingSteps = t.containerReturnsRemaining + t.packageVoidsRemaining
              const doneSteps = Math.max(0, totalSteps - remainingSteps)
              const pct = progressPercent(doneSteps, totalSteps)
              const footerParts = [
                (t.itemCount ?? 0) > 0 ? `${t.itemCount} 种商品` : null,
                t.adjustmentNo,
              ].filter(Boolean)
              return (
                <PdaTaskListCard
                  key={t.adjustmentId}
                  code={t.taskNo}
                  badges={<SoftStatusLabel tone="warning" className="shrink-0" label="待确认" />}
                  actionLabel={canAdjust ? '去处理 →' : '查看进度 →'}
                  title={t.customerName ?? '未知客户'}
                  meta={[t.warehouseName, t.saleOrderNo ? `销售单 ${t.saleOrderNo}` : null].filter(Boolean).join(' · ')}
                  remark={t.remark}
                  progress={totalSteps > 0 ? {
                    summary: `已确认 ${doneSteps} / 共 ${totalSteps} 项`,
                    trailing: `待归还 ${t.containerReturnsRemaining}${t.packageVoidsRemaining > 0 ? ` · 待拆箱 ${t.packageVoidsRemaining}` : ''}`,
                    trailingTone: 'warning',
                    pct,
                  } : null}
                  footerLeft={footerParts.length > 0 ? footerParts.join(' · ') : undefined}
                  time={t.adjustmentRequestedAt}
                  onClick={() => navigate(`/pda/adjustments/${t.adjustmentId}`)}
                />
              )
            })}
          </div>
        )}
      </div>

      {interceptOkTarget && (
        <PdaDialog
          title="回报现场可截停？"
          description={`申请单 ${interceptOkTarget.requestNo}（任务 ${interceptOkTarget.taskNo || `#${interceptOkTarget.warehouseTaskId}`}）。回报后仅通知 ERP 现场已截停，订单明细不会在此改动；由 ERP 确认改单生效后，再按指令完成拆箱与归还库位。`}
          onDismiss={() => { if (!submitting) setInterceptOkTarget(null) }}
          footer={
            <div className="flex gap-2">
              <Button variant="outline" size="pda" className="flex-1" disabled={submitting} onClick={() => setInterceptOkTarget(null)}>取消</Button>
              <Button size="pda" className="flex-1" disabled={submitting} onClick={() => void handleConfirmInterceptable()}>
                {submitting ? '回报中…' : '确认回报可截停'}
              </Button>
            </div>
          }
        >
          <div className="space-y-1.5 text-xs">
            {(interceptOkTarget.diffSnapshot?.items ?? []).map(item => (
              <div key={item.productId} className="flex items-center justify-between gap-2 rounded bg-muted/60 px-2.5 py-1.5">
                <span className="font-medium text-foreground">{item.productName}</span>
                <span className="tabular-nums">
                  {item.oldQty} → {item.newQty} {item.unit} ({item.delta > 0 ? `+${item.delta}` : item.delta})
                </span>
              </div>
            ))}
          </div>
        </PdaDialog>
      )}

      {interceptBlockedTarget && (
        <PdaDialog
          title="回报现场无法截停"
          description={`回报 ${interceptBlockedTarget.requestNo} 无法截停的原因，交由 ERP 决定终止改单并恢复原任务。`}
          onDismiss={() => { if (!submitting) setInterceptBlockedTarget(null) }}
          footer={
            <div className="flex gap-2">
              <Button variant="outline" size="pda" className="flex-1" disabled={submitting} onClick={() => setInterceptBlockedTarget(null)}>取消</Button>
              <Button size="pda" variant="destructive" className="flex-1" disabled={submitting} onClick={() => void handleConfirmNotInterceptable()}>
                {submitting ? '提交中…' : '确认回报无法截停'}
              </Button>
            </div>
          }
        >
          <div className="space-y-3">
            <div className="flex flex-wrap gap-2">
              {REJECT_QUICK_REASONS.map(text => (
                <button
                  key={text}
                  type="button"
                  onClick={() => setBlockedRemark(text)}
                  className="min-h-9 rounded-full border border-border bg-muted/50 px-3 py-1.5 text-xs text-foreground active:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {text}
                </button>
              ))}
            </div>
            <Textarea
              aria-label="无法截停原因"
              rows={3}
              maxLength={255}
              value={blockedRemark}
              onChange={(e) => setBlockedRemark(e.target.value)}
              placeholder="请输入现场无法截停的原因（必填）"
              className="rounded-xl"
            />
          </div>
        </PdaDialog>
      )}
    </div>
  )
}

// ── 详情：逐箱拆箱确认 + 逐容器扫码归还 ────────────────────────────────────────
type Step = 'scan' | 'scan-location'

const ADJUSTMENT_STEPS = [
  { id: 'scan', label: '扫描库存条码' },
  { id: 'scan-location', label: '扫描库位条码' },
] as const

type PendingAdjustmentReturn = AdjustmentContainerReturn & {
  productName: string
  productCode: string
}

function AdjustmentDetailPage({ adjustmentId }: { adjustmentId: number }) {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const [targetId, setTargetId] = useState<number | null>(null)
  const [scanning, setScanning] = useState(false)
  const { flash, ok, err, warn } = usePdaFeedback()
  const canAdjustDetail = usePdaWriteAccess(PERMISSIONS.WAREHOUSE_TASK_ADJUST)

  const { data: detail, isLoading, isFetching, isError, refetch } = usePdaAdjustmentDetail(adjustmentId)

  const pendingReturns: PendingAdjustmentReturn[] = (detail?.items ?? []).flatMap(i =>
    i.containerReturns
      .filter(r => r.status === 1)
      .map(r => ({ ...r, productCode: i.productCode, productName: i.productName })),
  )
  const pendingVoids = (detail?.items ?? []).flatMap(i => i.packageVoids.filter(v => v.status === 1))

  const hasPending = detail?.status === 1 && (pendingReturns.length > 0 || pendingVoids.length > 0)
  const canScan = canAdjustDetail && hasPending
  const target = canScan ? pendingReturns.find(item => item.id === targetId) : undefined
  const step: Step = target ? 'scan-location' : 'scan'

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
        ok(`已确认拆箱 ${found.barcode}，该笔改单已全部处理完成`)
        await qc.invalidateQueries({ queryKey: ['pda-adjustments-pending'] })
        navigate('/pda/adjustments')
        return 'accepted'
      }
      ok(`已确认拆箱 ${found.barcode}`)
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
    setTargetId(found.id)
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
        setTargetId(null)
        return 'accepted'
      }
      if (submitted.data.finalized) {
        ok(`已归还到 ${loc.code}，该笔改单已全部处理完成`)
        setTargetId(null)
        await qc.invalidateQueries({ queryKey: ['pda-adjustments-pending'] })
        navigate('/pda/adjustments')
        return 'accepted'
      }
      ok(`已归还到 ${loc.code}`)
      setTargetId(null)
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
    if (!canScan) return Promise.resolve('ignored')
    if (target) return handleLocationScan(code)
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
        onRetry={canAdjustDetail && returnAction.canRetry ? () => { void returnAction.retryPending().catch(e => err(e.message)) } : undefined}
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
        onRetry={canAdjustDetail && voidAction.canRetry ? () => { void voidAction.retryPending().catch(e => err(e.message)) } : undefined}
          onClear={() => voidAction.clearPending()}
        onDismissError={() => voidAction.clearError()}
      />
    </>
  )

  if (isError || (!isLoading && !detail)) {
    return <div className="min-h-screen bg-background">
      <PdaHeader title="改单归还" onBack={() => navigate('/pda/adjustments')} />
      <div className="max-w-md mx-auto px-4 pt-6">{recoveryNotice}<PdaQueryError onRetry={() => { void refetch() }} /></div>
    </div>
  }

  if (isLoading || !detail) {
    return (
      <div className="min-h-screen bg-background">
        <PdaHeader title="改单归还" onBack={() => navigate('/pda/adjustments')} />
        {recoveryNotice}
        <PdaLoading className="h-40 mt-8" />
      </div>
    )
  }

  return (
    <div className="flex min-h-screen flex-col bg-background">
      <PdaHeader
        title={pendingVoids.length > 0 && pendingReturns.length === 0 ? '改单拆箱' : '改单归还'}
        subtitle={detail.taskNo}
        backLabel="← 改单列表"
        onBack={() => navigate('/pda/adjustments')}
        right={<PdaRefreshButton loading={isFetching} onRefresh={() => refetch()} />}
      />
      <PdaFlash flash={flash} />

      {canScan && <PdaFlowSteps steps={ADJUSTMENT_STEPS} currentId={step} />}

      <div className="max-w-md mx-auto flex-1 px-4 py-3.5 pb-6 space-y-3 w-full overflow-y-auto">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-border bg-card px-3.5 py-2.5 text-xs">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {detail.warehouseName && (
              <span className="rounded-md bg-primary/10 px-2 py-0.5 font-semibold text-info-ink">
                {detail.warehouseName}
              </span>
            )}
            <span className="font-medium text-foreground [overflow-wrap:anywhere]">
              {detail.customerName || detail.taskNo}
            </span>
          </div>
          <span className="shrink-0 font-medium tabular-nums text-muted-foreground">
            {detail.status === 2 ? '已处理' : <>待归还 {pendingReturns.length}{pendingVoids.length > 0 ? ` · 待拆箱 ${pendingVoids.length}` : ''}</>}
          </span>
        </div>
        {recoveryNotice}

        {(detail.awaitingPrintJobIds?.length ?? 0) > 0 && (
          <PdaCard padding="sm" className="border-primary/35 bg-primary/5 space-y-2">
            <p className="text-xs font-semibold text-foreground">
              本次改单生成了 {detail.awaitingPrintJobIds!.length} 张待打印标签（归还新条码 / 原箱余量标签）{canScan ? '，贴标后再扫码归还。' : '。'}
            </p>
            <PdaManualPrintButton
              jobIds={detail.awaitingPrintJobIds!}
              label="打印改单归还标签"
              onPrinted={() => { void refetch() }}
            />
          </PdaCard>
        )}

        {target && (
          <div className="rounded-2xl border border-primary/40 bg-primary/5 px-4 py-3 space-y-3">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex items-center gap-1.5 text-xs font-medium text-primary">
                  <MapPin className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>{target.suggestedLocationCode ? '已扫库存条码 · 请扫原库位放回' : '已扫库存条码 · 请扫本仓可用库位'}</span>
                </div>
                <p className="font-mono text-xl font-bold leading-tight text-primary [overflow-wrap:anywhere]">
                  {target.barcode}
                </p>
                <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                  {target.productName}{target.productCode ? ` · ${target.productCode}` : ''}
                </p>
              </div>
              <button
                type="button"
                className="inline-flex min-h-11 shrink-0 items-center rounded-xl border border-primary/30 bg-background px-3 text-xs font-medium text-primary disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                disabled={scanning || returnAction.submitBlocked || voidAction.submitBlocked}
                onClick={() => { setTargetId(null) }}
              >
                取消重扫
              </button>
            </div>
            <div className="rounded-xl border border-primary/25 bg-card px-3 py-3 text-center">
              <p className="font-mono text-2xl font-black tracking-wider text-primary [overflow-wrap:anywhere]">
                {target.suggestedLocationCode ?? '本仓可用库位'}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                {target.suggestedLocationCode
                  ? '必须放回原库位，系统仅接受此库位条码'
                  : '原库位缺失，请扫本仓任意可用库位条码放回'}
              </p>
            </div>
            <PdaReturnQuantity container={target} />
          </div>
        )}

        {detail.status === 2 ? (
          <PdaEmptyCard icon={<CircleCheck className="h-12 w-12 text-success-ink" />} title="已全部处理完成" />
        ) : !hasPending ? (
          <PdaEmptyCard icon={<PencilLine className="h-12 w-12 text-muted-foreground" />} title="暂无待处理项目" />
        ) : (
          <>
            <PdaCard padding="sm" className="space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-semibold text-foreground">待归还库存条码</span>
                <span className="rounded-full bg-warning/15 px-2 py-0.5 text-xs font-semibold tabular-nums text-warning-ink">
                  {pendingReturns.length} 个
                </span>
              </div>
              {canScan && pendingReturns.length > 0 && (
                <p className="text-xs text-muted-foreground">
                  先扫下方待归还库存条码，再扫对应库位条码确认放回货架。
                </p>
              )}
              {pendingReturns.length === 0 ? (
                <p className="rounded-xl bg-muted/40 px-3 py-2.5 text-center text-xs text-muted-foreground">
                  暂无待归还库存条码
                </p>
              ) : (
                <div className="space-y-2">
                  {pendingReturns.map(r => {
                    const isSelected = target?.id === r.id
                    return (
                      <div
                        key={r.id}
                        className={`rounded-xl border px-3 py-2.5 transition-colors ${
                          isSelected ? 'border-primary/50 bg-primary/5' : 'border-border bg-muted/20'
                        }`}
                      >
                        <PdaReturnContainerInfo container={r} />
                      </div>
                    )
                  })}
                </div>
              )}
            </PdaCard>

            {pendingVoids.length > 0 && (
              <PdaCard padding="sm" className="space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-semibold text-foreground">待拆箱箱子</span>
                  <span className="rounded-full bg-warning/15 px-2 py-0.5 text-xs font-semibold tabular-nums text-warning-ink">
                    {pendingVoids.length} 箱
                  </span>
                </div>
                <p className="text-xs text-muted-foreground">
                  {canScan ? '这些箱子因改单被作废，请人工拆箱后扫描箱子条码确认。' : '以下为改单作废箱，等待拆箱确认。'}
                </p>
                <div className="space-y-2">
                  {pendingVoids.map(v => (
                    <div key={v.id} className="rounded-xl border border-border bg-muted/20 px-3 py-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <p className="font-mono text-sm font-bold text-foreground min-w-0 [overflow-wrap:anywhere]">{v.barcode}</p>
                        <span className="text-xs text-muted-foreground shrink-0">
                          {v.otherProductsSnapshot.length > 0 ? `另有 ${v.otherProductsSnapshot.length} 种商品需重新装箱` : ''}
                        </span>
                      </div>
                      {v.otherProductsSnapshot.length > 0 && (
                        <p className="text-xs text-muted-foreground min-w-0 whitespace-normal [overflow-wrap:anywhere] mt-1">
                          {v.otherProductsSnapshot.map(i => `${i.productName}×${i.qty}`).join('、')}
                        </p>
                      )}
                    </div>
                  ))}
                </div>
              </PdaCard>
            )}
          </>
        )}
      </div>
      {canScan ? (
        <PdaBottomBar>
          <PdaScanner
            onScan={handleScannerInput}
            placeholder={step === 'scan-location' ? `扫描原库位条码确认放回：${target?.suggestedLocationCode ?? ''}` : pendingReturns.length === 0 ? '扫描待拆箱箱子条码' : pendingVoids.length === 0 ? '扫描待归还库存条码' : '扫描待拆箱箱子条码或待归还库存条码'}
            busy={scanning}
            disabled={scanning || returnAction.submitBlocked || voidAction.submitBlocked}
            onDuplicate={() => err('重复扫码，请稍候')}
          />
        </PdaBottomBar>
      ) : !canAdjustDetail && (
        <div className="mx-auto w-full max-w-md px-4 pb-6">
          <p className="rounded-xl border border-border bg-muted/40 px-3 py-2 text-center text-xs text-muted-foreground">
            当前为同仓只读查看模式，具备改单确认权限的仓员可扫码确认。
          </p>
        </div>
      )}
    </div>
  )
}

export default function PdaAdjustmentPage() {
  const { id } = useParams<{ id?: string }>()
  const adjustmentId = id ? Number(id) : 0
  if (!adjustmentId) return <AdjustmentListPage />
  return <AdjustmentDetailPage key={adjustmentId} adjustmentId={adjustmentId} />
}
