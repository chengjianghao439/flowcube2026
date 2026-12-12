import { getApiClientBaseRevision } from '@/api/client'
import { useAuthStore } from '@/store/authStore'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { ReportTable } from '@/components/shared/ReportTable'
import { OrderDetailSections } from '@/components/shared/OrderDetailSections'
import { ProductIdentitySummary } from '@/components/shared/ProductIdentitySummary'
import { useState, useEffect, useId, useMemo, useRef, useContext } from 'react'
import { OrderFieldError } from '@/components/shared/OrderFieldError'
import { focusOrderEntryField } from '@/lib/orderEntryNavigation'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { useSectionActive } from '@/components/layout/SectionVisibilityContext'
import { toast } from '@/lib/toast'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { QueryClientContext } from '@tanstack/react-query'
import { approveCheckDiffApi, rejectCheckDiffApi } from '@/api/stockcheck'
import { useCheckDetail, useUpdateCheckItems, useSubmitCheck, useRefreshCheckItem, useConfirmCheckDraft, useRemoveCheckDraftItem, useCancelCheck } from '@/hooks/useStockCheck'
import { useProductQtyPolicies } from '@/hooks/useProductQtyPolicies'
import { qtyStep } from '@/lib/qtyStep'
import { confirmDirtyLeave } from '@/lib/unsavedChanges'
import type { CheckItem } from '@/types/stockcheck'

interface Props { open: boolean; onClose: () => void; checkId: number | null }
const EMPTY_RECORD: Record<number, string> = {}

interface ActualDraft {
  checkId: number
  actuals: Record<number, string>
  baseline: Record<number, string>
  fieldErrors: Record<number, string>
}

function showActionError(error: unknown) {
  const message = error instanceof Error ? error.message : ''
  toast.error(/[\u3400-\u9fff]/u.test(message) ? message : '操作失败，请检查网络后重试')
}

export default function CheckDetailDialog({ open, onClose, checkId }: Props) {
  const visible = useSectionActive()
  const { can } = usePermission()
  const canCreate = can(PERMISSIONS.STOCKCHECK_CREATE)
  const canUpdate = can(PERMISSIONS.STOCKCHECK_UPDATE)
  const canSubmit = can(PERMISSIONS.STOCKCHECK_SUBMIT)
  const canApprove = can(PERMISSIONS.STOCKCHECK_APPROVE)
  const canCancel = can(PERMISSIONS.STOCKCHECK_CANCEL)
  const permissions = useRef({ create: canCreate, update: canUpdate, submit: canSubmit, cancel: canCancel })
  permissions.current = { create: canCreate, update: canUpdate, submit: canSubmit, cancel: canCancel }
  const submitting = useRef(false)
  const formRef = useRef<HTMLDivElement>(null)
  const errorPrefix = useId()
  const [formError, setFormError] = useState('')
  const { data: loadedCheck, isLoading, error, refetch } = useCheckDetail(checkId || 0, open && visible)
  const check = !error && loadedCheck?.id === checkId ? loadedCheck : undefined
  const visibleId = useRef<number | null>(null)
  visibleId.current = open && visible ? checkId : null
  const currentEditableId = useRef<number | null>(null)
  currentEditableId.current = visible && open && check?.status === 1 ? check.id : null
  const currentDraftId = useRef<number | null>(null)
  currentDraftId.current = visible && open && check?.status === 0 ? check.id : null
  const currentCancelableId = useRef<number | null>(null)
  currentCancelableId.current = visible && open && [0, 1, 4, 5].includes(Number(check?.status)) ? check!.id : null
  const isDraft = currentDraftId.current !== null
  const isAwaitingErpApproval = visible && open && check?.status === 4
  const isApprovedForPda = visible && open && check?.status === 5
  const canOperate = currentEditableId.current !== null
  const canCancelCurrent = currentCancelableId.current !== null
  const [approvingDiff, setApprovingDiff] = useState(false)
  const [rejectingDiff, setRejectingDiff] = useState(false)
  const qc = useContext(QueryClientContext)
  const readStatus = (error as { status?: number; response?: { status?: number } } | null)?.status
    ?? (error as { response?: { status?: number } } | null)?.response?.status
  const readTitle = readStatus === 403 ? '无权查看盘点单' : readStatus === 404 ? '盘点单不存在或已删除' : '盘点单读取失败'
  const updateItems = useUpdateCheckItems()
  const submit = useSubmitCheck()
  const refreshItem = useRefreshCheckItem()
  const confirmDraft = useConfirmCheckDraft()
  const removeDraftItem = useRemoveCheckDraftItem()
  const cancel = useCancelCheck()
  const [draft, setDraft] = useState<ActualDraft | null>(null)
  const currentDraft = draft?.checkId === checkId ? draft : null
  const actuals = currentDraft?.actuals ?? EMPTY_RECORD
  const fieldErrors = currentDraft?.fieldErrors ?? EMPTY_RECORD
  // 「只能整数」的商品把实盘数量框的 step 切成 1（迁移 254）
  const allowDecimalOf = useProductQtyPolicies((check?.items ?? []).map(i => i.productId))
  const [submitConfirm, setSubmitConfirm] = useState(false)
  const [confirmDraftOpen, setConfirmDraftOpen] = useState(false)
  const [cancelConfirm, setCancelConfirm] = useState(false)
  const [submitLocked, setSubmitLocked] = useState(false)
  const [cancelLocked, setCancelLocked] = useState(false)
  const [rowFilter, setRowFilter] = useState<'all' | 'diff' | 'uncounted'>('all')
  useEffect(() => {
    if(check?.items) {
      setDraft(previous => {
        if (previous?.checkId === check.id && Object.entries(previous.baseline).some(([id, value]) => (previous.actuals[Number(id)] ?? '') !== value)) return previous
        const values: Record<number, string> = {}, baseline: Record<number, string> = {}
        check.items!.forEach(item => {
          values[item.id] = item.actualQty != null ? String(item.actualQty) : ''
          if (!item.scanDriven) baseline[item.id] = values[item.id]
        })
        return { checkId: check.id, actuals: values, baseline, fieldErrors: {} }
      })
    }
  }, [check])

  useEffect(() => {
    setSubmitConfirm(false)
    setConfirmDraftOpen(false)
    setCancelConfirm(false)
    setFormError('')
    setRowFilter('all')
  }, [checkId, error, open, check?.status])

  function setActuals(update: (previous: Record<number, string>) => Record<number, string>) {
    setDraft(previous => previous?.checkId === checkId ? { ...previous, actuals: update(previous.actuals) } : previous)
  }
  function setFieldErrors(update: (previous: Record<number, string>) => Record<number, string>) {
    setDraft(previous => previous?.checkId === checkId ? { ...previous, fieldErrors: update(previous.fieldErrors) } : previous)
  }

  function parseActualQty(raw: string) {
    if (raw.trim() === '') return 0
    const parsed = Number.parseFloat(raw)
    return Number.isFinite(parsed) ? parsed : Number.NaN
  }

  const hasUnsavedChanges = useMemo(() => {
    if (!currentDraft) return false
    return Object.entries(currentDraft.baseline).some(([id, value]) => (currentDraft.actuals[Number(id)] ?? '') !== value)
  }, [currentDraft])

  function validateActuals() {
    if (!check?.items?.length) return { ok: true as const, items: [] as { id: number; actualQty: number }[] }
    const cleared = check.items.find(i => !i.scanDriven && currentDraft?.baseline[i.id] && !actuals[i.id]?.trim())
    if (cleared) return { ok: false as const, itemId: cleared.id, message: '原有实盘数量已清空，请填写盘点结果' }
    const firstFieldError = check.items.find(item => !item.scanDriven && fieldErrors[item.id])
    if (firstFieldError) return { ok: false as const, itemId: firstFieldError.id, message: fieldErrors[firstFieldError.id] }
    // 2026-09-17 验收修复（G-13）：只提交用户真正填写的行。
    // 此前对每个非扫码行都调用 parseActualQty('')，而空值被当作 0，于是「保存实盘数」
    // 会把整单未填写行写成实盘 0（差异 = -账面量），提交后会把全仓库存按盘亏清零
    // ——全盘单实测一次写入 1,553 行 0。留空必须保持 NULL（= 未盘），不能等同「实盘 0」。
    const items = check.items
      .filter(i => !i.scanDriven)
      .map(i => ({ id: i.id, raw: String(actuals[i.id] ?? '').trim() }))
      .filter(i => i.raw !== '')
      .map(i => ({ id: i.id, actualQty: parseActualQty(i.raw) }))
    const invalid = items.find(i => Number.isNaN(i.actualQty) || i.actualQty < 0)
    if (invalid) {
      return { ok: false as const, itemId: invalid.id, message: '实盘数量必须为大于或等于 0 的数字' }
    }
    if (!items.length) {
      // 全部明细由 PDA 扫码盘点时没有任何"手工填写行"，但这并不代表单据是空的：
      // 实盘数量已经由扫码确定（后端按扫码集合派生 actual_qty）。此前这里一律报
      // 「请至少填写一行实盘数量」，导致**纯 PDA 扫码完成的盘点单在 ERP 永远提交不了**
      //（2026-09-17 验收续测发现），盘点链断在最后一步。
      const scannedRows = check.items.filter(i => i.scanDriven && i.actualQty != null)
      if (scannedRows.length) return { ok: true as const, items }
      return { ok: false as const, itemId: null, message: '请至少填写一行实盘数量' }
    }
    return { ok: true as const, items }
  }

  function showValidationError(message: string, itemId: number | null) {
    setRowFilter('all')
    if (itemId !== null) {
      setFieldErrors(previous => ({ ...previous, [itemId]: message }))
      focusOrderEntryField(formRef.current, `actual-${itemId}`)
    } else {
      setFormError(message)
      const first = check?.items?.find(item => !item.scanDriven)
      focusOrderEntryField(formRef.current, first ? `actual-${first.id}` : 'actuals')
    }
  }

  function handleActualChange(itemId: number, raw: string) {
    setFormError('')
    if (raw === '') {
      setActuals(prev => ({ ...prev, [itemId]: '' }))
      setFieldErrors(prev => ({ ...prev, [itemId]: '' }))
      return
    }

    const parsed = Number(raw)
    if (!Number.isFinite(parsed)) {
      setFieldErrors(prev => ({ ...prev, [itemId]: '请输入合法数字' }))
      return
    }
    if (parsed < 0) {
      setFieldErrors(prev => ({ ...prev, [itemId]: '实盘数量不能为负数' }))
      return
    }

    setActuals(prev => ({ ...prev, [itemId]: raw }))
    setFieldErrors(prev => ({ ...prev, [itemId]: '' }))
  }

  function requestClose() {
    if (submitLocked || cancelLocked || updateItems.isPending || submit.isPending || cancel.isPending || confirmDraft.isPending || removeDraftItem.isPending) return
    confirmDirtyLeave({
      isDirty: hasUnsavedChanges,
      willNavigate: false,
      proceed: () => { setDraft(null); onClose() },
    })
  }

  const handleSubmit = async () => {
    if(!permissions.current.submit || submitting.current || updateItems.isPending || !check || currentEditableId.current !== check.id || submitLocked || submit.isPending) return
    const validation = validateActuals()
    if (!validation.ok) {
      showValidationError(validation.message, validation.itemId)
      return
    }
    try {
      const generation = useAuthStore.getState().sessionGeneration
      const revision = getApiClientBaseRevision()
      const current = () => currentEditableId.current === check.id && permissions.current.submit
        && revision === getApiClientBaseRevision() && generation === useAuthStore.getState().sessionGeneration
      submitting.current = true
      setSubmitLocked(true)
      if (hasUnsavedChanges) {
        if (!canUpdate) throw new Error('保存实盘数需要盘点编辑权限')
        await updateItems.mutateAsync({ id: check.id, items: validation.items })
        if (!current()) return
        setDraft(previous => previous?.checkId === check.id ? { ...previous, baseline: { ...previous.baseline, ...Object.fromEntries(validation.items.map(item => [item.id, actuals[item.id] ?? ''])) } } : previous)
      }
      await submit.mutateAsync(check.id)
      if (visibleId.current === check.id && revision === getApiClientBaseRevision() && generation === useAuthStore.getState().sessionGeneration) onClose()
    } catch (error) {
      showActionError(error)
    } finally {
      submitting.current = false
      setSubmitLocked(false)
    }
  }

  // 盘点期间该商品发生过出入库时（提交会被后端 409 拦截），刷新该行账面数并要求重盘
  const handleRefreshItem = async (itemId: number) => {
    if (!permissions.current.update || submitting.current || !check || currentEditableId.current !== check.id || refreshItem.isPending) return
    try {
      const data = await refreshItem.mutateAsync({ id: check.id, itemId })
      setDraft(previous => previous?.checkId === check.id ? {
        ...previous,
        actuals: { ...previous.actuals, [itemId]: '' },
        baseline: { ...previous.baseline, [itemId]: '' },
        fieldErrors: { ...previous.fieldErrors, [itemId]: '' },
      } : previous)
      toast.success(`「${data.productName}」账面已刷新为 ${data.bookQty}，请重新盘点该商品`)
    } catch (error) {
      showActionError(error)
    }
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

  const handleApproveDiff = async () => {
    if (!canApprove || !check || !isAwaitingErpApproval || approvingDiff) return
    setApprovingDiff(true)
    try {
      await approveCheckDiffApi(check.id)
      toast.success('已确认盘点结果，请仓库在 PDA「扫码盘点」执行落账')
      void qc?.invalidateQueries({ queryKey: ['stockcheck'] })
      void refetch()
    } catch (error) {
      showActionError(error)
    } finally {
      setApprovingDiff(false)
    }
  }

  const handleRejectDiff = async () => {
    if (!canApprove || !check || !isAwaitingErpApproval || rejectingDiff) return
    setRejectingDiff(true)
    try {
      await rejectCheckDiffApi(check.id, 'ERP 复核驳回，请重新扫码盘点')
      toast.success('已驳回盘点结果，退回 PDA 重新盘点')
      void qc?.invalidateQueries({ queryKey: ['stockcheck'] })
      void refetch()
    } catch (error) {
      showActionError(error)
    } finally {
      setRejectingDiff(false)
    }
  }

  const handleCancel = async () => {
    if(!permissions.current.cancel || submitting.current || !check || currentCancelableId.current !== check.id || cancelLocked || cancel.isPending) return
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

  const rowMeta = useMemo(() => {
    const items = check?.items ?? []
    return items.map((item: CheckItem) => {
      const actualRaw = actuals[item.id]
      const actual = actualRaw !== '' && actualRaw !== undefined ? parseFloat(actualRaw) : null
      const hasError = !!fieldErrors[item.id]
      const diff = item.scanDriven || check?.status !== 1
        ? (item.diffQty ?? null)
        : (actual != null && !hasError ? actual - item.bookQty : null)
      const isUncounted = item.scanDriven
        ? item.actualQty == null
        : (actualRaw ?? '').trim() === ''
      const isDiff = diff != null && diff !== 0
      return { item, hasError, diff, isUncounted, isDiff }
    })
  }, [check?.items, check?.status, actuals, fieldErrors])

  const diffCount = useMemo(() => rowMeta.filter(r => r.isDiff).length, [rowMeta])
  const uncountedCount = useMemo(() => rowMeta.filter(r => r.isUncounted).length, [rowMeta])
  const uncountedManualItems = useMemo(
    () => rowMeta.filter(r => !r.item.scanDriven && r.isUncounted).map(r => r.item),
    [rowMeta],
  )
  const visibleRows = useMemo(() => {
    if (check?.status !== 1 || rowFilter === 'all') return rowMeta
    if (rowFilter === 'diff') return rowMeta.filter(r => r.isDiff)
    return rowMeta.filter(r => r.isUncounted)
  }, [check?.status, rowFilter, rowMeta])

  function handleFillUncountedByBook() {
    if (!canOperate || !canUpdate || !uncountedManualItems.length) return
    setFormError('')
    setActuals(prev => {
      const next = { ...prev }
      for (const item of uncountedManualItems) {
        if ((next[item.id] ?? '').trim() === '') next[item.id] = String(item.bookQty)
      }
      return next
    })
    setFieldErrors(prev => {
      const next = { ...prev }
      for (const item of uncountedManualItems) next[item.id] = ''
      return next
    })
    toast.success(`已按账面填充 ${uncountedManualItems.length} 项未录明细`)
  }

  return (
    <>
    <Dialog open={open} onOpenChange={(nextOpen) => { if (!nextOpen) requestClose() }}>
      <DialogContent className="fc-form-dialog max-w-6xl max-h-[90vh]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-3">
            盘点单详情
            {check && <SoftStatusLabel label={check.statusName} tone={check.status===0?'draft':check.status===1?'active':check.status===2?'success':'danger'} />}
          </DialogTitle>
        </DialogHeader>
        <div ref={formRef} className="fc-form-dialog-body space-y-4">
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
              <div data-entry-field="actuals" tabIndex={-1}>
                <OrderFieldError className="mb-2">{formError}</OrderFieldError>
                {check.status === 0 && (
                  <div role="status" className="mb-3 rounded-lg border border-warning/30 bg-warning/10 px-3.5 py-2.5 text-xs text-warning-ink">
                    当前为<strong>盘点任务草稿</strong>，尚未下发至 PDA。请核对以下待盘商品（可移除不需要盘点的商品），确认无误后点击「确认下发」，系统将按最新在库数刷新账面并推送给 PDA 扫码盘点。
                  </div>
                )}
                {check.status === 1 && (
                  <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="盘点明细筛选">
                      {([
                        { key: 'all', label: `全部（${rowMeta.length}）` },
                        { key: 'diff', label: `仅看差异（${diffCount}）` },
                        { key: 'uncounted', label: `仅看未录（${uncountedCount}）` },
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
                    {canUpdate && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-8 text-xs"
                        disabled={!uncountedManualItems.length || submitLocked || submit.isPending}
                        onClick={handleFillUncountedByBook}
                      >
                        一键按账面填充
                      </Button>
                    )}
                  </div>
                )}
                <div className="overflow-x-auto"><ReportTable className="w-full min-w-[680px] text-sm"><thead><tr>
                  <th className="min-w-48 px-3 py-2 text-left">商品</th>
                  <th className="w-20">单位</th>
                  <th className="w-32 text-right">账面数量</th>
                  <th className="w-44 text-right">实盘数量</th>
                  <th className="w-32 text-right">差异</th>
                  {(check.status === 0 || check.status === 1) && <th className="w-28">操作</th>}
                </tr></thead><tbody>
                {visibleRows.length === 0 && (
                  <tr>
                    <td colSpan={(check.status === 0 || check.status === 1) ? 6 : 5} className="py-6 text-center text-sm text-muted-foreground">
                      {check.status === 0 ? '草稿内暂无盘点商品，可取消本草稿' : '当前筛选条件下无匹配明细'}
                    </td>
                  </tr>
                )}
                {visibleRows.map(({ item, hasError, diff }) => (
                    <tr key={item.id} className="border-b last:border-0">
                      <td className="px-3 py-3 align-top"><ProductIdentitySummary product={item} /></td>
                      <td className="text-sm text-muted-foreground">{item.unit || '—'}</td>
                      <td className="text-right text-sm tabular-nums">{item.bookQty}</td>
                      <td className="text-right">
                        {item.scanDriven ? (
                          <div className="space-y-0.5 text-right">
                            <span className="text-sm tabular-nums block">
                              {item.actualQty!=null ? `${item.actualQty}（扫码）` : <span className="text-muted-foreground">待 PDA 扫码</span>}
                            </span>
                            <p className="text-xs text-muted-foreground">PDA 扫码盘点 · 已扫 {item.scannedContainerCount ?? 0} 个条码</p>
                          </div>
                        ) : check.status===1 && canUpdate ? (
                          <div className="space-y-1 text-left" data-entry-field={`actual-${item.id}`}>
                            <Input quantity
                              onQuantityError={message => setFieldErrors(previous => ({ ...previous, [item.id]: message ?? '' }))}
                              disabled={submitLocked || submit.isPending}
                              type="number"
                              min="0"
                              step={qtyStep(allowDecimalOf(item.productId))}
                              className="h-9 text-right text-sm tabular-nums" aria-label={`${item.productName}实盘数量`}
                              value={actuals[item.id]??''}
                              onChange={(e: React.ChangeEvent<HTMLInputElement>)=>handleActualChange(item.id, e.target.value)}
                              aria-invalid={hasError}
                              aria-describedby={hasError ? `${errorPrefix}-${item.id}-error` : undefined}
                            />
                            <OrderFieldError id={`${errorPrefix}-${item.id}-error`}>{fieldErrors[item.id]}</OrderFieldError>
                          </div>
                        ) : (
                          <span className="text-sm tabular-nums block">{item.actualQty ?? '—'}</span>
                        )}
                      </td>
                      <td className={`text-right text-sm font-medium tabular-nums ${diff!=null&&diff>0?'text-success-ink':diff!=null&&diff<0?'text-destructive-ink':''}`}>
                        {diff!=null ? (diff>0?'+':'')+diff.toFixed(2) : '—'}
                      </td>
                      {(check.status === 0 || check.status === 1) && <td>
                        {check.status === 0 && canUpdate && (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-7 px-2 text-xs text-destructive-ink hover:bg-destructive/10 hover:text-destructive-ink"
                            onClick={() => handleRemoveDraftItem(item.id)}
                            disabled={removeDraftItem.isPending || confirmDraft.isPending}
                          >移除</Button>
                        )}
                        {check.status===1 && canUpdate && (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-7 px-2 text-xs text-muted-foreground"
                            title="盘点期间该商品发生过出入库时，刷新账面数并重盘"
                            onClick={() => handleRefreshItem(item.id)}
                            disabled={refreshItem.isPending}
                          >刷新账面</Button>
                        )}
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
          {canCancelCurrent && canCancel && (
            <Button variant="destructive" className="mr-auto" loading={cancel.isPending || cancelLocked} onClick={() => setCancelConfirm(true)} disabled={submitLocked || cancel.isPending || cancelLocked || confirmDraft.isPending}>{cancel.isPending || cancelLocked ? '取消中…' : isDraft ? '取消草稿' : '取消盘点'}</Button>
          )}
          <Button variant="outline" onClick={requestClose} disabled={submitLocked || cancelLocked || updateItems.isPending || submit.isPending || cancel.isPending || confirmDraft.isPending}>关闭</Button>
          {isDraft && canCreate && (
            <Button
              loading={confirmDraft.isPending}
              disabled={confirmDraft.isPending || removeDraftItem.isPending || !(check?.items?.length)}
              onClick={() => setConfirmDraftOpen(true)}
            >
              {confirmDraft.isPending ? '下发中…' : '确认下发'}
            </Button>
          )}
          {canOperate && (
            <span className="text-xs text-muted-foreground">
              实盘由 PDA 扫码登记并提交 ERP 确认，ERP 不直接手填或改库
            </span>
          )}
          {isApprovedForPda && (
            <span className="text-xs font-medium text-success-ink">
              ERP 已确认，待仓库在 PDA「扫码盘点」执行落账
            </span>
          )}
          {isAwaitingErpApproval && canApprove && (
            <>
              <Button variant="outline" loading={rejectingDiff} disabled={approvingDiff || rejectingDiff} onClick={() => { void handleRejectDiff() }}>
                {rejectingDiff ? '驳回中…' : '驳回重盘'}
              </Button>
              <Button loading={approvingDiff} disabled={approvingDiff || rejectingDiff} onClick={() => { void handleApproveDiff() }}>
                {approvingDiff ? '确认中…' : '确认盘点结果（转 PDA 执行）'}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <ConfirmDialog
      open={canOperate && canSubmit && submitConfirm}
      title="确认提交盘点"
      description="将批量调整库存至实盘数量，此操作不可撤销。"
      confirmText="确认提交"
      loading={submit.isPending || submitLocked}
      onConfirm={() => { setSubmitConfirm(false); void handleSubmit() }}
      onCancel={() => setSubmitConfirm(false)}
    />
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
      open={canCancelCurrent && canCancel && cancelConfirm}
      title={isDraft ? '取消盘点草稿' : '取消盘点'}
      description={isDraft ? '确认取消这份盘点草稿？取消后不会下发至 PDA。' : '确认取消本次盘点？'}
      variant="destructive"
      confirmText="确认取消"
      loading={cancel.isPending || cancelLocked}
      onConfirm={() => { setCancelConfirm(false); void handleCancel() }}
      onCancel={() => setCancelConfirm(false)}
    />
    </>
  )
}
