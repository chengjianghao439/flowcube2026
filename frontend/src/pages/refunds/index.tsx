import { AppliedDateRange } from '@/components/shared/AppliedDateRange'
import { OrderStatusFilter } from '@/components/shared/OrderStatusFilter'
import { REFUND_STATUS_OPTIONS } from './constants'
import { money } from '@/lib/format'
import { useId, useMemo, useRef, useState } from 'react'
import { OrderFieldError } from '@/components/shared/OrderFieldError'
import { focusOrderEntryField } from '@/lib/orderEntryNavigation'
import { quantityInputError } from '@/lib/qtyStep'
import { DatePicker } from '@/components/shared/DatePicker'
import { X } from 'lucide-react'
import { toast } from '@/lib/toast'
import PageHeader from '@/components/shared/PageHeader'
import TableActionsMenu from '@/components/shared/TableActionsMenu'
import DataTable from '@/components/shared/DataTable'
import ListSummary from '@/components/shared/ListSummary'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import type { StatusTone } from '@/lib/statusTone'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useRefundList, useCreateRefund } from '@/hooks/useRefund'
import { getActiveAccountsApi } from '@/api/finance'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { formatDisplayDateTime } from '@/lib/dateTime'
import { todayYmd } from '@/lib/dateTime'
import type { RefundOrder } from '@/types/refund'
import type { TableColumn } from '@/types'
import { useQuery } from '@tanstack/react-query'
import RefundDetailDialog from './components/RefundDetailDialog'
import RefundQueryDialog, { type RefundQueryValues } from './RefundQueryDialog'

const STATUS_TONE: Record<number, StatusTone> = {
  1: 'draft',    // 草稿
  2: 'active',   // 已确认
  3: 'success',  // 已完成
  4: 'danger',   // 已取消
}

const QUICK_STATUSES = [
  { value: '', label: '全部退款单' },
  ...REFUND_STATUS_OPTIONS,
]

export default function RefundsPage() {
  const [keyword, setKeyword] = useState('')
  const [statusFilter, setStatusFilter] = useState('')
  const [startDate, setStartDate] = useState('')
  const [endDate, setEndDate] = useState('')
  const [queryOpen, setQueryOpen] = useState(false)
  const [createOpen, setCreateOpen] = useState(false)
  const [detailId, setDetailId] = useState<number | null>(null)
  const { can } = usePermission()
  const canCreate = can(PERMISSIONS.REFUND_ORDER_CREATE)

  const { data, isLoading, isError, error, refetch } = useRefundList({
    page: 1,
    pageSize: 20,
    keyword,
    status: statusFilter || undefined,
    startDate: startDate || undefined,
    endDate: endDate || undefined,
  })
  const total = data?.pagination?.total ?? 0

  // ── 查询弹窗筛选值 ──
  const initialQuery = useMemo<RefundQueryValues>(() => ({ keyword, status: statusFilter, startDate, endDate }), [keyword, statusFilter, startDate, endDate])
  function applyQuery(v: RefundQueryValues) {
    setKeyword(v.keyword)
    setStatusFilter(v.status)
    setStartDate(v.startDate)
    setEndDate(v.endDate);
    setQueryOpen(false)
  }
  function clearAll() { setKeyword(''); setStatusFilter(''); setStartDate(''); setEndDate(''); }

  const chips = [
    keyword && { key: 'keyword', label: `关键字：${keyword}`, onRemove: () => setKeyword('') },
    statusFilter && !QUICK_STATUSES.some(option => option.value === statusFilter) && { key: 'status', label: `状态：${statusFilter}`, onRemove: () => setStatusFilter('') },
  ].filter(Boolean) as { key: string; label: string; onRemove: () => void }[]

  const columns: TableColumn<RefundOrder>[] = [
    { key: 'refundNo', title: '退款单号', width: 170, render: (v) => <span className="text-doc-code">{String(v)}</span> },
    { key: 'saleOrderNo', title: '销售单', width: 150, render: (v) => <span className="text-doc-code-muted">{String(v)}</span> },
    { key: 'customerName', title: '客户', width: 120 },
    {
      key: 'amount', title: '退款金额', width: 120, align: 'right',
      render: (v) => <span className="text-right tabular-nums">{money(Number(v))}</span>,
    },
    {
      key: 'status', title: '状态', width: 90,
      render: (v, row) => <SoftStatusLabel label={(row as RefundOrder).statusName} tone={STATUS_TONE[v as number] ?? 'draft'} />,
    },
    {
      key: 'createdAt', title: '创建时间', width: 160,
      render: (v) => formatDisplayDateTime(v),
    },
    {
      key: 'id', title: '操作', width: 100,
      render: (_, row) => (
        <TableActionsMenu primaryLabel="查看/处理" primaryVariant="outline" onPrimaryClick={() => setDetailId(row.id)} items={[]} />
      ),
    },
  ]

  return (
    <div className="space-y-4">
      <PageHeader
        title="退货退款单"
        description="办理已收款销售退货的退款登记与出账。"
        actions={
          <>
            <Button variant="outline" onClick={() => setQueryOpen(true)}>查询</Button>
            {canCreate ? <Button onClick={() => setCreateOpen(true)}>新建退款单</Button> : undefined}
          </>
        }
      />

      <div className="fc-filter-bar">
        <div className="sample-status-strip">
          <OrderStatusFilter label="退款状态分类" value={statusFilter} options={QUICK_STATUSES}
            onChange={setStatusFilter} />
        </div>
        <div className="fc-filter-bar-filters" aria-label="已应用筛选">
          <AppliedDateRange label="创建日期" startDate={startDate} endDate={endDate}
            onClear={() => { setStartDate(''); setEndDate('') }} />
          {chips.map(c => (
            <span key={c.key} className="fc-query-chip">
              {c.label}
              <button type="button" onClick={c.onRemove} className="text-muted-foreground/70 hover:text-foreground" aria-label={`移除「${c.label}」`}>
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
          {(chips.length > 0 || statusFilter || startDate || endDate) && <Button size="sm" variant="ghost" onClick={clearAll}>清空</Button>}
        </div>
      </div>

      {isError ? <QueryErrorState error={error} onRetry={() => void refetch()} /> : (
        <DataTable fluid virtualized scrollLabel="退款单表格" columnStorageKey="refunds:v1" columns={columns} data={data?.list || []} loading={isLoading} />
      )}
      {!isError && !isLoading && data && <ListSummary total={total} unit="单" loaded={data.list.length} truncated={Boolean((data as { truncated?: boolean }).truncated)} />}

      <CreateRefundDialog open={createOpen} onClose={() => setCreateOpen(false)} />
      <RefundDetailDialog open={!!detailId} onClose={() => setDetailId(null)} id={detailId} />
      <RefundQueryDialog
        open={queryOpen}
        initial={initialQuery}
        resetValues={{ startDate: '', endDate: '' }}
        onClose={() => setQueryOpen(false)}
        onApply={applyQuery}
      />
    </div>
  )
}

/** 新建退款单弹窗：销售单号 → 金额 → 退款账户 → 日期 */
function CreateRefundDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { can } = usePermission()
  const fieldId = useId()
  const formRef = useRef<HTMLDivElement>(null)
  const { data: accounts } = useQuery({
    queryKey: ['finance-accounts-active'],
    queryFn: getActiveAccountsApi,
    enabled: open && can(PERMISSIONS.FINANCE_ACCOUNT_VIEW),
  })
  const create = useCreateRefund()
  const [saleOrderNo, setSaleOrderNo] = useState('')
  const [amount, setAmount] = useState('')
  const [accountId, setAccountId] = useState('')
  const [refundDate, setRefundDate] = useState(() => todayYmd())
  const [remark, setRemark] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [validationAttempted, setValidationAttempted] = useState(false)
  const amt = Number(amount)
  const missingSale = !saleOrderNo.trim()
  const amountIssue = !Number.isFinite(amt) || amt <= 0 ? '退款金额必须大于 0'
    : quantityInputError(amount) ? '退款金额最多保留两位小数' : ''
  const saleError = validationAttempted && missingSale ? '请输入销售单号' : ''
  const amountError = validationAttempted ? amountIssue : ''

  function reset() {
    setSaleOrderNo(''); setAmount(''); setAccountId(''); setRefundDate(todayYmd()); setRemark('')
    setValidationAttempted(false)
  }

  async function handleCreate() {
    if (submitting || create.isPending) return
    setValidationAttempted(true)
    if (missingSale || amountIssue) {
      focusOrderEntryField(formRef.current, missingSale ? 'sale' : 'amount')
      return
    }
    try {
      setSubmitting(true)
      await create.mutateAsync({
        saleOrderNo: saleOrderNo.trim(),
        amount: amt,
        accountId: accountId ? Number(accountId) : null,
        refundDate: refundDate || undefined,
        remark: remark || undefined,
      })
      toast.success('退款单已创建为草稿，请在列表中确认并执行')
      reset()
      onClose()
    } catch {
      // 全局拦截器已提示（如 REFUND_EXCEED_PAID）
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) { reset(); onClose() } }}>
      <DialogContent className="fc-form-dialog sm:max-w-2xl">
        <DialogHeader description="系统按单号反查该销售单已收金额，退款不能超过已收金额"><DialogTitle>新建退款单</DialogTitle></DialogHeader>
        <div className="fc-form-dialog-body space-y-4">
          <div ref={formRef} className="space-y-4 py-2">
            <div className="space-y-1" data-entry-field="sale">
              <Label htmlFor={`${fieldId}-sale`}>销售单号 *</Label>
              <Input id={`${fieldId}-sale`} value={saleOrderNo} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setSaleOrderNo(e.target.value)} placeholder="输入销售单号" className="font-mono"
                aria-invalid={!!saleError} aria-describedby={saleError ? `${fieldId}-sale-error` : undefined} />
              <OrderFieldError id={`${fieldId}-sale-error`}>{saleError}</OrderFieldError>
            </div>
            <div className="space-y-1" data-entry-field="amount">
              <Label htmlFor={`${fieldId}-amount`}>退款金额 *</Label>
              <Input id={`${fieldId}-amount`} type="number" min="0" step="0.01" value={amount} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setAmount(e.target.value)} className="text-right tabular-nums"
                aria-invalid={!!amountError} aria-describedby={amountError ? `${fieldId}-amount-error` : undefined} />
              <OrderFieldError id={`${fieldId}-amount-error`}>{amountError}</OrderFieldError>
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-account`}>退款账户</Label>
              <Select value={accountId || '__none__'} onValueChange={(v) => setAccountId(v === '__none__' ? '' : v)}>
                <SelectTrigger id={`${fieldId}-account`} className="h-9 w-full"><SelectValue placeholder="请选择（不选则不记资金账户）" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="__none__">请选择</SelectItem>
                  {(accounts || []).map(a => <SelectItem key={a.id} value={String(a.id)}>{a.name}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-date`}>退款日期</Label>
              <DatePicker id={`${fieldId}-date`} value={refundDate} onChange={setRefundDate} />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-remark`}>备注</Label>
              <Input id={`${fieldId}-remark`} value={remark} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setRemark(e.target.value)} />
            </div>
          </div>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => { reset(); onClose() }} disabled={submitting}>取消</Button>
          <Button onClick={handleCreate} disabled={submitting || create.isPending}>{submitting || create.isPending ? '创建中…' : '创建退款单'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
