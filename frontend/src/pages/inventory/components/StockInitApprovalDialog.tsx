import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import {
  getErpStockInitBatchesApi,
  cancelStockInitBatchApi,
  approveStockInitBatchApi,
  rejectStockInitBatchApi,
  revokeStockInitApprovalApi,
  type StockInitBatch,
} from '@/api/stock-init'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { qty as formatQty } from '@/lib/format'
import { toast } from '@/lib/toast'

interface Props {
  open: boolean
  onClose: () => void
}

function CancelDeletedBatch({ batch, busy, onConfirm }: {
  batch: StockInitBatch
  busy: boolean
  onConfirm: () => void
}) {
  const [confirming, setConfirming] = useState(false)
  if (!confirming) {
    return <Button size="sm" variant="outline" disabled={busy} onClick={() => setConfirming(true)}>取消批次</Button>
  }
  return (
    <div className="w-full space-y-2 rounded-md border border-destructive/30 bg-destructive/5 p-3">
      <p className="text-sm [overflow-wrap:anywhere]">
        确认取消 {batch.warehouseName} 的期初批次 {batch.batchNo}？取消后，本批新建的待上架条码将作废，已有库存不变。此操作无法撤销。
      </p>
      <div className="flex flex-wrap justify-end gap-2">
        <Button size="sm" variant="outline" disabled={busy} onClick={() => setConfirming(false)}>保留批次</Button>
        <Button size="sm" variant="destructive" disabled={busy} onClick={() => { setConfirming(false); onConfirm() }}>
          确认取消批次
        </Button>
      </div>
    </div>
  )
}

const needsRecheck = (batch: StockInitBatch) => batch.items.some(it => it.evidenceInvalid || (it.driftedBoxes?.length ?? 0) > 0)

export function StockInitApprovalDialog({ open, onClose }: Props) {
  const qc = useQueryClient()
  const { can } = usePermission()
  const canApprove = can(PERMISSIONS.STOCK_INIT_APPROVE)
  const canCancel = canApprove || can(PERMISSIONS.IMPORT_STOCK_EXECUTE)
  const [busyId, setBusyId] = useState<number | null>(null)
  const [actionMode, setActionMode] = useState<{ batchId: number; kind: 'reject' | 'revoke' } | null>(null)
  const [reasonInput, setReasonInput] = useState('')

  const query = useQuery({
    queryKey: ['erp-stock-init-batches'],
    queryFn: () => getErpStockInitBatchesApi(),
    enabled: open,
  })

  const batches: StockInitBatch[] = query.data ?? []

  async function handleCancel(batch: StockInitBatch) {
    if (!canCancel || !batch.warehouseDeleted || busyId !== null || query.isError || query.isFetching) return
    setBusyId(batch.id)
    try {
      await cancelStockInitBatchApi(batch.id)
      toast.success(`期初批次 ${batch.batchNo} 已取消`)
    } catch (e) {
      toast.error(`${(e as Error)?.message || '未收到取消结果'}，请核对批次状态`)
    } finally {
      await query.refetch()
      setBusyId(null)
    }
  }

  async function handleApprove(batch: StockInitBatch) {
    if (!canApprove || batch.warehouseDeleted || batch.status !== 5 || needsRecheck(batch) ||
      busyId !== null || query.isError || query.isFetching) return
    setBusyId(batch.id)
    try {
      await approveStockInitBatchApi(batch.id)
      toast.success(`期初批次 ${batch.batchNo} 已确认通过，请由本仓 PDA 执行落账`)
      await Promise.all([
        query.refetch(),
        qc.invalidateQueries({ queryKey: ['inventory'] }),
      ])
    } catch (e) {
      toast.error((e as Error)?.message || '确认通过失败，请核对批次状态')
      await query.refetch()
    } finally {
      setBusyId(null)
    }
  }

  async function handleRejectOrRevoke(batch: StockInitBatch, kind: 'reject' | 'revoke') {
    if (!canApprove || batch.warehouseDeleted) return
    const reason = reasonInput.trim()
    if (kind === 'reject' && !reason) {
      toast.error('请填写驳回重核原因')
      return
    }
    setBusyId(batch.id)
    try {
      if (kind === 'reject') {
        await rejectStockInitBatchApi(batch.id, reason)
        toast.success(`已驳回期初批次 ${batch.batchNo}，已退回 PDA 重核`)
      } else {
        await revokeStockInitApprovalApi(batch.id, reason || '批准后库存条码发生变动，撤回批准退回 PDA 重核')
        toast.success(`已撤回期初批次 ${batch.batchNo} 批准，已保留原核实记录并退回 PDA 重核`)
      }
      setActionMode(null)
      setReasonInput('')
      await query.refetch()
    } catch (e) {
      toast.error((e as Error)?.message || (kind === 'reject' ? '驳回失败' : '撤回批准失败'))
    } finally {
      setBusyId(null)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) onClose() }}>
      <DialogContent className="max-w-3xl max-h-[82vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>期初核实批次确认</DialogTitle>
          <DialogDescription>
            核对实盘数量、缺失箱和新建条码。ERP 批准后，由本仓 PDA 执行落账。
          </DialogDescription>
        </DialogHeader>

        {query.isLoading && <p className="py-6 text-center text-sm text-muted-foreground">正在加载期初待核批次…</p>}
        {query.isError && (
          <div className="py-6 text-center space-y-2">
            <p className="text-sm text-destructive-ink">读取期初批次失败</p>
            <Button size="sm" variant="outline" onClick={() => { void query.refetch() }}>重试</Button>
          </div>
        )}
        {!query.isLoading && !query.isError && batches.length === 0 && (
          <p className="py-8 text-center text-sm text-muted-foreground">暂无进行中或待 ERP 确认的期初核实批次。</p>
        )}

        <div className="space-y-4">
          {batches.map(batch => {
            const isPendingApproval = batch.status === 5
            const isApprovedWaitingPda = batch.status === 6
            const hasAnyDrift = needsRecheck(batch)
            const invalid = batch.items.some(it => it.evidenceInvalid)
            const recheckReason = invalid ? '核实依据不完整' : '原箱信息已变化'
            const activeAction = !batch.warehouseDeleted && canApprove && actionMode?.batchId === batch.id ? actionMode.kind : null
            return (
              <div key={batch.id} className="rounded-lg border border-border p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-sm font-semibold">{batch.batchNo}</span>
                    <span className="text-xs text-muted-foreground">{batch.warehouseName}</span>
                    <SoftStatusLabel
                      label={isApprovedWaitingPda && hasAnyDrift ? '已批准，需退回' : batch.statusName}
                      tone={isPendingApproval || hasAnyDrift ? 'warning' : (isApprovedWaitingPda ? 'success' : 'info')}
                    />
                  </div>
                  {batch.warehouseDeleted && (
                    <div className="flex w-full flex-wrap items-center justify-between gap-2">
                      <p className="text-sm text-warning-ink">仓库已删除，批次不能继续办理。</p>
                      {open && canCancel && !query.isError && [1, 2, 5, 6].includes(batch.status) && (
                        <CancelDeletedBatch
                          batch={batch}
                          busy={busyId !== null || query.isFetching}
                          onConfirm={() => { void handleCancel(batch) }}
                        />
                      )}
                    </div>
                  )}
                  {!batch.warehouseDeleted && canApprove && isPendingApproval && (
                    <div className="flex items-center gap-2">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busyId !== null}
                        onClick={() => {
                          setActionMode(activeAction === 'reject' ? null : { batchId: batch.id, kind: 'reject' })
                          setReasonInput('')
                        }}
                      >
                        驳回重核
                      </Button>
                      <Button
                        size="sm"
                        disabled={busyId !== null || query.isError || query.isFetching || hasAnyDrift}
                        onClick={() => { void handleApprove(batch) }}
                      >
                        {busyId === batch.id ? '处理中…' : '确认通过'}
                      </Button>
                    </div>
                  )}
                  {!batch.warehouseDeleted && canApprove && isApprovedWaitingPda && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busyId !== null}
                      onClick={() => {
                        setActionMode(activeAction === 'revoke' ? null : { batchId: batch.id, kind: 'revoke' })
                        setReasonInput(hasAnyDrift ? `${recheckReason}，撤回批准并退回 PDA 重核` : '')
                      }}
                    >
                      撤回批准并退回重核
                    </Button>
                  )}
                </div>

                {!batch.warehouseDeleted && (isPendingApproval || isApprovedWaitingPda) && hasAnyDrift && (
                  <div role="status" className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-ink">
                    {recheckReason}{isPendingApproval ? '，暂不能批准。' : '，PDA 暂不能落账。'}
                    {canApprove
                      ? `${isPendingApproval ? '请驳回重核' : '请撤回批准'}，由仓库${invalid ? '重新核对异常商品' : '复扫变动箱'}。`
                      : '请联系期初审批人员退回重核。'}
                  </div>
                )}

                {activeAction && (
                  <div className="flex items-center gap-2 rounded-md border border-destructive/30 bg-destructive/5 p-2.5">
                    <Input
                      value={reasonInput}
                      onChange={e => setReasonInput(e.target.value)}
                      placeholder={activeAction === 'reject' ? '请输入驳回重核原因（必填）' : '请输入撤回批准原因（可留空使用默认说明）'}
                      className="h-8 text-xs"
                    />
                    <Button
                      size="sm"
                      variant="destructive"
                      disabled={busyId !== null}
                      onClick={() => { void handleRejectOrRevoke(batch, activeAction) }}
                    >
                      {activeAction === 'reject' ? '提交驳回' : '确认撤回并退回重核'}
                    </Button>
                  </div>
                )}

                <div className="space-y-2 text-xs">
                  {batch.items.map(it => {
                    const changedList = it.changedBoxes ?? []
                    const driftedList = it.driftedBoxes ?? []
                    const missingList = it.scans.filter(s => s.entryType === 'missing')
                    const newList = it.scans.filter(s => s.entryType === 'new_container')
                    return (
                      <div key={it.id} className="rounded-md bg-muted/40 px-3 py-2 space-y-1.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-medium text-foreground">
                            <span className="font-mono mr-1.5">{it.productCode}</span>
                            {it.productName}
                          </span>
                          <span className="tabular-nums text-muted-foreground">
                            目标 {formatQty(it.targetQty)} · 原账面 {formatQty(it.bookQtySnapshot)} · 实核{' '}
                            <strong className="text-foreground">{it.verifiedQty != null ? formatQty(it.verifiedQty) : '未核'}</strong>{' '}
                            {it.unit}
                          </span>
                        </div>
                        {it.evidenceInvalid && (
                          <p className="text-warning-ink">核实依据不完整，原实核数量仅供参考。</p>
                        )}
                        {changedList.length > 0 && (
                          <div className="rounded border border-border/70 bg-background/80 px-2.5 py-1.5 space-y-1">
                            <p className="font-medium text-foreground">已有箱数量变动（{changedList.length} 箱）：</p>
                            <ul className="space-y-0.5 tabular-nums">
                              {changedList.map(box => (
                                <li key={box.containerId} className="flex flex-wrap items-center justify-between gap-2">
                                  <span className="font-mono text-foreground break-all">
                                    {box.barcode}{box.locationCode ? ` (${box.locationCode})` : ''}
                                  </span>
                                  <span>
                                    原 {formatQty(box.beforeQty)} → 实核 <strong>{formatQty(box.verifiedQty)}</strong> {it.unit}
                                    <span className={box.delta > 0 ? 'ml-1.5 font-semibold text-success-ink' : 'ml-1.5 font-semibold text-destructive-ink'}>
                                      ({box.delta > 0 ? `+${formatQty(box.delta)}` : formatQty(box.delta)})
                                    </span>
                                  </span>
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}
                        {missingList.length > 0 && (
                          <p className="text-destructive-ink [overflow-wrap:anywhere]">
                            登记缺失 {missingList.length} 箱：
                            {missingList.map(m => `${m.barcode}（${m.missingReason || '缺失'}）`).join('；')}
                          </p>
                        )}
                        {newList.length > 0 && (
                          <p className="text-muted-foreground [overflow-wrap:anywhere]">
                            新建期初条码 {newList.length} 箱：
                            {newList.map(n => `${n.barcode}×${formatQty(n.qty)}`).join('、')}
                          </p>
                        )}
                        {driftedList.length > 0 && (
                          <div className="flex flex-wrap items-start gap-x-3 gap-y-1 text-warning-ink">
                            <span className="font-medium">需重核 {driftedList.length} 箱</span>
                            <ul className="min-w-0 flex-1 space-y-1 [overflow-wrap:anywhere]">
                              {driftedList.map(d => (
                                <li key={d.containerId} className="flex flex-wrap gap-x-2">
                                  <span className="font-mono">{d.barcode}</span>
                                  <span>原账面 {formatQty(d.expectedQty)} {it.unit}</span>
                                  <span>{d.reason}</span>
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              </div>
            )
          })}
        </div>
      </DialogContent>
    </Dialog>
  )
}
