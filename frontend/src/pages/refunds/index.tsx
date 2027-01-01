import { AppliedDateRange } from '@/components/shared/AppliedDateRange'
import { OrderStatusFilter } from '@/components/shared/OrderStatusFilter'
import { REFUND_STATUS_OPTIONS } from './constants'
import { refundMoney } from './components/refundExecution'
import { useContext, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { TabPathContext } from '@/components/layout/TabPathContext'
import { useWorkspaceStore } from '@/store/workspaceStore'
import { OrderFieldError } from '@/components/shared/OrderFieldError'
import { focusOrderEntryField } from '@/lib/orderEntryNavigation'
import { quantityInputError } from '@/lib/qtyStep'
import { DatePicker } from '@/components/shared/DatePicker'
import { QueryChips } from '@/components/shared/QueryChips'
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
import { useRefundList, useCreateRefund, useRefundEpoch } from '@/hooks/useRefund'
import { UncertainSubmitNotice } from '@/components/shared/payments/UncertainSubmitNotice'
import { useSectionActive } from '@/components/layout/SectionVisibilityContext'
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
  const { can } = usePermission()
  const epoch = useRefundEpoch()
  const original = useRef(epoch)
  if (!can(PERMISSIONS.REFUND_ORDER_VIEW)) return <p role="alert">当前账号没有查看退款单的权限。</p>
  return <RefundWorkspace key={epoch} ignoreInitialSearch={epoch !== original.current} />
}

function RefundWorkspace({ ignoreInitialSearch }: { ignoreInitialSearch: boolean }) {
  const location = useLocation()
  const navigate = useNavigate()
  const tabPath = useContext(TabPathContext)
  const addTab = useWorkspaceStore(s => s.addTab)
  const rawSearch = (tabPath?.includes('?') ? tabPath.slice(tabPath.indexOf('?')) : '') || location.search || ''
  const [keyword, setKeyword] = useState('')
  const [statusFilter, setStatusFilter] = useState('')
  const [startDate, setStartDate] = useState('')
  const [endDate, setEndDate] = useState('')
  const [queryOpen, setQueryOpen] = useState(false)
  const [createOpen, setCreateOpen] = useState(false)
  const [prefillSaleOrderNo, setPrefillSaleOrderNo] = useState('')
  const [prefillAmount, setPrefillAmount] = useState('')
  const [detailId, setDetailId] = useState<number | null>(null)
  const { can } = usePermission()
  const canCreate = can(PERMISSIONS.REFUND_ORDER_CREATE)
  const canViewSale = can(PERMISSIONS.SALE_ORDER_VIEW)
  const consumedSearchRef = useRef(ignoreInitialSearch ? rawSearch : '')

  useEffect(() => {
    if (!rawSearch || consumedSearchRef.current === rawSearch) return
    const params = new URLSearchParams(rawSearch)
    const saleNo = (params.get('saleOrderNo') || '').trim()
    const amt = (params.get('amount') || '').trim()
    const openCreate = params.get('openCreate') === '1'
    consumedSearchRef.current = rawSearch
    if (saleNo) setKeyword(saleNo)
    if (openCreate && canCreate) {
      setPrefillSaleOrderNo(saleNo)
      setPrefillAmount(amt)
      setCreateOpen(true)
    }
  }, [rawSearch, canCreate])

  const { data, isLoading, isFetching, isError, error, refetch } = useRefundList({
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
    {
      key: 'saleOrderNo', title: '销售单', width: 150,
      render: (v, row) => canViewSale && row.saleOrderId ? (
        <Button
          size="sm"
          variant="link"
          className="h-auto p-0 text-doc-code"
          onClick={() => {
            const path = `/sale/${row.saleOrderId}`
            addTab({ key: path, path, title: String(v) })
            navigate(path)
          }}
        >
          {String(v)}
        </Button>
      ) : <span className="text-doc-code-muted">{String(v)}</span>,
    },
    { key: 'customerName', title: '客户', width: 120 },
    {
      key: 'amount', title: '退款金额', width: 120, align: 'right',
      render: (v) => <span className="text-right tabular-nums">{refundMoney(Number(v))}</span>,
    },
    {
      key: 'status', title: '状态', width: 90,
      render: (v, row) => <SoftStatusLabel label={(row as RefundOrder).statusName} tone={STATUS_TONE[v as number] ?? 'draft'} />,
    },
    {
      key: 'createdAt', title: '创建时间', width: 160,
      render: (v) => <span className="tabular-nums">{formatDisplayDateTime(v)}</span>,
    },
    {
      key: 'id', title: '操作', width: 100,
      render: (_, row) => (
        <TableActionsMenu menuHeading={row.refundNo} primaryLabel="查看/处理" primaryVariant="outline" onPrimaryClick={() => setDetailId(row.id)} items={[]} />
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
          <QueryChips
            inline
            chips={chips.map(c => ({ key: c.key, text: c.label, onClear: c.onRemove }))}
            onClearAll={clearAll}
            showClearAll={chips.length > 0 || Boolean(statusFilter || startDate || endDate)}
          />
        </div>
      </div>

      {isError ? <QueryErrorState error={error} onRetry={() => void refetch()} /> : (
        <DataTable fluid virtualized scrollLabel="退款单表格" columnStorageKey="refunds:v1" columns={columns} data={data?.list || []} loading={isLoading} isFetching={isFetching} retainFocusedRow={!!(createOpen || detailId)} />
      )}
      {!isError && !isLoading && data && <ListSummary total={total} unit="单" loaded={data.list.length} truncated={Boolean((data as { truncated?: boolean }).truncated)} />}

      <CreateRefundDialog
        open={createOpen}
        initialSaleOrderNo={prefillSaleOrderNo}
        initialAmount={prefillAmount}
        onClose={() => {
          setCreateOpen(false)
          setPrefillSaleOrderNo('')
          setPrefillAmount('')
          consumedSearchRef.current = ''
          if (location.search.includes('openCreate=')) {
            const p = new URLSearchParams(location.search)
            p.delete('openCreate')
            p.delete('amount')
            const next = p.toString()
            navigate(next ? `/refunds?${next}` : '/refunds', { replace: true })
          }
        }}
      />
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
function CreateRefundDialog({ open, initialSaleOrderNo = '', initialAmount = '', onClose }: { open: boolean; initialSaleOrderNo?: string; initialAmount?: string; onClose: () => void }) {
  const { can } = usePermission()
  const epoch = useRefundEpoch()
  const active = useSectionActive()
  const fieldId = useId()
  const formRef = useRef<HTMLDivElement>(null)
  const canViewAccounts = can(PERMISSIONS.FINANCE_ACCOUNT_VIEW)
  const accountsQuery = useQuery({
    queryKey: ['finance-accounts-active', 'refund', epoch],
    queryFn: ({ signal }) => getActiveAccountsApi({ signal }),
    enabled: active && open && canViewAccounts,
    staleTime: 0,
    gcTime: 0,
  })
  const accounts = canViewAccounts && accountsQuery.isSuccess && accountsQuery.fetchStatus === 'idle' ? accountsQuery.data : undefined
  const visible = open && active
  const previous = useRef({ visible })
  if (previous.current.visible !== visible) previous.current = { visible }
  const context = previous.current
  const create = useCreateRefund(() => context.visible && context === previous.current, () => {
    reset()
    onClose()
    toast.warning('其他窗口已处理原退款，请查看列表核对。')
  })
  const [saleOrderNo, setSaleOrderNo] = useState('')
  const [amount, setAmount] = useState('')
  const [accountId, setAccountId] = useState('')
  const [refundDate, setRefundDate] = useState(() => todayYmd())
  const [remark, setRemark] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [validationAttempted, setValidationAttempted] = useState(false)

  useEffect(() => {
    if (!open) return
    if (initialSaleOrderNo) setSaleOrderNo(initialSaleOrderNo)
    if (initialAmount) setAmount(initialAmount)
  }, [open, initialSaleOrderNo, initialAmount])

  const amt = Number(amount)
  const missingSale = !saleOrderNo.trim()
  const amountIssue = !Number.isFinite(amt) || amt <= 0 ? '退款金额必须大于 0'
    : quantityInputError(amount) ? '退款金额最多保留两位小数' : ''
  const missingAccount = !accounts?.some(a => String(a.id) === accountId)
  const busy = submitting || create.isPending || create.check.isPending
  const bound = create.records?.find(row => row.requestKey === create.bound)
  const canRetry = !!create.retryTarget && (!bound || create.retryTarget === bound.target)
  const saleError = validationAttempted && missingSale ? '请输入销售单号' : ''
  const amountError = validationAttempted ? amountIssue : ''
  const accountError = validationAttempted && missingAccount ? '请选择退款资金账户' : ''

  function reset() {
    create.dismiss()
    setSaleOrderNo(''); setAmount(''); setAccountId(''); setRefundDate(todayYmd()); setRemark('')
    setValidationAttempted(false)
  }

  async function handleCreate() {
    if (busy || !active || !canViewAccounts || !create.records) return
    setValidationAttempted(true)
    if (missingSale || amountIssue || missingAccount) {
      focusOrderEntryField(formRef.current, missingSale ? 'sale' : amountIssue ? 'amount' : 'account')
      return
    }
    const invalid = formRef.current?.querySelector<HTMLInputElement>('input:invalid')
    if (invalid) { invalid.reportValidity(); return }
    try {
      setSubmitting(true)
      await create.mutateAsync({
        saleOrderNo: saleOrderNo.trim(),
        amount: amt,
        accountId: Number(accountId),
        refundDate: refundDate || undefined,
        remark: remark || undefined,
      })
      toast.success('退款单已创建为草稿，请在列表中确认并执行')
      reset()
      onClose()
    } catch {
      // 由退款操作提示，保留录入及待核对记录。
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog open={open && active} onOpenChange={(next) => { if (!next && !busy) { reset(); onClose() } }}>
      <DialogContent className="fc-form-dialog sm:max-w-2xl">
        <DialogHeader description="系统按单号反查该销售单已收金额，退款不能超过已收金额"><DialogTitle>新建退款单</DialogTitle></DialogHeader>
        <div className="fc-form-dialog-body space-y-4">
          {!create.records && <p role="alert">无法读取本地退款核对记录，请先核对退款单和本地存储。</p>}
          {!submitting && create.records?.map(row => (
            <UncertainSubmitNotice
              key={row.requestKey} visible pending={create.check.isPending}
              message={`${formatDisplayDateTime(new Date(row.createdAt).toISOString())} 创建的退款单没有收到确定答复，可能已占用可退额度。请先核对原单。`}
              onCheck={() => create.check.mutate(row, {
                onSuccess: result => {
                  toast.success(`退款草稿已创建（${result.refundNo || result.id}），无需重复创建。`)
                  if (create.bound === row.requestKey || !saleOrderNo.trim()) { reset(); onClose() }
                },
              })}
            />
          ))}
          <div ref={formRef} className="space-y-4 py-2">
            <div className="space-y-1" data-entry-field="sale">
              <Label htmlFor={`${fieldId}-sale`}>销售单号 *</Label>
              <Input id={`${fieldId}-sale`} value={saleOrderNo} disabled={busy} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setSaleOrderNo(e.target.value)} placeholder="输入销售单号" className="font-mono"
                aria-invalid={!!saleError} aria-describedby={saleError ? `${fieldId}-sale-error` : undefined} />
              <OrderFieldError id={`${fieldId}-sale-error`}>{saleError}</OrderFieldError>
            </div>
            <div className="space-y-1" data-entry-field="amount">
              <Label htmlFor={`${fieldId}-amount`}>退款金额 *</Label>
              <Input id={`${fieldId}-amount`} type="number" min="0" step="0.01" value={amount} disabled={busy} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setAmount(e.target.value)} className="text-right tabular-nums"
                aria-invalid={!!amountError} aria-describedby={amountError ? `${fieldId}-amount-error` : undefined} />
              <OrderFieldError id={`${fieldId}-amount-error`}>{amountError}</OrderFieldError>
            </div>
            <div className="space-y-1" data-entry-field="account">
              <Label htmlFor={`${fieldId}-account`}>退款账户</Label>
              <Select value={missingAccount ? '__none__' : accountId} onValueChange={(v) => setAccountId(v === '__none__' ? '' : v)} disabled={!accounts || busy}>
                <SelectTrigger id={`${fieldId}-account`} className="h-9 w-full" aria-invalid={!!accountError} aria-describedby={accountError ? `${fieldId}-account-error` : undefined}>
                  <SelectValue placeholder={canViewAccounts ? '请选择退款资金账户（必填）' : '缺少资金账户查看权限'} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__none__">请选择</SelectItem>
                  {(accounts || []).map(a => <SelectItem key={a.id} value={String(a.id)}>{a.name}</SelectItem>)}
                </SelectContent>
              </Select>
              {!canViewAccounts && (
                <p className="text-xs text-warning-ink">当前账号缺少资金账户查看权限（finance.account.view），请联系管理员授权后再创建退款单。</p>
              )}
              {canViewAccounts && accounts && accounts.length === 0 && (
                <p className="text-xs text-warning-ink">暂无可用资金账户，请先在资金账户管理中启用主账套账户。</p>
              )}
              {canViewAccounts && accountsQuery.isError && (
                <QueryErrorState compact title="退款账户加载失败" error={accountsQuery.error} onRetry={() => void accountsQuery.refetch()} />
              )}
              {canViewAccounts && accountsQuery.isPaused && <p role="status">网络已暂停，请恢复连接后核对退款账户。</p>}
              <OrderFieldError id={`${fieldId}-account-error`}>{accountError}</OrderFieldError>
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-date`}>退款日期</Label>
              <DatePicker id={`${fieldId}-date`} value={refundDate} disabled={busy} onChange={setRefundDate} />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-remark`}>备注</Label>
              <Input id={`${fieldId}-remark`} value={remark} disabled={busy} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setRemark(e.target.value)} />
            </div>
          </div>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => { reset(); onClose() }} disabled={busy}>取消</Button>
          <Button onClick={handleCreate} disabled={busy || !canViewAccounts || !create.records || !!bound && !canRetry}>
            {submitting || create.isPending ? '创建中…' : canRetry ? '按原内容重试' : '创建退款单'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
