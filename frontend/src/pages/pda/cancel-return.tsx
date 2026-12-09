import PdaProductIdentity from '@/components/pda/PdaProductIdentity'
/**
 * PDA 拣货退回 — 销售单在拣货中/待分拣被取消后，已拣容器的逆向归还
 * 路由：/pda/cancel-return（任务池列表）、/pda/cancel-return/:id（逐容器扫码归还）
 *
 * 镜像拣货的正向流程：逐容器扫码确认放回，再扫目标库位条码登记新位置，
 * 而不是后台批量解锁——避免货物已经拿出货架、但系统"看起来"还在原位的账实不符。
 */
import { useState } from 'react'
import { PackageX, CircleCheck, MapPin } from 'lucide-react'
import { useNavigate, useParams } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import {
  submitCancelReturnScanApi,
  submitCancelReturnBoxScanApi,
  type CancelReturnContainer,
} from '@/api/warehouse-tasks'
import { getLocationByCodeApi } from '@/api/locations'
import PdaHeader, { PdaRefreshButton } from '@/components/pda/PdaHeader'
import PdaCard from '@/components/pda/PdaCard'
import PdaFlowSteps from '@/components/pda/PdaFlowSteps'
import PdaTaskListCard from '@/components/pda/PdaTaskListCard'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaScanner, { type PdaScanOutcome } from '@/components/pda/PdaScanner'
import PdaFlash from '@/components/pda/PdaFlash'
import { PdaEmptyCard, PdaListSkeleton, PdaLoading, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import { useKitOperation } from '@/hooks/useKitOperation'
import { captureKitReadOwner, assertKitReadOwner } from '@/hooks/useKits'
import { usePendingRequests } from '@/hooks/usePendingRequests'
import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import { commercialReadConfig } from '@/api/sale-commercial'
import { Button } from '@/components/ui/button'
import type { KitQueryRecord } from '@/lib/kitOperationRecovery'
import { usePdaPendingCancelReturns, usePdaCancelReturnDetail } from '@/hooks/usePdaCancelReturn'
import { formatPdaErrorMessage } from '@/utils/displayFormatters'
import { parseBarcode } from '@/utils/barcode'

// ── 列表：待处理的拣货退回任务池 ──────────────────────────────────────────────
function CancelReturnListPage() {
  const navigate = useNavigate()
  const { data, isLoading, isFetching, isError, refetch } = usePdaPendingCancelReturns()
  const tasks = data ?? []

  return (
    <div className="min-h-screen bg-background">
      <PdaHeader title="拣货退回" onBack={() => navigate('/pda')}
        right={<PdaRefreshButton loading={isFetching} onRefresh={() => refetch()} />} />
      <div className="max-w-md mx-auto px-4 py-4 pb-[max(1.5rem,var(--pda-padding-bottom,0px))] space-y-3">
        {!isLoading && !isError && tasks.length > 0 && (
          <p className="text-xs text-muted-foreground tabular-nums">{tasks.length} 个任务待归还</p>
        )}
        {isLoading && <PdaListSkeleton />}
        {isError && <PdaQueryError onRetry={() => { void refetch() }} />}
        {!isLoading && !isError && tasks.length === 0 && (
          <PdaEmptyCard icon={<PackageX className="h-12 w-12 text-muted-foreground" />} title="暂无待归还任务" description="没有因订单取消而需要归还货物的任务" />
        )}
        {!isError && tasks.map(t => {
          const returned = t.containersReturned ?? 0
          const totalContainers = Math.max(t.containersRemaining, returned + t.containersRemaining)
          const totalSteps = totalContainers + t.packagesRemaining
          const pct = totalSteps > 0 ? Math.min(100, Math.round((returned / totalSteps) * 100)) : 0
          const itemCount = t.itemCount ?? 0
          return (
            <PdaTaskListCard
              key={t.id}
              code={t.taskNo}
              badges={<SoftStatusLabel label="待归还" tone="warning" className="shrink-0" />}
              actionLabel="去归还 →"
              title={t.customerName ?? '未知客户'}
              meta={[t.warehouseName, t.saleOrderNo ? `销售单 ${t.saleOrderNo}` : null].filter(Boolean).join(' · ')}
              remark={t.remark}
              progress={totalSteps > 0 ? {
                summary: `已归还 ${returned} / 共 ${totalContainers} 个条码${t.packagesRemaining > 0 ? ` · 待拆箱 ${t.packagesRemaining}` : ''}`,
                trailing: `待归还 ${t.containersRemaining}`,
                trailingTone: 'warning',
                pct,
              } : null}
              footerLeft={itemCount > 0 ? `${itemCount} 种商品` : undefined}
              time={t.cancelRequestedAt}
              onClick={() => navigate(`/pda/cancel-return/${t.id}`)}
            />
          )
        })}
      </div>
    </div>
  )
}

// ── 详情：逐容器扫码归还 ──────────────────────────────────────────────────────
type Step = 'scan-container' | 'scan-location'

const CANCEL_RETURN_STEPS = [
  { id: 'scan-container', label: '扫描库存条码' },
  { id: 'scan-location', label: '扫描库位条码' },
] as const

function CancelReturnDetailPage({ taskId }: { taskId: number }) {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const [step, setStep] = useState<Step>('scan-container')
  const [target, setTarget] = useState<CancelReturnContainer | null>(null)
  const [scanning, setScanning] = useState(false)
  const { flash, ok, err } = usePdaFeedback()

  const [owner] = useState(captureKitReadOwner)
  const { data: detail, isLoading, isFetching, isError, refetch } = usePdaCancelReturnDetail(taskId, owner)
  const network = useNetworkStatus()
  const legacy = usePendingRequests().records.find(r => r.action === `warehouse.cancel-return.${taskId}` || r.action === `warehouse.cancel-return-box.${taskId}`)
  type RowBody = { taskId: number; containerId: number; barcode: string; locationId: number }
  type BoxBody = { taskId: number; packageId: number; barcode: string }
  type RowResult = { id: number; remaining: number; packagesRemaining: number; finalized: boolean }
  type BoxResult = { id: number; containersRemaining: number; packagesRemaining: number; finalized: boolean }
  const returnAction = useKitOperation<RowBody, RowResult>(owner, `pda-cancel-return:${taskId}`, {
    execute: (body, query, originalOwner) => submitCancelReturnScanApi(body.taskId, body.containerId, body.barcode, body.locationId, query.requestKey, commercialReadConfig(originalOwner)),
    validate: data => !!data && Number.isSafeInteger(data.id) && data.id > 0 && Number.isInteger(data.remaining) && data.remaining >= 0 && Number.isInteger(data.packagesRemaining) && data.packagesRemaining >= 0 && typeof data.finalized === 'boolean'
  })
  const boxAction = useKitOperation<BoxBody, BoxResult>(owner, `pda-cancel-return-box:${taskId}`, {
    execute: (body, query, originalOwner) => submitCancelReturnBoxScanApi(body.taskId, body.packageId, body.barcode, query.requestKey, commercialReadConfig(originalOwner)),
    validate: data => !!data && Number.isSafeInteger(data.id) && data.id > 0 && Number.isInteger(data.packagesRemaining) && data.packagesRemaining >= 0 && Number.isInteger(data.containersRemaining) && data.containersRemaining >= 0 && typeof data.finalized === 'boolean'
  })
  let ownerCurrent = true
  try { assertKitReadOwner(owner) } catch { ownerCurrent = false }
  const blocked = returnAction.blocked || boxAction.blocked || !!legacy || !ownerCurrent || network !== 'online' || isLoading || isError || !detail
  async function reloadOriginal() {
    assertKitReadOwner(owner)
    await qc.invalidateQueries({ queryKey: ['pda-cancel-return-detail', taskId] })
    await qc.invalidateQueries({ queryKey: ['pda-cancel-returns-pending'] })
  }
  function recoveredContext(query: KitQueryRecord) {
    const c = query.context
    return `原任务 #${c?.taskId ?? query.resourceId} · ${c?.containerId ? `原库存条码 #${c.containerId} · 原库位 #${c.locationId}` : `原箱 #${c?.packageId}`}`
  }
  async function recoverRow(retry: boolean) {
    const answer = await (retry ? returnAction.retry() : returnAction.queryOriginal())
    if (!answer) return
    // A copied/restored record only reports its original operation. It cannot
    // navigate, clear the new scan target, or update another draft.
    if (answer.queryOnly) { ok('原归还结果已核实，当前扫码保持；请自行刷新原任务'); return }
    if (returnAction.canApply(answer)) { await reloadOriginal(); ok('原归还结果已核实'); }
  }
  async function recoverBox(retry: boolean) {
    const answer = await (retry ? boxAction.retry() : boxAction.queryOriginal())
    if (!answer) return
    if (answer.queryOnly) { ok('原拆箱结果已核实，当前扫码保持；请自行刷新原任务'); return }
    if (boxAction.canApply(answer)) { await reloadOriginal(); ok('原拆箱结果已核实'); }
  }

  async function handleBoxScan(raw: string): Promise<PdaScanOutcome> {
    const code = raw.trim()
    if (!code || !detail) return 'ignored'
    const found = detail.packages.find(p => p.barcode.toUpperCase() === code.toUpperCase())
    if (!found) { err('该箱子不属于本任务的待拆箱清单，请确认条码'); return 'rejected' }
    if (blocked) { err('原操作待核对或当前来源不可提交'); return 'rejected' }
    setScanning(true)
    try {
      const submitted = await boxAction.submit(
        { taskId, packageId: found.packageId, barcode: found.barcode },
        { action: `scan-log.cancel-return-box.${taskId}`, kind: 'cancel-return-box', resourceType: 'warehouse_task', resourceId: taskId, context: { taskId, packageId: found.packageId } },
      )
      if (!submitted) return 'ignored'
      if (!boxAction.canApply(submitted)) return 'ignored'
      const result = submitted.data
      if (result.finalized) {
        ok(`已确认拆箱 ${found.barcode}，任务全部处理完成，已取消`)
        await qc.invalidateQueries({ queryKey: ['pda-cancel-returns-pending'] })
        navigate('/pda/cancel-return')
        return 'accepted'
      }
      ok(`已确认拆箱 ${found.barcode}，剩余 ${result.containersRemaining} 个库存条码 / ${result.packagesRemaining} 个箱子待处理`)
      await refetch()
      return 'accepted'
    } catch (error: unknown) {
      err(formatPdaErrorMessage((error as { message?: string })?.message, '拆箱确认失败，请重试'))
      return 'rejected'
    } finally {
      setScanning(false)
    }
  }

  function handleContainerScan(raw: string): PdaScanOutcome {
    const code = raw.trim()
    if (!code || !detail || blocked) return 'ignored'
    const found = detail.containers.find(c => c.barcode.toUpperCase() === code.toUpperCase())
    if (!found) { err('该条码不属于本任务的待归还清单'); return 'rejected' }
    setTarget(found)
    setStep('scan-location')
    return 'accepted'
  }

  async function handleLocationScan(raw: string): Promise<PdaScanOutcome> {
    const code = raw.trim()
    if (!code || !target) return 'ignored'
    if (blocked) { err('原操作待核对或当前来源不可提交'); return 'rejected' }
    setScanning(true)
    try {
      const originalTarget = target
      assertKitReadOwner(owner)
      const loc = await getLocationByCodeApi(code, commercialReadConfig(owner))
      assertKitReadOwner(owner)
      if (!loc) { err('库位不对，请重扫'); return 'rejected' }
      const submitted = await returnAction.submit(
        { taskId, containerId: originalTarget.containerId, barcode: originalTarget.barcode, locationId: loc.id },
        { action: `scan-log.cancel-return.${taskId}`, kind: 'cancel-return-row', resourceType: 'warehouse_task', resourceId: taskId, context: { taskId, containerId: originalTarget.containerId, locationId: loc.id } },
      )
      if (!submitted) {
        setStep('scan-container')
        setTarget(null)
        return 'ignored'
      }
      if (!returnAction.canApply(submitted)) {
        setStep('scan-container')
        setTarget(null)
        return 'ignored'
      }
      const result = submitted.data
      if (result.finalized) {
        ok(`已归还到 ${loc.code}，任务全部归还完成，已取消`)
        setStep('scan-container')
        setTarget(null)
        await qc.invalidateQueries({ queryKey: ['pda-cancel-returns-pending'] })
        navigate('/pda/cancel-return')
        return 'accepted'
      }
      ok(`已归还到 ${loc.code}，剩余 ${result.remaining} 个库存条码待归还`)
      setStep('scan-container')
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

  function handleScan(code: string): Promise<PdaScanOutcome> | PdaScanOutcome {
    if (step === 'scan-location') return handleLocationScan(code)
    // 待归还容器和待拆箱箱子共用同一个扫码入口，按条码类型自动分流。
    if (parseBarcode(code).type === 'box') return handleBoxScan(code)
    return handleContainerScan(code)
  }

  // Receipt ownership is independent of detail VIEW permission and loading.
  const recoveryUI = <>
        {legacy && (
          <PdaCard className="border-destructive/30 bg-destructive/10 text-destructive-ink space-y-1">
            <p className="text-sm font-semibold">历史归还记录缺少原服务器与登录身份，不能认作当前操作；请人工核对原任务，暂勿重复扫码。</p>
            <p className="text-xs font-mono">原记录号 {legacy.requestKey}</p>
          </PdaCard>
        )}
        {(!ownerCurrent || network !== 'online') && (
          <PdaCard className="border-destructive/30 bg-destructive/10 text-destructive-ink">
            <p role="alert" className="text-sm font-medium">当前登录、服务器或网络不可提交，请完成正常登录 / 设备绑定后核对原记录。</p>
          </PdaCard>
        )}
        {returnAction.error && (
          <PdaCard className="border-destructive/30 bg-destructive/10 text-destructive-ink">
            <p role="alert" className="text-sm font-medium">{returnAction.error}</p>
          </PdaCard>
        )}
        {returnAction.pending && (
          <PdaCard className="border-warning/30 bg-warning/10 text-warning-ink space-y-3">
            <div role="status" aria-atomic="true" className="space-y-1">
              <p className="text-sm font-semibold">归还结果待确认</p>
              <p className="text-xs leading-5 text-warning-ink">{recoveredContext(returnAction.pending)}。按原键查询；刷新只恢复查询身份，不保存条码表单，不自动提交。</p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button className="px-3 flex-1" size="lg" disabled={returnAction.busy} onClick={() => void recoverRow(false)}>查询原归还结果</Button>
              <Button className="px-3 flex-1" size="lg" variant="outline" disabled={returnAction.busy || !returnAction.canRetry} onClick={() => void recoverRow(true)}>按原归还请求重试</Button>
            </div>
          </PdaCard>
        )}
        {boxAction.error && (
          <PdaCard className="border-destructive/30 bg-destructive/10 text-destructive-ink">
            <p role="alert" className="text-sm font-medium">{boxAction.error}</p>
          </PdaCard>
        )}
        {boxAction.pending && (
          <PdaCard className="border-warning/30 bg-warning/10 text-warning-ink space-y-3">
            <div role="status" aria-atomic="true" className="space-y-1">
              <p className="text-sm font-semibold">拆箱结果待确认</p>
              <p className="text-xs leading-5 text-warning-ink">{recoveredContext(boxAction.pending)}。刷新只允许查询原结果。</p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button className="px-3 flex-1" size="lg" disabled={boxAction.busy} onClick={() => void recoverBox(false)}>查询原拆箱结果</Button>
              <Button className="px-3 flex-1" size="lg" variant="outline" disabled={boxAction.busy || !boxAction.canRetry} onClick={() => void recoverBox(true)}>按原拆箱请求重试</Button>
            </div>
          </PdaCard>
        )}
  </>

  if (isError || (!isLoading && !detail)) {
    return <div className="min-h-screen bg-background">
      <PdaHeader title="拣货退回确认" onBack={() => navigate('/pda/cancel-return')} />
      <PdaFlash flash={flash} />
      <div className="max-w-md mx-auto px-4 pt-6 space-y-4">{recoveryUI}<PdaQueryError onRetry={() => { void refetch() }} /></div>
    </div>
  }

  if (isLoading || !detail) {
    return (
      <div className="min-h-screen bg-background">
        <PdaHeader title="拣货退回确认" onBack={() => navigate('/pda/cancel-return')} />
        <PdaFlash flash={flash} />
        <div className="max-w-md mx-auto px-4 pt-6 space-y-4">{recoveryUI}<PdaLoading className="h-40 mt-8" /></div>
      </div>
    )
  }

  return (
    <div className="flex min-h-screen flex-col bg-background">
      <PdaHeader
        title="拣货退回确认"
        subtitle={detail.taskNo}
        backLabel="← 拣货退回"
        onBack={() => navigate('/pda/cancel-return')}
        right={<PdaRefreshButton loading={isFetching} onRefresh={() => { void refetch() }} />}
      />
      <PdaFlash flash={flash} />

      <div className="w-full border-b border-border bg-muted/40">
        <div className="mx-auto flex max-w-md flex-wrap items-center justify-between gap-2 px-4 py-2 text-xs">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {detail.warehouseName && (
              <span className="rounded-md bg-primary/10 px-2 py-0.5 font-semibold text-primary">
                {detail.warehouseName}
              </span>
            )}
            <span className="font-medium text-foreground [overflow-wrap:anywhere]">
              {detail.customerName || detail.taskNo}
            </span>
          </div>
          <span className="shrink-0 font-medium tabular-nums text-muted-foreground">
            待归还 {detail.containers.length}{detail.packages.length > 0 ? ` · 待拆箱 ${detail.packages.length}` : ''}
          </span>
        </div>
      </div>

      <PdaFlowSteps steps={CANCEL_RETURN_STEPS} currentId={step} />

      <div className="max-w-md mx-auto flex-1 px-4 py-3.5 pb-6 space-y-3 w-full overflow-y-auto">
        {recoveryUI}

        {target && step === 'scan-location' && (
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
                {target.productName && (
                  <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{target.productName}</p>
                )}
              </div>
              <button
                type="button"
                className="inline-flex min-h-11 shrink-0 items-center rounded-xl border border-primary/30 bg-background px-3 text-xs font-medium text-primary disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                disabled={scanning || blocked}
                onClick={() => { setStep('scan-container'); setTarget(null) }}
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
            <div className="flex items-center justify-between gap-2 text-xs tabular-nums">
              <span className="text-muted-foreground">归还数量</span>
              {target.quantitySource === 'active_pick' ? (
                <span className="font-semibold text-primary">
                  本任务应归还 {target.taskReturnQty} · 条码账面 {target.remainingQty}
                </span>
              ) : (
                <span className="font-bold text-primary">{target.qty}</span>
              )}
            </div>
          </div>
        )}

        {detail.containers.length === 0 && detail.packages.length === 0 ? (
          <PdaEmptyCard icon={<CircleCheck className="h-12 w-12 text-success-ink" />} title="已全部归还" description="任务即将自动取消" />
        ) : (
          <>
            <PdaCard padding="sm" className="space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-semibold text-foreground">待归还库存条码</span>
                <span className="rounded-full bg-warning/15 px-2 py-0.5 text-xs font-semibold tabular-nums text-warning-ink">
                  {detail.containers.length} 个
                </span>
              </div>
              <p className="text-xs text-muted-foreground">
                {detail.packages.length > 0
                  ? '先扫下方库存条码再扫库位放回；已封箱的箱子请先拆箱再扫箱码确认。'
                  : '先扫下方待归还库存条码，再扫对应库位条码确认放回货架。'}
              </p>
              {detail.containers.length === 0 ? (
                <p className="rounded-xl bg-muted/40 px-3 py-2.5 text-center text-xs text-muted-foreground">
                  库存条码已全部归还，请完成下方拆箱确认
                </p>
              ) : (
                <div className="space-y-2">
                  {detail.containers.map(c => {
                    const isSelected = target?.containerId === c.containerId && step === 'scan-location'
                    return (
                      <div
                        key={c.containerId}
                        className={`rounded-xl border px-3 py-2.5 transition-colors ${
                          isSelected ? 'border-primary/50 bg-primary/5' : 'border-border bg-muted/20'
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-mono text-sm font-bold text-foreground [overflow-wrap:anywhere]">
                                {c.barcode}
                              </span>
                              {c.suggestedLocationCode && (
                                <span className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
                                  原库位 {c.suggestedLocationCode}
                                </span>
                              )}
                            </div>
                            {c.productName && (
                              <PdaProductIdentity name={c.productName} view="detail" />
                            )}
                          </div>
                          <div className="shrink-0 text-right tabular-nums">
                            {c.quantitySource === 'active_pick' ? (
                              <>
                                <p className="text-xs font-bold text-primary">本任务应归还 {c.taskReturnQty}</p>
                                <p className="text-xs text-muted-foreground">条码账面 {c.remainingQty}</p>
                              </>
                            ) : (
                              <span className="text-xs font-bold text-primary">数量 {c.qty}</span>
                            )}
                          </div>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </PdaCard>

            {detail.packages.length > 0 && (
              <PdaCard padding="sm" className="space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-semibold text-foreground">待拆箱箱子</span>
                  <span className="rounded-full bg-warning/15 px-2 py-0.5 text-xs font-semibold tabular-nums text-warning-ink">
                    {detail.packages.length} 箱
                  </span>
                </div>
                <p className="text-xs text-muted-foreground">
                  已封箱并打印箱贴的箱子需人工拆开后直接扫描箱子条码确认处理。
                </p>
                <div className="space-y-2">
                  {detail.packages.map(p => (
                    <div key={p.packageId} className="rounded-xl border border-border bg-muted/20 px-3 py-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <p className="font-mono text-sm font-bold text-foreground min-w-0 [overflow-wrap:anywhere]">{p.barcode}</p>
                        <span className="text-xs text-muted-foreground shrink-0 tabular-nums">{p.items.length} 种商品</span>
                      </div>
                      <p className="text-xs text-muted-foreground min-w-0 whitespace-normal [overflow-wrap:anywhere] mt-1">
                        {p.items.map(i => `${i.productName ?? '—'} × ${i.qty}${i.unit ? ` ${i.unit}` : ''}`).join('、') || '（箱内无商品记录）'}
                      </p>
                    </div>
                  ))}
                </div>
              </PdaCard>
            )}
          </>
        )}
      </div>
      <PdaBottomBar>
        <PdaScanner
          onScan={handleScan}
          placeholder={step === 'scan-location' ? `扫描原库位条码确认放回：${target?.suggestedLocationCode ?? ''}` : '扫描待归还库存条码或待拆箱箱子条码'}
          busy={scanning}
          disabled={scanning || blocked}
          onDuplicate={() => err('重复扫码，请稍候')}
        />
      </PdaBottomBar>
    </div>
  )
}

export default function PdaCancelReturnPage() {
  const { id } = useParams<{ id?: string }>()
  const taskId = id ? Number(id) : 0
  if (!taskId) return <CancelReturnListPage />
  return <CancelReturnDetailPage key={taskId} taskId={taskId} />
}
