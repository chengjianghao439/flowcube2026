import { Textarea } from '@/components/ui/textarea'
import { useApprovalDetailHandoff } from '@/hooks/useApprovalDetailHandoff'
import { useApprovalReadScope } from '@/hooks/useApprovalReadScope'
import { useActiveWorkspaceTab } from '@/hooks/useActiveWorkspaceTab'
import { useDialogDraftGuard } from '@/hooks/useDialogDraftGuard'
import { useVisibleQuery } from '@/hooks/useVisibleQuery'
import { ApprovalHandoffNotice } from '@/components/shared/ApprovalHandoffNotice'
import { OrderDetailSections } from '@/components/shared/OrderDetailSections'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import { money } from '@/lib/format'
import { ReportTable } from '@/components/shared/ReportTable'
import { RecordIdentity } from '@/components/shared/RecordIdentity'
import { SummaryStrip } from '@/components/shared/SummaryStrip'
import { useId, useState, useEffect, useRef } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import PageHeader from '@/components/shared/PageHeader'
import DataTable from '@/components/shared/DataTable'
import { OrderStatusFilter } from '@/components/shared/OrderStatusFilter'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { AppliedDateRange } from '@/components/shared/AppliedDateRange'
import { QueryDialog } from '@/components/shared/QueryDialog'
import { QueryFormLayout } from '@/components/shared/QueryFormLayout'
import ListSummary from '@/components/shared/ListSummary'
import TableActionsMenu, { type TableActionItem } from '@/components/shared/TableActionsMenu'
import { QueryChips, type QueryChip } from '@/components/shared/QueryChips'
import { formatDisplayDate, todayYmd } from '@/lib/dateTime'
import { createRequestKey } from '@/lib/requestKey'
import { isReversedDateRange } from '@/lib/dateRange'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { DatePicker } from '@/components/shared/DatePicker'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import type { StatusTone } from '@/lib/statusTone'
import { toast } from '@/lib/toast'
import { downloadExport } from '@/lib/exportDownload'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { EditModeBadge } from '@/components/shared/EditModeBadge'
import { getActiveAccountsApi } from '@/api/finance'
import {
  getExpenseClaimsApi, getExpenseClaimApi, createExpenseClaimApi, updateExpenseClaimApi,
  submitExpenseClaimApi, withdrawExpenseClaimApi, cancelExpenseClaimApi,
  approveExpenseClaimApi, rejectExpenseClaimApi, payExpenseClaimApi,
  getExpenseCategoriesApi, type ExpenseClaim, type ExpenseClaimItem,
} from '@/api/finance'
import { BackfillRequestDialog } from '@/components/shared/payments/BackfillRequestDialog'
import { UncertainSubmitNotice } from '@/components/shared/payments/UncertainSubmitNotice'
import { useIdempotentSubmit } from '@/components/shared/payments/useIdempotentSubmit'
import { isBackfillApplication, useBackfillPrompt } from '@/components/shared/payments/backfillFlow'
import type { TableColumn } from '@/types'

const STATUS_OPTIONS = [
  ['1', '草稿'], ['2', '待审批'], ['3', '已批准'], ['4', '已付款'], ['5', '已驳回'], ['6', '已取消'],
] as const
type DraftItem = { categoryId: string; amount: string; happenedAt: string; description: string }
const emptyItem = (): DraftItem => ({ categoryId: '', amount: '', happenedAt: todayYmd(), description: '' })

interface ExpQuery { keyword: string; status: string; startDate: string; endDate: string; minAmount: string; maxAmount: string }
function defaultExpenseQuery(): ExpQuery {
  const today = todayYmd()
  return { keyword: '', status: '', startDate: today, endDate: today, minAmount: '', maxAmount: '' }
}
const EXPENSE_STATUS_FILTERS = [{ value: '', label: '全部报销单' }, ...STATUS_OPTIONS.map(([value, label]) => ({ value, label }))]

/** 费用报销查询弹窗：关键字 + 状态 + 创建日期区间 + 金额区间（比原来平铺的一格搜索框多了日期/金额） */
function ExpensesQueryDialog({ open, initial, onClose, onApply }: {
  open: boolean; initial: ExpQuery; onClose: () => void; onApply: (q: ExpQuery) => void
}) {
  const queryId = useId()
  const [v, setV] = useState<ExpQuery>(initial)
  useEffect(() => { if (open) setV(initial) }, [open, initial])
  const set = (patch: Partial<ExpQuery>) => setV(p => ({ ...p, ...patch }))
  const invalidDateRange = isReversedDateRange(v.startDate, v.endDate)
  const invalidAmountRange = v.minAmount !== '' && v.maxAmount !== '' &&
    Number.isFinite(Number(v.minAmount)) && Number.isFinite(Number(v.maxAmount)) && Number(v.minAmount) > Number(v.maxAmount)
  const invalidRange = invalidDateRange || invalidAmountRange
  return (
    <QueryDialog open={open} dialogId="expense-claims-query" title="查询费用报销单" width={620}
      onClose={onClose} onReset={() => setV(defaultExpenseQuery())}
      applyDisabled={invalidRange} onApply={() => { if (!invalidRange) { onApply(v); onClose() } }}>
      <QueryFormLayout>
        <label className="flex flex-col gap-1">
          <span className="text-xs font-medium text-muted-foreground">关键字</span>
          <Input className="h-9" placeholder="单号 / 事由 / 申请人" value={v.keyword}
            onChange={e => set({ keyword: e.target.value })} />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs font-medium text-muted-foreground">状态</span>
          <Select value={v.status || '__all__'} onValueChange={x => set({ status: x === '__all__' ? '' : x })}>
            <SelectTrigger className="h-9" aria-label="状态"><SelectValue placeholder="全部" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="__all__">全部</SelectItem>
              {STATUS_OPTIONS.map(([val, name]) => <SelectItem key={val} value={val}>{name}</SelectItem>)}
            </SelectContent>
          </Select>
        </label>
        <label className="fc-query-date-start flex flex-col gap-1">
          <span className="text-xs font-medium text-muted-foreground">创建日期（起）</span>
          <DatePicker aria-label="创建日期（起）" value={v.startDate} onChange={x => set({ startDate: x })}
            aria-invalid={invalidDateRange} aria-describedby={invalidDateRange ? `${queryId}-date-error` : undefined}
            max={v.endDate || undefined} className="h-9" />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs font-medium text-muted-foreground">创建日期（止）</span>
          <DatePicker aria-label="创建日期（止）" value={v.endDate} onChange={x => set({ endDate: x })}
            aria-invalid={invalidDateRange} aria-describedby={invalidDateRange ? `${queryId}-date-error` : undefined}
            min={v.startDate || undefined} className="h-9" />
        </label>
        {invalidDateRange && <p id={`${queryId}-date-error`} role="alert" className="col-span-full text-sm text-destructive-ink">起始日期不能晚于结束日期。</p>}
        <label className="flex flex-col gap-1">
          <span className="text-xs font-medium text-muted-foreground">最小金额（元）</span>
          <Input type="number" min="0" step="0.01" placeholder="不限" className="h-9"
            aria-invalid={invalidAmountRange} aria-describedby={invalidAmountRange ? `${queryId}-amount-error` : undefined}
            value={v.minAmount} onChange={e => set({ minAmount: e.target.value })} />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs font-medium text-muted-foreground">最大金额（元）</span>
          <Input type="number" min="0" step="0.01" placeholder="不限" className="h-9"
            aria-invalid={invalidAmountRange} aria-describedby={invalidAmountRange ? `${queryId}-amount-error` : undefined}
            value={v.maxAmount} onChange={e => set({ maxAmount: e.target.value })} />
        </label>
        {invalidAmountRange && <p id={`${queryId}-amount-error`} role="alert" className="col-span-full text-sm text-destructive-ink">最小金额不能大于最大金额。</p>}
      </QueryFormLayout>
    </QueryDialog>
  )
}

export default function ExpenseClaimsPage() {
  const fieldId = useId()
  const qc = useQueryClient()
  const { can } = usePermission()
  const currentPermission = useRef(can)
  currentPermission.current = can
  const canCreate = can(PERMISSIONS.FINANCE_EXPENSE_CREATE)
  const canUpdate = can(PERMISSIONS.FINANCE_EXPENSE_UPDATE)
  const canApprove = can(PERMISSIONS.FINANCE_EXPENSE_APPROVE)
  const canPay = can(PERMISSIONS.FINANCE_EXPENSE_PAY)

  const [query, setQuery] = useState(defaultExpenseQuery)
  const [queryOpen, setQueryOpen] = useState(false)
  const [formOpen, setFormOpen] = useState(false)
  const createRequestKeyRef = useRef<string>(createRequestKey('expense.create'))
  const [editingId, setEditingId] = useState<number | null>(null)
  /** 编辑态显示的报销单号（编辑态与默认态区分的编辑对象） */
  const [editingNo, setEditingNo] = useState('')
  const [title, setTitle] = useState('')
  const [remark, setRemark] = useState('')
  const [items, setItems] = useState<DraftItem[]>([emptyItem()])
  const [baseline, setBaseline] = useState('')
  const [loadingEdit, setLoadingEdit] = useState(false)
  const editRequest = useRef({ generation: 0 }).current
  const [detailId, setDetailId] = useState<number | null>(null)
  const [payTarget, setPayTarget] = useState<ExpenseClaim | null>(null)
  const [payAccount, setPayAccount] = useState('')
  const [payOverdraftConfirmed, setPayOverdraftConfirmed] = useState(false)
  const [rejectTarget, setRejectTarget] = useState<ExpenseClaim | null>(null)
  const rejectScope = useRef('')
  const [rejectReason, setRejectReason] = useState('')
  const handoff = useApprovalDetailHandoff('/finance/expenses', PERMISSIONS.FINANCE_EXPENSE_VIEW, getExpenseClaimApi,
    formOpen || loadingEdit || queryOpen || !!payTarget || !!rejectTarget || detailId != null, true)
  const scope = useApprovalReadScope()
  const active = useActiveWorkspaceTab()
  useEffect(() => {
    setLoadingEdit(false)
    return () => { editRequest.generation++ }
  }, [active, scope.key, editRequest])

  const { prompt, ask, close: closePrompt } = useBackfillPrompt()
  // 请求键轮换时机交给守卫：成功与明确被拒才换键，超时/断网与期间已结账一律保留——
  // 补录申请必须用**同一个键**重发，换了键后端会把同一笔付款记两遍。
  const guard = useIdempotentSubmit({ action: 'expense.pay', prefix: 'expense-pay' })

  const PAGE_SIZE = 20
  const appliedFilters = Object.fromEntries<string>(Object.entries(query).filter(([, value]) => value !== ''))
  const { data, isLoading, isFetching, isError, error, refetch } = useVisibleQuery({
    queryKey: ['expense-claims', scope.key, query],
    queryFn: () => getExpenseClaimsApi({
      page: 1,
      pageSize: PAGE_SIZE,
      ...appliedFilters,
    }),
  })
  useEffect(() => {
    if (active) void qc.invalidateQueries({ queryKey: ['expense-claims', scope.key] }, { cancelRefetch: false })
  }, [qc, active, handoff.open, scope.key])
  const total = data?.pagination?.total ?? 0

  const queryChips: QueryChip[] = []
  const dropQ = (...ks: (keyof ExpQuery)[]) => () => { setQuery(q => ks.reduce((a, k) => ({ ...a, [k]: '' }), { ...q })); }
  if (query.keyword) queryChips.push({ key: 'kw', text: `搜索：${query.keyword}`, onClear: dropQ('keyword') })
  if (query.minAmount || query.maxAmount) queryChips.push({ key: 'amt', text: `金额：${query.minAmount || '0'} ~ ${query.maxAmount || '不限'}`, onClear: dropQ('minAmount', 'maxAmount') })
  const { data: categories } = useQuery({
    queryKey: ['expense-categories', 'active'],
    queryFn: () => getExpenseCategoriesApi(true),
  })
  const { data: accounts } = useQuery({
    queryKey: ['finance-accounts', 'active'],
    queryFn: () => getActiveAccountsApi(),
    enabled: !!payTarget,
  })
  const manualDetail = useQuery({
    queryKey: ['expense-claim', scope.key, detailId],
    queryFn: async () => {
      const result = await getExpenseClaimApi(detailId!)
      if (!scope.isCurrent() || result?.id !== detailId) throw new Error('原单读取失败，请重新核对')
      return result
    },
    enabled: active && detailId != null && can(PERMISSIONS.FINANCE_EXPENSE_VIEW),
    staleTime: 0,
  })

  const detail = handoff.open ? handoff.data : manualDetail.data
  const shownDetailId = handoff.open ? handoff.data?.id : active && can(PERMISSIONS.FINANCE_EXPENSE_VIEW) ? detailId : null
  const canApproveDetail = canApprove && detail?.status === 2 && detail.approvalAllowed === true &&
    (handoff.open ? handoff.ready : manualDetail.isSuccess && !manualDetail.isFetching && !manualDetail.isPaused && detail.id === detailId)
  const closeDetail = () => { if (handoff.open) handoff.close(); else setDetailId(null) }

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ['expense-claims'] })
    qc.invalidateQueries({ queryKey: ['expense-claim'] })
    qc.invalidateQueries({ queryKey: ['approval-pending'] })
    qc.invalidateQueries({ queryKey: ['dash-pending-approvals'] })
    qc.invalidateQueries({ queryKey: ['finance-accounts'] })
    // 报销付款从账户出账，改变看板收支与费用构成，看板缓存一并失效
    qc.invalidateQueries({ queryKey: ['finance-dashboard'] })
  }
  const act = (permission: Parameters<typeof can>[0], fn: () => Promise<unknown>, msg: string) => {
    if (!currentPermission.current(permission)) return Promise.resolve()
    return fn().then(() => { invalidate(); toast.success(msg) }).catch(() => {})
  }

  // 只计入将被真正保存的有效明细（有类别且金额>0），与提交 payload 的过滤口径一致——
  // 否则「填了金额但没选类别」的行会被算进合计、按钮可点，但后端只收有效行，显示与保存对不上。
  const totalAmount = items
    .filter(i => i.categoryId && Number(i.amount) > 0)
    .reduce((s, i) => s + Number(i.amount), 0)

  const saveMut = useMutation({
    mutationFn: () => {
      if (!currentPermission.current(editingId ? PERMISSIONS.FINANCE_EXPENSE_UPDATE : PERMISSIONS.FINANCE_EXPENSE_CREATE)) throw new Error('没有保存报销单权限')
      const payload = {
        title: title || undefined,
        remark: remark || undefined,
        items: items
          .filter(i => i.categoryId && Number(i.amount) > 0)
          .map<ExpenseClaimItem>(i => ({
            categoryId: Number(i.categoryId),
            amount: Number(i.amount),
            happenedAt: i.happenedAt,
            description: i.description || undefined,
          })),
      }
      return editingId ? updateExpenseClaimApi(editingId, payload) : createExpenseClaimApi(payload, createRequestKeyRef.current)
    },
    onSuccess: () => {
      if (!editingId) createRequestKeyRef.current = createRequestKey('expense.create')
      invalidate(); setFormOpen(false); toast.success(editingId ? '报销单已保存' : '报销单已创建')
    },
  })
  const draft = useDialogDraftGuard({
    open: formOpen, identity: editingId ?? 'new',
    dirty: baseline !== JSON.stringify({ title, remark, items }),
    pending: saveMut.isPending, onClose: () => setFormOpen(false),
  })
  const payMut = useMutation({
    // id 从调用参数取而不是读 payTarget 闭包：补录弹窗的确认回调是旧渲染里存下的函数，
    // 读闭包会拿到过期的单据。请求键同理由 guard 持有。
    mutationFn: ({ id, backfillReason }: { id: number; backfillReason?: string }) => {
      if (!currentPermission.current(PERMISSIONS.FINANCE_EXPENSE_PAY)) throw new Error('没有报销付款权限')
      guard.remember(`报销付款 ${money(payTarget?.totalAmount ?? 0)} · ${payTarget?.claimNo ?? ''}`)
      return payExpenseClaimApi(id, { accountId: Number(payAccount) }, guard.keyRef.current, backfillReason, { skipGlobalError: true })
    },
    onSuccess: (res) => {
      guard.settle()
      closePrompt()
      setPayTarget(null)
      setPayOverdraftConfirmed(false)
      // 202 申请单不是「付款成功」：业务一行未写、钱还没动。单号与去哪看进度必须一起说清楚，
      // 否则一句「已提交」很容易被当成钱已经付了。
      if (isBackfillApplication(res)) {
        toast.success(`已提交补录申请 ${res.applicationNo}，审批通过后才会记账；进度见「财务 › 跨期补录审批」`)
        return
      }
      invalidate()
      toast.success('付款完成，已记入账户流水')
    },
    onError: (e) => {
      const kind = guard.classify(e)
      // 期间已结账：不改业务日期（那是事实），改走补录申请；确认后用**同一个请求键**重发
      if (kind === 'period-closed' && payTarget) {
        const id = payTarget.id
        const accName = (accounts ?? []).find(a => String(a.id) === payAccount)?.name ?? '—'
        ask((e as Error).message, (
          <>
            报销付款 {money(payTarget.totalAmount)} · 账户「{accName}」
            <br />报销单 <span className="text-doc-code">{payTarget.claimNo}</span> · {payTarget.applicantName}
          </>
        ), reason => payMut.mutate({ id, backfillReason: reason }))
        return
      }
      // 未确认：提示条已说清「可能已成功、先查回执」，再弹一句「付款失败」会把人推向重复付款
      if (kind === 'uncertain') return
      toast.error(e instanceof Error ? e.message : '付款失败')
    },
  })
  const rejectMut = useMutation({
    mutationFn: ({ id, reason, owner }: { id: number; reason: string; owner: string }) => {
      if (owner !== scope.key || !scope.isCurrent() || !currentPermission.current(PERMISSIONS.FINANCE_EXPENSE_APPROVE)) throw new Error('审批权限或登录状态已变化，请重新打开报销单')
      return rejectExpenseClaimApi(id, reason)
    },
    onSuccess: (_response, { owner }) => {
      if (owner === scope.key && scope.isCurrent()) { invalidate(); setRejectTarget(null); toast.success('已驳回') }
    },
  })
  const approveMut = useMutation({
    mutationFn: ({ id, owner }: { id: number; owner: string }) => {
      if (owner !== scope.key || !scope.isCurrent() || !currentPermission.current(PERMISSIONS.FINANCE_EXPENSE_APPROVE)) throw new Error('审批权限或登录状态已变化，请重新打开报销单')
      return approveExpenseClaimApi(id)
    },
    onSuccess: (_response, { owner }) => {
      if (owner === scope.key && scope.isCurrent()) { invalidate(); toast.success('已批准，可付款') }
    },
  })
  function openReject(claim: ExpenseClaim) {
    if (!scope.isCurrent() || !currentPermission.current(PERMISSIONS.FINANCE_EXPENSE_APPROVE)) return
    rejectScope.current = scope.key
    setRejectTarget(claim)
    setRejectReason('')
  }

  function openForm(claim?: Awaited<ReturnType<typeof getExpenseClaimApi>>) {
    const title = claim?.title ?? ''
    const remark = claim?.remark ?? ''
    const items = claim ? claim.items.map(i => ({
      categoryId: String(i.categoryId), amount: String(i.amount),
      happenedAt: formatDisplayDate(i.happenedAt, ''), description: i.description ?? '',
    })) : [emptyItem()]
    setEditingId(claim?.id ?? null)
    setEditingNo(claim?.claimNo ?? '')
    setTitle(title)
    setRemark(remark)
    setItems(items)
    setBaseline(JSON.stringify({ title, remark, items }))
    setFormOpen(true)
  }
  function openCreate() {
    if (!canCreate || loadingEdit) return
    createRequestKeyRef.current = createRequestKey('expense.create')
    openForm()
  }
  async function openEdit(c: ExpenseClaim) {
    if (!canUpdate || loadingEdit) return
    const request = ++editRequest.generation
    setLoadingEdit(true)
    try {
      const claim = await getExpenseClaimApi(c.id)
      if (editRequest.generation === request && scope.isCurrent() && claim.id === c.id &&
          currentPermission.current(PERMISSIONS.FINANCE_EXPENSE_UPDATE)) openForm(claim)
    } catch {
      // 请求层展示读取失败，用户可以重新从该行打开编辑。
    } finally {
      if (editRequest.generation === request) setLoadingEdit(false)
    }
  }

  const columns: TableColumn<ExpenseClaim>[] = [
    { key: 'claimNo', title: '报销事由 / 单号', width: 204, render: (_, claim) => (
      <RecordIdentity title={claim.title || '—'} code={
        <button type="button" className="max-w-full whitespace-normal [overflow-wrap:anywhere] rounded text-left font-medium text-primary hover:underline focus-visible:outline focus-visible:outline-ring"
          onClick={() => setDetailId(claim.id)}>{claim.claimNo}</button>
      } />
    ) },
    { key: 'applicantName', title: '申请人', width: 110 },
    { key: 'status', title: '状态', width: 100, render: (_, row) => {
      const c = row as ExpenseClaim
      return <SoftStatusLabel label={c.statusName} tone={c.statusTone as StatusTone} />
    }},
    { key: 'totalAmount', title: '金额', width: 110, align: 'right', noWrap: true, render: v => <span className="font-medium tabular-nums">{money(v as number)}</span> },
    { key: 'itemCount', title: '笔数', width: 80, align: 'right', noWrap: true, render: v => <span className="tabular-nums">{`${v ?? 0} 笔`}</span> },
    { key: 'createdAt', title: '创建日期', width: 124, noWrap: true, render: v => <span className="tabular-nums">{formatDisplayDate(String(v))}</span> },
    { key: 'approvedByName', title: '审批人', width: 110, render: v => (v as string) || <span className="text-muted-foreground">—</span> },
    { key: 'paidAccountName', title: '付款账户', width: 140, render: v => (v as string) || <span className="text-muted-foreground">—</span> },
    { key: 'id', title: '操作', width: 150, render: (_, row) => {
      const c = row as ExpenseClaim
      const menu: TableActionItem[] = []
      if (c.status === 1) {
        if (canUpdate) menu.push({ label: '编辑', afterMenuClose: true, onClick: () => void openEdit(c), disabled: loadingEdit })
        if (canCreate) menu.push({ label: '提交审批', onClick: () => void act(PERMISSIONS.FINANCE_EXPENSE_CREATE, () => submitExpenseClaimApi(c.id), '已提交审批') })
      }
      if (c.status === 2) {
        if (canCreate) menu.push({ label: '撤回', onClick: () => void act(PERMISSIONS.FINANCE_EXPENSE_CREATE, () => withdrawExpenseClaimApi(c.id), '已撤回为草稿') })
        if (canApprove && c.approvalAllowed === true) {
          menu.push({ label: '批准', onClick: () => { if (!approveMut.isPending) approveMut.mutate({ id: c.id, owner: scope.key }) } })
          menu.push({ label: '驳回', afterMenuClose: true, onClick: () => openReject(c) })
        }
      }
      if (c.status === 3) {
        if (canPay) menu.push({ label: '付款', afterMenuClose: true, onClick: () => { setPayTarget(c); setPayAccount(''); setPayOverdraftConfirmed(false) } })
        if (canCreate) menu.push({ label: '撤回为草稿', onClick: () => void act(PERMISSIONS.FINANCE_EXPENSE_CREATE, () => withdrawExpenseClaimApi(c.id), '已撤回为草稿') })
      }
      if (canCreate && [1, 2, 5].includes(c.status)) {
        menu.push({ label: '取消', onClick: () => void act(PERMISSIONS.FINANCE_EXPENSE_CREATE, () => cancelExpenseClaimApi(c.id), '已取消') })
      }
      return (
        <TableActionsMenu
          primaryLabel="明细"
          primaryVariant="outline"
          onPrimaryClick={() => setDetailId(c.id)}
          items={menu}
        />
      )
    }},
  ]

  const summary = data?.summary

  return (
    <div className="space-y-4">
      <PageHeader
        title="费用报销"
        description="登记费用报销、审批与付款记录。"
        actions={(
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={() => downloadExport('/export/expense-claims', appliedFilters).catch(e => toast.error((e as Error).message))}>导出 Excel</Button>
            <Button variant="outline" onClick={() => setQueryOpen(true)}>查询</Button>
            {canCreate && <Button onClick={openCreate} disabled={loadingEdit}>新建报销单</Button>}
          </div>
        )}
      />


      {summary && !isError && <SummaryStrip items={[{ label: '报销总额', value: money(summary.totalAmount) }, { label: '待审批', value: money(summary.pendingAmount), tone: 'text-warning-ink' }, { label: '已付款', value: money(summary.paidAmount), tone: 'text-success-ink' }]} />}

      <div className="fc-filter-bar">
        <div className="sample-status-strip"><OrderStatusFilter label="报销状态分类" value={query.status}
          options={EXPENSE_STATUS_FILTERS} onChange={status => setQuery(current => ({ ...current, status }))} /></div>
        <div className="fc-filter-bar-filters" aria-label="已应用筛选">
          <AppliedDateRange label="创建日期" startDate={query.startDate} endDate={query.endDate} onClear={dropQ('startDate', 'endDate')} />
          <QueryChips chips={queryChips} onClearAll={() => setQuery(defaultExpenseQuery())} />
        </div>
      </div>

      {isError ? <QueryErrorState title="费用报销加载失败" error={error} onRetry={() => void refetch()} /> :
        <DataTable fluid virtualized columns={columns} data={data?.list || []} loading={isLoading} isFetching={isFetching} retainFocusedRow={!!(formOpen || detailId != null || payTarget || rejectTarget)} rowKey="id" scrollLabel="费用报销表格" columnStorageKey="finance-expenses" />}

      {!isError && !isLoading && data && <ListSummary total={total} unit="张" loaded={data.list.length} truncated={Boolean((data as { truncated?: boolean }).truncated)} />}

      <ExpensesQueryDialog open={queryOpen} initial={query} onClose={() => setQueryOpen(false)} onApply={(q) => { setQuery(q); }} />

      {/* 新建 / 编辑 */}
      <Dialog open={active && formOpen} onOpenChange={v => !v && draft.requestClose()}>
        <DialogContent ref={draft.contentRef} onFocusCapture={draft.rememberFocus} className="fc-form-dialog max-w-5xl">
          {/* 编辑态与默认（新建）态一眼可分 */}
          <DialogHeader description={editingId ? <>
                正在编辑：<span className="font-medium text-foreground">{editingNo || `#${editingId}`}{title ? ` · ${title}` : ''}</span>
              </> : ("填写报销事项、费用类别与明细。")}>
            <DialogTitle className="flex flex-wrap items-center gap-2">
              {editingId ? '编辑报销单' : '新建报销单'}
              {editingId && <EditModeBadge />}
            </DialogTitle>

          </DialogHeader>
          <div className="fc-form-dialog-body space-y-4 desktop-entry-controls">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-5 gap-y-4">
              <div className="space-y-1">
                <Label htmlFor={`${fieldId}-title`}>事由</Label>
                <Input id={`${fieldId}-title`} value={title} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setTitle(e.target.value)} placeholder="如：7月差旅与办公" />
              </div>
              <div className="space-y-1">
                <Label htmlFor={`${fieldId}-remark`}>备注</Label>
                <Input id={`${fieldId}-remark`} value={remark} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setRemark(e.target.value)} />
              </div>
            </div>

            <div className="rounded-lg border border-border">
              <div className="flex items-center justify-between border-b bg-muted/40 px-3 py-2">
                <span className="text-sm font-medium">费用明细</span>
                <div className="flex items-center gap-3 text-xs">
                  <span className="text-muted-foreground">合计 <span className="tabular-nums font-medium text-foreground">{money(totalAmount)}</span></span>
                  <Button size="sm" variant="outline" onClick={() => setItems(p => [...p, emptyItem()])}>添加一行</Button>
                </div>
              </div>
              <div className="overflow-x-auto p-3">
                <div className="min-w-[640px] space-y-2">
                  {items.map((it, idx) => (
                    <div key={idx} className="grid grid-cols-12 items-center gap-2">
                      <Select value={it.categoryId} onValueChange={v => setItems(p => p.map((x, i) => i === idx ? { ...x, categoryId: v } : x))}>
                        <SelectTrigger className="col-span-3 h-9" aria-label={`第 ${idx + 1} 行费用类别`}><SelectValue placeholder="费用类别" /></SelectTrigger>
                        <SelectContent>
                          {(categories ?? []).map(c => <SelectItem key={c.id} value={String(c.id)}>{c.name}</SelectItem>)}
                        </SelectContent>
                      </Select>
                      <Input
                        type="number" min="0.01" step="0.01" placeholder="金额" aria-label={`第 ${idx + 1} 行金额`} className="col-span-2 h-9 text-right tabular-nums"
                        value={it.amount}
                        onChange={(e: React.ChangeEvent<HTMLInputElement>) => setItems(p => p.map((x, i) => i === idx ? { ...x, amount: e.target.value } : x))}
                      />
                      <div className="col-span-3">
                        <DatePicker aria-label={`第 ${idx + 1} 行发生日期`} value={it.happenedAt} className="h-9"
                          onChange={v => setItems(p => p.map((x, i) => i === idx ? { ...x, happenedAt: v } : x))} />
                      </div>
                      <Input
                        placeholder="说明" aria-label={`第 ${idx + 1} 行说明`} className="col-span-3 h-9"
                        value={it.description}
                        onChange={(e: React.ChangeEvent<HTMLInputElement>) => setItems(p => p.map((x, i) => i === idx ? { ...x, description: e.target.value } : x))}
                      />
                      <Button size="sm" variant="ghost" className="col-span-1"
                        disabled={items.length === 1}
                        onClick={() => setItems(p => p.filter((_, i) => i !== idx))}>
                        删除
                      </Button>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" disabled={draft.locked} onClick={draft.requestClose}>取消</Button>
            {(editingId ? canUpdate : canCreate) && <Button disabled={totalAmount <= 0 || saveMut.isPending} onClick={() => saveMut.mutate()}>
              {saveMut.isPending ? '保存中…' : `${editingId ? '保存修改' : '保存'}（${money(totalAmount)}）`}
            </Button>}
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ConfirmDialog {...draft.discardProps}
        confirmText="放弃本次修改"
        description={editingId ? '关闭后会保留已保存的报销单，本次输入会丢失。' : '关闭后本次填写的报销单草稿会丢失。'} />

      <ApprovalHandoffNotice {...handoff} />
      {/* 明细 */}
      <Dialog open={shownDetailId != null} onOpenChange={v => !v && !approveMut.isPending && closeDetail()}>
        <DialogContent className="fc-form-dialog max-w-3xl">
          <DialogHeader description={detail?.status === 5 ? <>
            {detail.rejectReason && <span className="text-destructive-ink">驳回原因：{detail.rejectReason} </span>}
            申请人如需继续报销，请补齐资料后新建报销单。
          </> : '核对报销明细、审批与付款进度。'}><DialogTitle>报销单 — <span className="text-doc-code-strong">{detail?.claimNo}</span></DialogTitle></DialogHeader>
          <div className="fc-form-dialog-body space-y-4">
            <OrderDetailSections type="expense" id={shownDetailId || 0}>
              {!handoff.open && manualDetail.isLoading && !detail ? (
                <div className="py-8 text-center text-sm text-muted-foreground" role="status">正在加载报销明细…</div>
              ) : !handoff.open && manualDetail.isError && !detail ? (
                <div role="alert">
                  <QueryErrorState compact title="报销明细加载失败" error={manualDetail.error} onRetry={() => void manualDetail.refetch()} />
                </div>
              ) : (
                <>
                  {!handoff.open && manualDetail.isError && detail && (
                    <div role="alert" className="flex items-center justify-between gap-3 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-sm text-warning-ink">
                      <span>明细刷新失败，当前显示上次读取的数据。</span>
                      <Button size="sm" variant="outline" onClick={() => void manualDetail.refetch()}>重试</Button>
                    </div>
                  )}
                  {detail && (
                    <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
                      <span>{detail.applicantName}</span>
                      <SoftStatusLabel label={detail.statusName} tone={detail.statusTone as StatusTone} />
                      <span>· 合计 <span className="font-medium text-foreground tabular-nums">{money(detail.totalAmount)}</span></span>
                      {detail.approvedByName && <span>· 审批 {detail.approvedByName}</span>}
                      {detail.paidAccountName && <span>· 付款账户 {detail.paidAccountName}</span>}
                    </div>
                  )}
                  <div className="overflow-x-auto rounded-md border">
                    <ReportTable className="w-full text-sm">
                      <thead className="text-xs text-muted-foreground">
                        <tr>
                          <th className="px-2 py-1.5 text-left">类别</th>
                          <th className="px-2 py-1.5 text-left">发生日期</th>
                          <th className="px-2 py-1.5 text-left">说明</th>
                          <th className="px-2 py-1.5 text-right">金额</th>
                        </tr>
                      </thead>
                      <tbody>
                        {detail?.items?.map((i, idx) => (
                          <tr key={idx} className="border-t">
                            <td className="px-2 py-1.5">{i.categoryName}</td>
                            <td className="px-2 py-1.5 tabular-nums">{formatDisplayDate(String(i.happenedAt))}</td>
                            <td className="px-2 py-1.5 text-muted-foreground">{i.description || '—'}</td>
                            <td className="px-2 py-1.5 text-right tabular-nums">{money(i.amount)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </ReportTable>
                  </div>
                </>
              )}
            </OrderDetailSections>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={closeDetail} disabled={approveMut.isPending}>关闭</Button>
            {canApproveDetail && detail && <>
              <Button variant="outline" disabled={approveMut.isPending} onClick={() => { closeDetail(); openReject(detail) }}>驳回</Button>
              <Button disabled={approveMut.isPending} onClick={() => approveMut.mutate({ id: detail.id, owner: scope.key }, {
                onSuccess: () => { if (scope.isCurrent()) closeDetail() },
              })}>{approveMut.isPending ? '批准中…' : '批准'}</Button>
            </>}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 付款 */}
      {(() => {
        const selectedPayAcc = (accounts ?? []).find(a => String(a.id) === payAccount)
        const payWouldOverdraft = Boolean(payTarget && selectedPayAcc && payTarget.totalAmount > selectedPayAcc.currentBalance + 1e-6)
        const closePayDialog = () => { setPayTarget(null); setPayOverdraftConfirmed(false) }
        return (
          <Dialog open={!!payTarget && canPay} onOpenChange={v => { if (!v && !payMut.isPending) closePayDialog() }}>
            <DialogContent className="fc-form-dialog">
              <DialogHeader description={<>{<>
                将从所选账户支出 <span className="font-semibold text-foreground tabular-nums">{payTarget ? money(payTarget.totalAmount) : ''}</span>，
                并写入该账户流水。付款后单据不可再改。
              </>}</>}><DialogTitle>报销付款 — {payTarget?.claimNo}</DialogTitle></DialogHeader>
              <div className="fc-form-dialog-body space-y-4 desktop-entry-controls">
                <div className="space-y-1">
                  <Label htmlFor={`${fieldId}-pay-account`}>付款账户 *</Label>
                  <Select value={payAccount} disabled={payMut.isPending} onValueChange={v => { setPayAccount(v); setPayOverdraftConfirmed(false) }}>
                    <SelectTrigger id={`${fieldId}-pay-account`} className="h-9"><SelectValue placeholder="请选择账户" /></SelectTrigger>
                    <SelectContent>
                      {(accounts ?? []).map(a => (
                        <SelectItem key={a.id} value={String(a.id)}>{a.name}（余额 {money(a.currentBalance)}）</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                {payOverdraftConfirmed && payWouldOverdraft && selectedPayAcc && payTarget && (
                  <div role="alert" className="space-y-1 rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive-ink">
                    <p className="font-medium">账户余额不足</p>
                    <p className="tabular-nums">
                      账户「{selectedPayAcc.name}」当前余额 {money(selectedPayAcc.currentBalance)}，本次付款 {money(payTarget.totalAmount)} 将形成负余额。确认继续？
                    </p>
                  </div>
                )}
              </div>
              <DialogFooter>
                <Button variant="outline" disabled={payMut.isPending} onClick={closePayDialog}>取消</Button>
                <Button
                  variant={payOverdraftConfirmed && payWouldOverdraft ? 'destructive' : 'default'}
                  disabled={!payAccount || payMut.isPending}
                  onClick={() => {
                    // 报销付款恒为账户支出，透支前在弹窗内二次确认（后端仍允许，属软性提示）
                    if (payWouldOverdraft && !payOverdraftConfirmed) {
                      setPayOverdraftConfirmed(true)
                      return
                    }
                    if (payTarget) payMut.mutate({ id: payTarget.id })
                  }}
                >
                  {payMut.isPending ? '付款中…' : (payOverdraftConfirmed && payWouldOverdraft ? '仍然付款' : '确认付款')}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        )
      })()}

      {/* 「结果未确认」提示条：提交超时/断网时钱可能已经出账，唯一能确定成没成的办法是查回执 */}
      <UncertainSubmitNotice
        visible={guard.uncertain}
        pending={guard.checkMut.isPending}
        what={guard.lastLabelRef.current ?? undefined}
        onCheck={() => guard.checkLastResult(() => {
          invalidate()
          toast.success('上次提交的报销付款已成功，无需重复付款')
          setPayTarget(null)
        })}
      />

      {/* 跨期补录申请：付款日期落在已结账期间时由后端 409 触发，确认后用同一个请求键重发 */}
      <BackfillRequestDialog
        open={!!prompt}
        onClose={closePrompt}
        message={prompt?.message ?? ''}
        summary={prompt?.summary}
        pending={payMut.isPending}
        onConfirm={reason => prompt?.onConfirm(reason)}
      />

      {/* 驳回 */}
      <Dialog open={!!rejectTarget && canApprove && rejectScope.current === scope.key} onOpenChange={v => !v && !rejectMut.isPending && setRejectTarget(null)}>
        <DialogContent className="fc-form-dialog">
          <DialogHeader description="填写驳回原因。申请人补齐资料后需新建报销单。"><DialogTitle>驳回报销单 — {rejectTarget?.claimNo}</DialogTitle></DialogHeader>
          <div className="fc-form-dialog-body space-y-4">
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-reject-reason`}>驳回原因 *</Label>
              <Textarea id={`${fieldId}-reject-reason`} aria-label="驳回原因" className="min-h-28" value={rejectReason} onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => setRejectReason(e.target.value)}
                placeholder="如：缺少发票，请补齐资料后新建报销单" />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRejectTarget(null)} disabled={rejectMut.isPending}>取消</Button>
            <Button disabled={!rejectReason.trim() || rejectMut.isPending} onClick={() => {
              if (rejectTarget) rejectMut.mutate({ id: rejectTarget.id, reason: rejectReason.trim(), owner: rejectScope.current })
            }}>
              {rejectMut.isPending ? '提交中…' : '确认驳回'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
