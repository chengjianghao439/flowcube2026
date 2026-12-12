import { STATUS_TONE } from '../status'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { ReportTable } from '@/components/shared/ReportTable'
import { OrderDetailSections } from '@/components/shared/OrderDetailSections'
import { ProductIdentitySummary } from '@/components/shared/ProductIdentitySummary'
import { useState, useEffect, useMemo, useRef } from 'react'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { useSectionActive } from '@/components/layout/SectionVisibilityContext'
import { toast } from '@/lib/toast'
import { Button } from '@/components/ui/button'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { useCheckDetail, useConfirmCheckDraft, useRemoveCheckDraftItem, useCancelCheckDraft } from '@/hooks/useStockCheck'

interface Props { open: boolean; onClose: () => void; checkId: number | null }
function showActionError(error: unknown) {
  const message = error instanceof Error ? error.message : ''
  toast.error(/[\u3400-\u9fff]/u.test(message) ? message : '操作失败，请检查网络后重试')
}

export default function CheckDetailDialog({ open, onClose, checkId }: Props) {
  const visible = useSectionActive()
  const { can } = usePermission()
  const canCreate = can(PERMISSIONS.STOCKCHECK_CREATE)
  const canUpdate = can(PERMISSIONS.STOCKCHECK_UPDATE)
  const canCancel = can(PERMISSIONS.STOCKCHECK_CANCEL)
  const permissions = useRef({ create: canCreate, update: canUpdate, cancel: canCancel })
  permissions.current = { create: canCreate, update: canUpdate, cancel: canCancel }
  const { data: loadedCheck, isLoading, error, refetch } = useCheckDetail(checkId || 0, open && visible)
  const check = !error && loadedCheck?.id === checkId ? loadedCheck : undefined
  const currentDraftId = useRef<number | null>(null)
  currentDraftId.current = visible && open && check?.status === 0 ? check.id : null
  const isDraft = currentDraftId.current !== null
  const readStatus = (error as { status?: number; response?: { status?: number } } | null)?.status
    ?? (error as { response?: { status?: number } } | null)?.response?.status
  const readTitle = readStatus === 403 ? '无权查看盘点单' : readStatus === 404 ? '盘点单不存在或已删除' : '盘点单读取失败'
  const confirmDraft = useConfirmCheckDraft()
  const removeDraftItem = useRemoveCheckDraftItem()
  const cancel = useCancelCheckDraft()
  const [confirmDraftOpen, setConfirmDraftOpen] = useState(false)
  const [cancelConfirm, setCancelConfirm] = useState(false)
  const [cancelLocked, setCancelLocked] = useState(false)
  const [rowFilter, setRowFilter] = useState<'all' | 'diff' | 'uncounted'>('all')
  useEffect(() => {
    setConfirmDraftOpen(false)
    setCancelConfirm(false)
    setRowFilter('all')
  }, [checkId, error, open, check?.status])

  const busy = cancelLocked || cancel.isPending || confirmDraft.isPending || removeDraftItem.isPending
  function requestClose() {
    if (!busy) onClose()
  }

  const handleConfirmDraft = async () => {
    if (!permissions.current.create || !check || currentDraftId.current !== check.id || confirmDraft.isPending) return
    try {
      await confirmDraft.mutateAsync(check.id)
      toast.success('盘点任务已下发至 PDA 扫码盘点')
    } catch (error) {
      showActionError(error)
    }
  }

  const handleRemoveDraftItem = async (itemId: number) => {
    if (!permissions.current.update || !check || currentDraftId.current !== check.id || removeDraftItem.isPending) return
    try {
      await removeDraftItem.mutateAsync({ id: check.id, itemId })
      toast.success('已从草稿中移除该商品')
    } catch (error) {
      showActionError(error)
    }
  }

  const handleCancel = async () => {
    if (!permissions.current.cancel || !check || currentDraftId.current !== check.id || cancelLocked || cancel.isPending) return
    try {
      setCancelLocked(true)
      await cancel.mutateAsync(check.id)
      onClose()
    } catch (error) {
      showActionError(error)
    } finally {
      setCancelLocked(false)
    }
  }

  const { rows, diffCount, uncountedCount } = useMemo(() => {
    const items = check?.items ?? []
    const diffs = items.filter(item => item.diffQty != null && item.diffQty !== 0)
    const uncounted = items.filter(item => item.actualQty == null)
    const filter = check?.status === 1 ? rowFilter : 'all'
    return {
      rows: filter === 'diff' ? diffs : filter === 'uncounted' ? uncounted : items,
      diffCount: diffs.length,
      uncountedCount: uncounted.length,
    }
  }, [check, rowFilter])

  return (
    <>
    <Dialog open={open} onOpenChange={(nextOpen) => { if (!nextOpen) requestClose() }}>
      <DialogContent className="fc-form-dialog max-w-6xl max-h-[90vh]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-3">
            盘点单详情
            {check && <SoftStatusLabel label={check.statusName} tone={STATUS_TONE[check.status] ?? 'draft'} />}
          </DialogTitle>
        </DialogHeader>
        <div className="fc-form-dialog-body space-y-4">
          {error && <QueryErrorState error={error} title={readTitle} onRetry={() => { void refetch() }} />}
          {!error && isLoading && <p role="status" className="text-center py-8 text-muted-foreground">加载中…</p>}
          {check && (
            <OrderDetailSections type="stockcheck" id={checkId || 0}>
            <div className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-x-6 gap-y-3 rounded-lg bg-muted/30 p-4 text-sm">
                <div><span className="text-muted-foreground">盘点单号：</span><span className="text-doc-code-strong">{check.checkNo}</span></div>
                <div><span className="text-muted-foreground">仓库：</span>{check.warehouseName || '—'}</div>
                <div><span className="text-muted-foreground">经办人：</span>{check.operatorName || '—'}</div>
                {check.scopeLocations && check.scopeLocations.length > 0 && (
                  <div className="col-span-full flex flex-wrap items-center gap-1.5">
                    <span className="text-muted-foreground">盘点库位：</span>
                    {check.scopeLocations.map((loc) => (
                      <span key={loc.id} className="rounded bg-background px-2 py-0.5 font-mono text-xs border border-border">
                        {loc.code}
                      </span>
                    ))}
                  </div>
                )}
                {check.remark && <div className="col-span-full"><span className="text-muted-foreground">备注：</span>{check.remark}</div>}
              </div>
              {check.mismatchRecords && check.mismatchRecords.length > 0 && (
                <div role="status" className="rounded-lg border border-warning/40 bg-warning/10 p-3.5 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-sm font-semibold text-warning-ink">
                      发现串位货异常（{check.mismatchRecords.length} 条）
                    </span>
                    <span className="text-xs text-warning-ink/85">
                      实物所在库位与系统登记库位不一致，请在 PDA「库内移库」核对并归正库位。
                    </span>
                  </div>
                  <div className="overflow-x-auto rounded-md border border-warning/30 bg-background">
                    <table className="w-full text-xs">
                      <thead className="bg-muted/40 text-muted-foreground">
                        <tr>
                          <th className="px-2.5 py-1.5 text-left">条码</th>
                          <th className="px-2.5 py-1.5 text-left">商品</th>
                          <th className="px-2.5 py-1.5 text-right">实盘数</th>
                          <th className="px-2.5 py-1.5 text-left">系统记录库位</th>
                          <th className="px-2.5 py-1.5 text-left">实际扫到库位</th>
                          <th className="px-2.5 py-1.5 text-left">扫码人</th>
                        </tr>
                      </thead>
                      <tbody>
                        {check.mismatchRecords.map((m) => (
                          <tr key={m.id} className="border-t border-border/60">
                            <td className="px-2.5 py-1.5 font-mono font-semibold">{m.barcode}</td>
                            <td className="px-2.5 py-1.5">{m.productCode} {m.productName}</td>
                            <td className="px-2.5 py-1.5 text-right tabular-nums">{m.countedQty}{m.unit}</td>
                            <td className="px-2.5 py-1.5 font-mono text-muted-foreground">{m.expectedLocationCode || '未上架'}</td>
                            <td className="px-2.5 py-1.5 font-mono font-semibold text-warning-ink">{m.scannedLocationCode || '—'}</td>
                            <td className="px-2.5 py-1.5 text-muted-foreground">{m.scannedByName || '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
              <div>
                {check.status === 0 && (
                  <div role="status" className="mb-3 rounded-lg border border-warning/30 bg-warning/10 px-3.5 py-2.5 text-xs text-warning-ink">
                    当前为<strong>盘点任务草稿</strong>，尚未下发至 PDA。请核对以下待盘商品（可移除不需要盘点的商品），确认无误后点击「确认下发」，系统将按最新在库数刷新账面并推送给 PDA 扫码盘点。
                  </div>
                )}
                {check.status === 1 && (
                  <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="盘点明细筛选">
                      {([
                        { key: 'all', label: `全部（${check.items?.length ?? 0}）` },
                        { key: 'diff', label: `仅看差异（${diffCount}）` },
                        { key: 'uncounted', label: `仅看未盘（${uncountedCount}）` },
                      ] as const).map(tab => (
                        <Button
                          key={tab.key}
                          type="button"
                          size="sm"
                          variant={rowFilter === tab.key ? 'secondary' : 'ghost'}
                          className="h-8 px-2.5 text-xs"
                          aria-pressed={rowFilter === tab.key}
                          onClick={() => setRowFilter(tab.key)}
                        >
                          {tab.label}
                        </Button>
                      ))}
                    </div>
                  </div>
                )}
                <div className="overflow-x-auto"><ReportTable className="w-full min-w-[680px] text-sm"><thead><tr>
                  <th className="min-w-48 px-3 py-2 text-left">商品</th>
                  <th className="w-20">单位</th>
                  <th className="w-32 text-right">账面数量</th>
                  <th className="w-44 text-right">实盘数量</th>
                  <th className="w-32 text-right">差异</th>
                  {isDraft && canUpdate && <th className="w-28">操作</th>}
                </tr></thead><tbody>
                {rows.length === 0 && (
                  <tr>
                    <td colSpan={isDraft && canUpdate ? 6 : 5} className="py-6 text-center text-sm text-muted-foreground">
                      {check.status === 0 ? '草稿内暂无盘点商品，可取消本草稿' : '当前筛选条件下无匹配明细'}
                    </td>
                  </tr>
                )}
                {rows.map(item => (
                    <tr key={item.id} className="border-b last:border-0">
                      <td className="px-3 py-3 align-top"><ProductIdentitySummary product={item} /></td>
                      <td className="text-sm text-muted-foreground">{item.unit || '—'}</td>
                      <td className="text-right text-sm tabular-nums">{item.bookQty}</td>
                      <td className="text-right">
                        <span className="text-sm tabular-nums block">
                          {item.actualQty ?? (check.status === 1 ? '待盘' : '—')}
                        </span>
                        {item.scanDriven && item.scannedContainerCount != null && (
                          <p className="text-xs text-muted-foreground">已扫 {item.scannedContainerCount} 个条码</p>
                        )}
                      </td>
                      <td className={`text-right text-sm font-medium tabular-nums ${item.diffQty!=null&&item.diffQty>0?'text-success-ink':item.diffQty!=null&&item.diffQty<0?'text-destructive-ink':''}`}>
                        {item.diffQty!=null ? (item.diffQty>0?'+':'')+item.diffQty.toFixed(2) : '—'}
                      </td>
                      {isDraft && canUpdate && <td>
                        <Button
                            variant="ghost"
                            size="sm"
                            className="h-7 px-2 text-xs text-destructive-ink hover:bg-destructive/10 hover:text-destructive-ink"
                            onClick={() => handleRemoveDraftItem(item.id)}
                            disabled={busy}
                          >移除</Button>
                      </td>}
                    </tr>
                ))}
              </tbody></ReportTable></div>
              </div>
            </div>
            </OrderDetailSections>
          )}
        </div>
        <DialogFooter className="gap-2">
          {isDraft && canCancel && (
            <Button variant="destructive" className="mr-auto" loading={cancel.isPending || cancelLocked} onClick={() => setCancelConfirm(true)} disabled={busy}>{cancel.isPending || cancelLocked ? '取消中…' : '取消草稿'}</Button>
          )}
          <Button variant="outline" onClick={requestClose} disabled={busy}>关闭</Button>
          {isDraft && canCreate && (
            <Button
              loading={confirmDraft.isPending}
              disabled={busy || !check?.items?.length}
              onClick={() => setConfirmDraftOpen(true)}
            >
              {confirmDraft.isPending ? '下发中…' : '确认下发'}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <ConfirmDialog
      open={isDraft && canCreate && confirmDraftOpen}
      title="确认下发盘点任务"
      description="下发前将按本仓当前在库库存条码刷新账面数量，确认后该盘点单将进入「进行中」并出现在 PDA 扫码盘点列表。"
      confirmText="确认下发"
      loading={confirmDraft.isPending}
      onConfirm={() => { setConfirmDraftOpen(false); void handleConfirmDraft() }}
      onCancel={() => setConfirmDraftOpen(false)}
    />
    <ConfirmDialog
      open={isDraft && canCancel && cancelConfirm}
      title="取消盘点草稿"
      description="确认取消这份盘点草稿？取消后不会下发至 PDA。"
      variant="destructive"
      confirmText="确认取消"
      loading={cancel.isPending || cancelLocked}
      onConfirm={() => { setCancelConfirm(false); void handleCancel() }}
      onCancel={() => setCancelConfirm(false)}
    />
    </>
  )
}
