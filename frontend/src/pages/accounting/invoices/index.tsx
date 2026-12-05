import { amount } from '@/lib/format'
import ListSummary from '@/components/shared/ListSummary'
import { DatePicker } from '@/components/shared/DatePicker'
/**
 * 发票管理（文档 10 · Phase 3）
 * 进项/销项发票池 + 录入 + 认证/抵扣/红冲台账。发票与业务单弱关联，税额只在凭证映射时拆分。
 * 前端不算会计（税额拆分/凭证一律后端）；本页仅按税率给录入做价税辅助计算。
 */
import { useMemo, useState, useEffect, useId, useCallback, useContext, useRef } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { TabPathContext } from '@/components/layout/TabPathContext'
import { QueryChips } from '@/components/shared/QueryChips'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import PageHeader from '@/components/shared/PageHeader'
import DataTable from '@/components/shared/DataTable'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import TableActionsMenu from '@/components/shared/TableActionsMenu'
import { OrderStatusFilter } from '@/components/shared/OrderStatusFilter'
import { toast } from '@/lib/toast'
import { formatDisplayDate, todayYmd } from '@/lib/dateTime'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { useDialogDraftGuard } from '@/hooks/useDialogDraftGuard'
import { EditModeBadge, UnsavedBadge } from '@/components/shared/EditModeBadge'
import { useInvoices, useCreateInvoice, useUpdateInvoice, useChangeInvoiceStatus, useDeleteInvoice } from '@/hooks/useInvoices'
import type { ApiClientError } from '@/api/client'
import type { TableColumn } from '@/types'
import { INVOICE_STATUS_LABELS, type Invoice, type CreateInvoiceParams } from '@/types/accounting'
import InvoiceQueryDialog, { type InvoiceQueryValues } from './InvoiceQueryDialog'

const PAGE_SIZE = 20
// 统一走 lib/format 的 amount（会计口径：千分位 + 两位小数、不带 ¥）
const m = amount
const TAX_RATES = [0.13, 0.09, 0.06, 0.03, 0.01, 0]
const statusTone = (type: number, status: number) => {
  if (type === 1) return status === 4 ? 'danger' : status === 3 ? 'success' : status === 2 ? 'active' : 'warning'
  return status === 2 ? 'danger' : 'success'
}

// ─── 录入/编辑弹窗 ─────────────────────────────────────────────────────────────
function InvoiceDialog({ open, invoiceType, edit, onClose }: { open: boolean; invoiceType: number; edit: Invoice | null; onClose: () => void }) {
  const qc = useQueryClient()
  const { mutate: create, isPending: creating } = useCreateInvoice()
  const { mutate: update, isPending: updating } = useUpdateInvoice()
  const inputId = useId()
  const [f, setF] = useState({
    invoiceCode: '', invoiceNo: '', partyName: '', partyTaxNo: '',
    withTax: '', taxRate: '0.13', invoiceDate: todayYmd(), sourceType: '', sourceNo: '', remark: '',
  })
  // 版本冲突（迁移 263）：**保留弹窗与草稿**，只做提示，由用户复制后关闭重开核对。
  const [conflict, setConflict] = useState(false)
  const [duplicate, setDuplicate] = useState(false)
  const [baseline, setBaseline] = useState(f)
  // 日期手输先保存在控件内，未 blur 前也属于未保存输入。
  const [inputDirty, setInputDirty] = useState(false)
  const dirty = inputDirty || JSON.stringify(f) !== JSON.stringify(baseline)
  const draft = useDialogDraftGuard({ open, identity: `${invoiceType}:${edit?.id ?? 'new'}`, dirty, pending: creating || updating, onClose })
  const isPending = draft.locked
  // 依赖刻意只认 open、invoiceType 与 edit?.id：edit 是 React Query 每次 refetch 都重建的对象引用，
  // 整体入依赖会让后台刷新在用户填写途中重置表单；只有换了一条发票（id 变）才该重填。
  useEffect(() => {
    if (!open) return
    // 每次**真正重建表单**（打开 / 换编辑对象 / 转录入）都清掉上一次的冲突提示，
    // 否则手动关闭重开或转"录入"会带着旧冲突条。
    setConflict(false); setDuplicate(false); setInputDirty(false)
    const next = edit ? {
      invoiceCode: edit.invoiceCode ?? '', invoiceNo: edit.invoiceNo ?? '', partyName: edit.partyName, partyTaxNo: edit.partyTaxNo ?? '',
      withTax: String(edit.amountWithTax), taxRate: String(edit.taxRate), invoiceDate: formatDisplayDate(edit.invoiceDate, ''), sourceType: edit.sourceType ?? '', sourceNo: edit.sourceNo ?? '', remark: edit.remark ?? '',
    } : { invoiceCode: '', invoiceNo: '', partyName: '', partyTaxNo: '', withTax: '', taxRate: '0.13', invoiceDate: todayYmd(), sourceType: '', sourceNo: '', remark: '' }
    setF(next); setBaseline(next)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 打开/切换发票时建立基线，同 id 刷新不得覆盖草稿
  }, [open, edit?.id, invoiceType])

  const withTax = Number(f.withTax) || 0
  const rate = Number(f.taxRate) || 0
  const taxAmount = Math.round((withTax - withTax / (1 + rate)) * 100) / 100
  const noTax = Math.round((withTax - taxAmount) * 100) / 100

  function submit() {
    const submission = draft.beginSubmit()
    if (!submission) return
    setDuplicate(false)
    const d: CreateInvoiceParams = {
      invoiceType, invoiceCode: f.invoiceCode || null, invoiceNo: f.invoiceNo.trim(), partyName: f.partyName.trim(), partyTaxNo: f.partyTaxNo || null,
      amountNoTax: noTax, taxRate: rate, taxAmount, amountWithTax: withTax, invoiceDate: f.invoiceDate,
      ...(f.sourceType ? { sourceType: f.sourceType } : {}),
      sourceNo: f.sourceNo || null, remark: f.remark || null,
      ...(edit ? { revision: edit.revision } : {}),
    }
    if (edit) update({ id: edit.id, d }, {
      onSuccess: () => { if (submission.finish()) { toast.success('已保存'); onClose() } },
      // 并发编辑冲突（迁移 263）：这张票已被他人改过。**保留弹窗与草稿**，只做两件事——
      // 失效列表（**异步**，不是立刻就有新数据）+ 置冲突提示（提示用户先复制、关闭、等刷新完成后再重开核对）；
      // **不**自动关闭弹窗、**不**自动重试、**不**把新版本 merge 进旧草稿（避免"新版本 + 旧草稿"）。
      // **提示不在这里发**：全局拦截器已对 409 统一 `toast.error(后端 message)`，本地再 toast 会双重报错。
      onError: (e: unknown) => {
        if (!submission.finish()) return
        const code = (e as { code?: string } | null)?.code
        if (code === 'INVOICE_DUP') setDuplicate(true)
        if (code === 'INVOICE_CONCURRENT_MODIFIED') {
          // **保留弹窗与草稿**：只失效列表并给内联提示；由用户先复制、关闭、等刷新完成后重开核对。
          // 不自动关闭弹窗、不自动重试、不把新版本 merge 进旧草稿（避免"新版本 + 旧草稿"）。
          qc.invalidateQueries({ queryKey: ['acct-invoices'] })
          setConflict(true)
        }
      },
    })
    else create(d, {
      onSuccess: () => { if (submission.finish()) { toast.success('发票已录入'); onClose() } },
      onError: (e: unknown) => {
        if (submission.finish() && (e as { code?: string } | null)?.code === 'INVOICE_DUP') setDuplicate(true)
      },
    })
  }

  const typeName = invoiceType === 1 ? '进项' : '销项'
  return (
    <>
    <Dialog open={open} onOpenChange={v => { if (!v) draft.requestClose() }}>
      <DialogContent ref={draft.contentRef} onFocusCapture={draft.rememberFocus} onInputCapture={() => { if (draft.canEdit()) setInputDirty(true) }} className="fc-form-dialog sm:max-w-2xl">
        {/* 编辑态与默认（录入）态一眼可分 */}
        <DialogHeader description={<>
          {conflict && <span role="alert"><span className="font-medium text-destructive-ink">本次修改未保存（该发票已被他人修改）</span> 当前填写内容仍在。请先复制需要保留的内容，再关闭本弹窗、等列表刷新完成后重新打开，核对最新内容后再提交。 </span>}
          {duplicate && <span role="alert" className="block text-destructive-ink">这张发票已登记，本次未保存。请核对原票、票号和往来单位。</span>}
          {edit ? <>正在编辑：<span className="font-medium text-foreground">{f.invoiceNo ? `发票号 ${f.invoiceNo}` : `#${edit.id}`}{f.partyName ? ` · ${f.partyName}` : ''}</span></> : !conflict && '填写发票资料、往来单位与金额。'}
        </>}>
          <DialogTitle className="flex flex-wrap items-center gap-2">
            {edit ? '编辑' : '录入'}{typeName}发票
            {edit && <EditModeBadge />}
            <UnsavedBadge show={dirty} />
          </DialogTitle>

        </DialogHeader>
        <div className="fc-form-dialog-body grid grid-cols-1 gap-4 py-1 sm:grid-cols-2">
          <div className="space-y-1.5"><Label htmlFor={`${inputId}-invoiceCode`}>发票代码</Label><Input id={`${inputId}-invoiceCode`} value={f.invoiceCode} onChange={e => setF(s => ({ ...s, invoiceCode: e.target.value }))} disabled={isPending} className="font-mono" /></div>
          <div className="space-y-1.5"><Label htmlFor={`${inputId}-invoiceNo`}>发票号码 <span className="text-destructive-ink">*</span></Label><Input id={`${inputId}-invoiceNo`} value={f.invoiceNo} onChange={e => setF(s => ({ ...s, invoiceNo: e.target.value }))} disabled={isPending} className="font-mono" /></div>
          <div className="space-y-1.5 sm:col-span-2"><Label htmlFor={`${inputId}-partyName`}>{invoiceType === 1 ? '供应商' : '客户'} <span className="text-destructive-ink">*</span></Label><Input id={`${inputId}-partyName`} value={f.partyName} onChange={e => setF(s => ({ ...s, partyName: e.target.value }))} disabled={isPending} /></div>
          <div className="space-y-1.5 sm:col-span-2"><Label htmlFor={`${inputId}-partyTaxNo`}>对方纳税人识别号</Label><Input id={`${inputId}-partyTaxNo`} value={f.partyTaxNo} onChange={e => setF(s => ({ ...s, partyTaxNo: e.target.value }))} disabled={isPending} className="font-mono" /></div>
          <div className="space-y-1.5"><Label htmlFor={`${inputId}-withTax`}>价税合计 <span className="text-destructive-ink">*</span></Label><Input id={`${inputId}-withTax`} type="number" placeholder="正数蓝字 / 负数红字" value={f.withTax} onChange={e => setF(s => ({ ...s, withTax: e.target.value }))} disabled={isPending} className="text-right tabular-nums" /></div>
          <div className="space-y-1.5">
            <Label htmlFor={`${inputId}-taxRate`}>税率</Label>
            <Select value={f.taxRate} onValueChange={v => { if (draft.canEdit()) setF(s => ({ ...s, taxRate: v })) }} disabled={isPending}>
              <SelectTrigger id={`${inputId}-taxRate`} className="h-9"><SelectValue /></SelectTrigger>
              <SelectContent>{TAX_RATES.map(r => <SelectItem key={r} value={String(r)}>{(r * 100).toFixed(0)}%</SelectItem>)}</SelectContent>
            </Select>
          </div>
          <div className="flex flex-wrap items-center justify-around gap-2 rounded-[var(--radius-button)] bg-[hsl(var(--surface-subtle))] px-3 py-2 text-sm sm:col-span-2">
            <span>不含税 <span className="tabular-nums font-medium">{m(noTax)}</span></span>
            <span>税额 <span className="tabular-nums font-medium">{m(taxAmount)}</span></span>
            <span>价税合计 <span className="tabular-nums font-medium">{m(withTax)}</span></span>
          </div>
          <div className="space-y-1.5"><Label htmlFor={`${inputId}-invoiceDate`}>开票日期 <span className="text-destructive-ink">*</span></Label><DatePicker id={`${inputId}-invoiceDate`} value={f.invoiceDate} onChange={v => { if (draft.canEdit()) setF(s => ({ ...s, invoiceDate: v })) }} disabled={isPending} /></div>
          <div className="space-y-1.5"><Label htmlFor={`${inputId}-sourceNo`}>关联单号（选填）</Label><Input id={`${inputId}-sourceNo`} value={f.sourceNo} onChange={e => setF(s => ({ ...s, sourceNo: e.target.value }))} disabled={isPending} placeholder={invoiceType === 1 ? '采购单/费用单/固资编号' : '销售单号'} /></div>
          {invoiceType === 1 && (
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor={`${inputId}-sourceType`}>进项来源类型（选填，非采购单可标明费用/运费/固资）</Label>
              <Select value={f.sourceType || 'auto'} onValueChange={v => { if (draft.canEdit()) setF(s => ({ ...s, sourceType: v === 'auto' ? '' : v })) }} disabled={isPending}>
                <SelectTrigger id={`${inputId}-sourceType`} className="h-9"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="auto">默认（按采购单号自动匹配）</SelectItem>
                  <SelectItem value="expense">费用报销专票</SelectItem>
                  <SelectItem value="freight">物流运费专票</SelectItem>
                  <SelectItem value="fixed_asset">固定资产专票</SelectItem>
                </SelectContent>
              </Select>
            </div>
          )}
          <div className="space-y-1.5 sm:col-span-2"><Label htmlFor={`${inputId}-remark`}>备注</Label><Input id={`${inputId}-remark`} value={f.remark} onChange={e => setF(s => ({ ...s, remark: e.target.value }))} disabled={isPending} /></div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={draft.requestClose} disabled={isPending}>取消</Button>
          <Button onClick={submit} disabled={isPending || !f.invoiceNo.trim() || !f.partyName.trim() || withTax === 0}>{isPending ? '保存中…' : (edit ? '保存修改' : '保存')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <ConfirmDialog {...draft.discardProps} />
    </>
  )
}

// ─── 主页面 ───────────────────────────────────────────────────────────────────
export default function InvoicesPage() {
  const { can } = usePermission()
  const tabPath = useContext(TabPathContext)
  const rawSearch = (tabPath?.includes('?') ? tabPath.slice(tabPath.indexOf('?')) : '')
    || (typeof window !== 'undefined' ? (window.location.search || (window.location.hash.includes('?') ? window.location.hash.slice(window.location.hash.indexOf('?')) : '')) : '')
  const canManage = can(PERMISSIONS.INVOICE_MANAGE)
  const [invoiceType, setInvoiceType] = useState(1)
  const [keyword, setKeyword] = useState('')
  const [status, setStatus] = useState('')
  const consumedSearchRef = useRef('')
  useEffect(() => {
    if (!rawSearch || consumedSearchRef.current === rawSearch) return
    const params = new URLSearchParams(rawSearch)
    const kw = (params.get('keyword') || '').trim()
    const tp = Number(params.get('invoiceType'))
    consumedSearchRef.current = rawSearch
    if (tp === 1 || tp === 2) setInvoiceType(tp)
    if (kw) setKeyword(kw)
  }, [rawSearch])
  const [queryOpen, setQueryOpen] = useState(false)
  const initialQuery = useMemo(() => ({ keyword, status }), [keyword, status])
  const query = useMemo(() => ({ invoiceType, keyword: keyword || undefined, status: status ? Number(status) : undefined, page: 1, pageSize: PAGE_SIZE }), [invoiceType, keyword, status])
  // `isFetching`（而非 `isLoading`）：已有数据时后台刷新 isLoading 不成立，但仍在"刷新中"。
  const { data, isLoading, isFetching, isError, error, refetch } = useInvoices(query)
  const list = data?.list ?? []
  const total = data?.pagination?.total ?? 0

  const [dialogOpen, setDialogOpen] = useState(false)
  const [editTarget, setEditTarget] = useState<Invoice | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<Invoice | null>(null)
  const [deleteRefreshNotice, setDeleteRefreshNotice] = useState(false)
  const [redFlushTarget, setRedFlushTarget] = useState<Invoice | null>(null)
  const [certifyTarget, setCertifyTarget] = useState<Invoice | null>(null)
  const [certifyDate, setCertifyDate] = useState(() => todayYmd())
  const { mutate: changeStatus, isPending: changingStatus } = useChangeInvoiceStatus()
  const { mutate: redFlush, isPending: redFlushing } = useChangeInvoiceStatus()
  const { mutate: del, isPending: deleting } = useDeleteInvoice()

  function doStatus(inv: Invoice, action: 'certify' | 'deduct' | 'redFlush', label: string) {
    if (action === 'redFlush') setRedFlushTarget(inv)
    else changeStatus({ id: inv.id, action }, { onSuccess: () => toast.success(`已${label}`) })
  }
  const cancelRedFlush = useCallback(() => setRedFlushTarget(null), [])
  const confirmRedFlush = useCallback(() => {
    if (!canManage || !redFlushTarget || redFlushing) return
    redFlush({ id: redFlushTarget.id, action: 'redFlush' }, {
      onSuccess: () => { toast.success('已红冲'); setRedFlushTarget(null) },
    })
  }, [canManage, redFlushTarget, redFlushing, redFlush])
  const cancelDelete = useCallback(() => setDeleteTarget(null), [])
  const confirmDelete = useCallback(() => {
    if (!canManage || deleteTarget?.status !== 1 || deleting) return
    del(deleteTarget.id, {
      onSuccess: () => { toast.success('已删除'); setDeleteTarget(null) },
      onError: (e: unknown) => {
        const { code, status } = (e as ApiClientError | undefined) ?? {}
        if (code !== 'INVOICE_DELETE_LOCKED' && code !== 'INVOICE_STATUS_CHANGED' && status !== 404) return
        setDeleteTarget(null)
        setDeleteRefreshNotice(true)
        void refetch()
      },
    })
  }, [canManage, deleteTarget, deleting, del, refetch])

  function applyQuery(values: InvoiceQueryValues) {
    setKeyword(values.keyword); setStatus(values.status); setQueryOpen(false)
  }
  const chips = [
    keyword && { key: 'keyword', label: `关键词：${keyword}`, onRemove: () => setKeyword('') },
    status && { key: 'status', label: `状态：${INVOICE_STATUS_LABELS[invoiceType][Number(status)]}`, onRemove: () => setStatus('') },
  ].filter(Boolean) as { key: string; label: string; onRemove: () => void }[]

  const columns: TableColumn<Invoice>[] = [
    { key: 'invoiceNo', title: '发票号码', width: 210, minWidth: 210, render: (_v, r) => <span className="whitespace-nowrap font-mono text-doc-code-muted" title={r.invoiceNo ?? undefined}>{r.invoiceNo ?? '—'}</span> },
    { key: 'partyName', title: invoiceType === 1 ? '供应商' : '客户', render: (_v, r) => <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere]">{r.partyName}</span> },
    { key: 'amountNoTax', title: '不含税', width: 110, align: 'right', render: (_v, r) => <span className="tabular-nums">{m(r.amountNoTax)}</span> },
    { key: 'taxRate', title: '税率', width: 70, align: 'right', render: (_v, r) => <span className="tabular-nums">{(r.taxRate * 100).toFixed(0)}%</span> },
    { key: 'taxAmount', title: '税额', width: 100, align: 'right', render: (_v, r) => <span className="tabular-nums">{m(r.taxAmount)}</span> },
    { key: 'amountWithTax', title: '价税合计', width: 120, align: 'right', render: (_v, r) => <span className="tabular-nums font-medium">{m(r.amountWithTax)}</span> },
    { key: 'invoiceDate', title: '开票日期', width: 122, minWidth: 122, render: (_v, r) => <span className="whitespace-nowrap tabular-nums">{formatDisplayDate(r.invoiceDate, '')}</span> },
    ...(invoiceType === 1 ? [{ key: 'certifiedAt', title: '认证日期', width: 118, render: (_v: unknown, r: Invoice) => <span className="whitespace-nowrap tabular-nums text-muted-foreground">{r.certifiedAt ? formatDisplayDate(r.certifiedAt, '') : '—'}</span> }] : []),
    { key: 'sourceNo', title: '关联单号', width: 120, render: (_v, r) => r.sourceNo || '—' },
    { key: 'status', title: '状态', width: 90, render: (_v, r) => <SoftStatusLabel label={r.statusName} tone={statusTone(r.invoiceType, r.status)} /> },
    { key: 'actions', title: '操作', width: 126, render: (_v, r) => {
      if (!canManage) return null
      const primary = r.invoiceType === 1 && r.status === 1 ? { label: '认证', action: 'certify' as const }
        : r.invoiceType === 1 && r.status === 2 ? { label: '抵扣', action: 'deduct' as const }
          : r.invoiceType === 1 && r.status === 3 ? { label: '红冲/转出', action: 'redFlush' as const }
            : r.invoiceType === 2 && r.status === 1 ? { label: '红冲', action: 'redFlush' as const } : null
      if (!primary) return null
      const items = r.status === 1 ? [
        ...(r.invoiceType === 1 ? [{ label: '指定日期认证', disabled: isFetching || isError, afterMenuClose: true,
          onClick: () => { setCertifyDate(todayYmd()); setCertifyTarget(r) } }] : []),
        { label: '编辑', disabled: isFetching || isError, afterMenuClose: true,
          onClick: () => { setEditTarget(r); setDialogOpen(true) } },
        { label: '删除', destructive: true, separatorBefore: true, disabled: isFetching || isError, afterMenuClose: true,
          onClick: () => { setDeleteRefreshNotice(false); setDeleteTarget(r) } },
      ] : r.invoiceType === 1 && r.status === 2 ? [
        { label: '红冲/转出', destructive: true, disabled: isFetching || isError, afterMenuClose: true,
          onClick: () => doStatus(r, 'redFlush', '红冲/转出') },
      ] : []
      return <TableActionsMenu primaryLabel={primary.label} primaryVariant="outline"
        onPrimaryClick={() => doStatus(r, primary.action, primary.label)}
        items={items} />
    } },
  ]

  return (
    <div className="space-y-4">
      <PageHeader
        title="发票管理"
        description="维护进项与销项发票及认证抵扣台账。"
        actions={<>
          <Button variant="outline" onClick={() => setQueryOpen(true)}>查询</Button>
          {canManage && <Button onClick={() => { setEditTarget(null); setDialogOpen(true) }}>录入{invoiceType === 1 ? '进项' : '销项'}发票</Button>}
        </>}
      />

      <div className="space-y-3">
        <div className="fc-underline-tabs" role="group" aria-label="发票类型">
          {[{ v: 1, l: '进项发票' }, { v: 2, l: '销项发票' }].map(t => (
            <button key={t.v} type="button" aria-pressed={invoiceType === t.v}
              className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              onClick={() => { if (invoiceType !== t.v) { setInvoiceType(t.v); setStatus('') } }}>{t.l}</button>
          ))}
        </div>
        <div className="fc-filter-bar">
          <OrderStatusFilter variant="segmented" label="发票状态分类" value={status} options={[
            { value: '', label: '全部状态' },
            ...Object.entries(INVOICE_STATUS_LABELS[invoiceType]).map(([value, label]) => ({ value, label })),
          ]} onChange={setStatus} />
          {chips.length > 0 && <div className="fc-filter-bar-filters">
            <QueryChips
              inline
              chips={chips.map(chip => ({ key: chip.key, text: chip.label, onClear: chip.onRemove }))}
              onClearAll={() => { setKeyword(''); setStatus('') }}
            />
          </div>}
        </div>
      </div>

      {deleteRefreshNotice && <p role="status" className="text-sm text-muted-foreground">删除未完成，请核对刷新后的发票列表。</p>}

      {isError ? (
          <QueryErrorState error={error} onRetry={() => void refetch()} title="发票列表加载失败" />
        ) : (
          <DataTable fluid virtualized scrollLabel="发票列表表格" columns={columns} data={list} loading={isLoading} emptyText="暂无发票，点击右上角录入" columnStorageKey={`acct-invoices-${invoiceType}`} />
        )}

      {!isError && !isLoading && data && <ListSummary total={total} unit="张" loaded={data.list.length} truncated={Boolean((data as { truncated?: boolean }).truncated)} />}

      <InvoiceQueryDialog open={queryOpen} invoiceType={invoiceType} initial={initialQuery} onClose={() => setQueryOpen(false)} onApply={applyQuery} />

      <InvoiceDialog open={dialogOpen} invoiceType={editTarget?.invoiceType ?? invoiceType} edit={editTarget} onClose={() => { setDialogOpen(false); setEditTarget(null) }} />
      <Dialog open={canManage && !!certifyTarget} onOpenChange={v => { if (!v && !changingStatus) setCertifyTarget(null) }}>
        <DialogContent className="fc-form-dialog sm:max-w-md">
          <DialogHeader description="进项专票认证后将按认证日期所属会计期间生成进项税认证结转凭证（借 222101 / 贷 222104）。">
            <DialogTitle>进项发票认证 · {certifyTarget?.invoiceNo}</DialogTitle>
          </DialogHeader>
          <div className="fc-form-dialog-body space-y-2 py-2">
            <Label htmlFor="invoice-certify-date">认证日期 *</Label>
            <DatePicker id="invoice-certify-date" value={certifyDate} onChange={setCertifyDate} disabled={changingStatus} />
          </div>
          <DialogFooter>
            <Button variant="outline" disabled={changingStatus} onClick={() => setCertifyTarget(null)}>取消</Button>
            <Button disabled={changingStatus || !certifyDate} onClick={() => {
              if (!certifyTarget) return
              changeStatus({ id: certifyTarget.id, action: 'certify', certifiedAt: certifyDate }, {
                onSuccess: () => { toast.success('进项发票已认证'); setCertifyTarget(null) },
              })
            }}>{changingStatus ? '认证中…' : '确认认证'}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={canManage && !!redFlushTarget}
        variant="destructive"
        title={redFlushTarget?.invoiceType === 1 ? `红冲/转出进项发票「${redFlushTarget.invoiceNo}」` : `红冲发票「${redFlushTarget?.invoiceNo}」`}
        description={redFlushTarget?.invoiceType === 1
          ? '确认后，这张进项发票将标为已红冲，并释放关联采购单的可开票额度（后续重算凭证将不再抵扣本票税额）。请先核对发票号码。'
          : '确认后，这张销项发票将标为已红冲，并从关联业务单的已开票金额中扣除。请先核对发票号码。'}
        confirmText="确认红冲"
        loading={redFlushing}
        onConfirm={confirmRedFlush}
        onCancel={cancelRedFlush}
      />
      <ConfirmDialog
        open={canManage && deleteTarget?.status === 1}
        variant="destructive"
        title={deleteTarget ? `删除发票「${deleteTarget.invoiceNo || `#${deleteTarget.id}`}」` : '删除发票'}
        description={deleteTarget ? `删除后，这张${deleteTarget.statusName}发票将从台账中移除，无法恢复。${
          deleteTarget.invoiceType === 2 && deleteTarget.sourceType === 'sale_order' && deleteTarget.sourceId != null
            ? '关联销售单的已开票金额将扣除本票的价税合计。后续生成凭证时将不再取用本票税额。' : ''
        }` : ''}
        confirmText="确认删除"
        loading={deleting}
        onConfirm={confirmDelete}
        onCancel={cancelDelete}
      />
    </div>
  )
}
