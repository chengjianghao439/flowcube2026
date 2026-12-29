import { SecondaryActions } from '@/components/shared/CompactDisclosure'
import { useVisibleQuery } from '@/hooks/useVisibleQuery'
import { ReportTable } from '@/components/shared/ReportTable'
import { money } from '@/lib/format'
import { useContext, useId, useState, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { TabPathContext } from '@/components/layout/TabPathContext'
import { useSectionActive } from '@/components/layout/SectionVisibilityContext'
import { useDirtyGuard } from '@/hooks/useDirtyGuard'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import PageHeader from '@/components/shared/PageHeader'
import { SummaryStrip } from '@/components/shared/SummaryStrip'
import DataTable from '@/components/shared/DataTable'
import ListSummary from '@/components/shared/ListSummary'
import TableActionsMenu from '@/components/shared/TableActionsMenu'
import { QueryDialog } from '@/components/shared/QueryDialog'
import { QueryChips, type QueryChip } from '@/components/shared/QueryChips'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { activeTone } from '@/lib/statusTone'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import { toast } from '@/lib/toast'
import { formatDisplayDate } from '@/lib/dateTime'
import { downloadExport } from '@/lib/exportDownload'
import { usePermission } from '@/hooks/usePermission'
import { hasPermission } from '@/lib/permissions'
import { useAuthStore } from '@/store/authStore'
import { useCompanyStore } from '@/store/companyStore'
import { EditModeBadge } from '@/components/shared/EditModeBadge'
import { PERMISSIONS } from '@/lib/permission-codes'
import { createRequestKey } from '@/lib/requestKey'
import { ApiClientError, getApiClientBaseRevision, subscribeApiClientBaseURL } from '@/api/client'
import { fundAmountError, useFundRequest } from './useFundRequest'
import {
  getAccountsApi, getFinanceAccountApi, getActiveAccountsApi, createAccountApi, updateAccountApi, deleteAccountApi,
  adjustAccountApi, getAccountTransactionsApi, checkAccountsConsistencyApi,
  createFundTransferApi, createOtherFundTransactionApi, type FinanceAccount, type AccountConsistency,
} from '@/api/finance'
import { todayYmd } from '@/lib/dateTime'
import { DatePicker } from '@/components/shared/DatePicker'
import type { TableColumn } from '@/types'

const TYPE_OPTIONS = [
  ['1', '银行账户'], ['2', '现金'], ['3', '支付宝'], ['4', '微信'], ['5', '其他'],
] as const

const EMPTY_FORM = {
  name: '', type: '1', accountNo: '', bankName: '', holder: '',
  openingBalance: '0', sortOrder: '0', remark: '', isActive: true, requireInvoice: false,
}

const OTHER_CATEGORY_PRESETS = [
  { code: '银行手续费', label: '银行手续费' },
  { code: '银行利息', label: '银行利息收入' },
  { code: '税费缴纳', label: '税费缴纳' },
  { code: '社保公积金', label: '社保/公积金缴纳' },
  { code: '押金备用金', label: '押金/备用金收付' },
  { code: '营业外收入', label: '营业外收入' },
  { code: '营业外支出', label: '营业外支出' },
  { code: '其他收支', label: '其他收支' },
] as const

interface AcctQuery { keyword: string; type: string; isActive: string }
interface AdjustmentIntent {
  id: number
  expectedBalance: number
  targetBalance: number
  remark: string
  requestKey: string
}
const EMPTY_ACCT_QUERY: AcctQuery = { keyword: '', type: '', isActive: '' }
const TYPE_NAME: Record<string, string> = Object.fromEntries(TYPE_OPTIONS.map(([v, l]) => [v, l]))

/** 资金账户查询弹窗：关键字 + 账户类型 + 启用状态。条件收在弹窗里，页面右上角只留「查询」入口。 */
function AccountsQueryDialog({ open, initial, onClose, onApply }: {
  open: boolean; initial: AcctQuery; onClose: () => void; onApply: (q: AcctQuery) => void
}) {
  const fieldId = useId()
  const [v, setV] = useState<AcctQuery>(initial)
  useEffect(() => { if (open) setV(initial) }, [open, initial])
  function apply() {
    onApply(v)
    onClose()
  }
  return (
    <QueryDialog open={open} dialogId="finance-accounts-query" title="查询资金账户" width={520}
      onClose={onClose} resetLabel="清空" onReset={() => setV(EMPTY_ACCT_QUERY)} onApply={apply}>
      <div className="grid gap-3 px-5 py-4">
        <div className="space-y-1">
          <Label htmlFor={`${fieldId}-keyword`}>关键字</Label>
          <Input id={`${fieldId}-keyword`} className="h-9" placeholder="编码 / 名称 / 账号" value={v.keyword}
            onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) apply() }}
            onChange={(e: React.ChangeEvent<HTMLInputElement>) => setV(p => ({ ...p, keyword: e.target.value }))} />
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor={`${fieldId}-type`}>账户类型</Label>
            <Select value={v.type || '__all__'} onValueChange={x => setV(p => ({ ...p, type: x === '__all__' ? '' : x }))}>
              <SelectTrigger id={`${fieldId}-type`} className="h-9"><SelectValue placeholder="全部" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="__all__">全部</SelectItem>
                {TYPE_OPTIONS.map(([val, l]) => <SelectItem key={val} value={val}>{l}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${fieldId}-active`}>状态</Label>
            <Select value={v.isActive || '__all__'} onValueChange={x => setV(p => ({ ...p, isActive: x === '__all__' ? '' : x }))}>
              <SelectTrigger id={`${fieldId}-active`} className="h-9"><SelectValue placeholder="全部" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="__all__">全部</SelectItem>
                <SelectItem value="1">启用</SelectItem>
                <SelectItem value="0">停用</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>
      </div>
    </QueryDialog>
  )
}

function mayDeleteFinanceAccount() {
  const user = useAuthStore.getState().user
  return hasPermission(user?.permissions, PERMISSIONS.FINANCE_ACCOUNT_DELETE, user?.roleId)
}

function hasConsistentCounts(result: AccountConsistency) {
  return Number.isSafeInteger(result?.checked) && result.checked >= 0
    && Number.isSafeInteger(result.mismatchCount) && result.mismatchCount >= 0 && result.mismatchCount <= result.checked
    && Array.isArray(result.mismatches) && result.mismatches.length === result.mismatchCount
    && result.mismatches.every(item => Number.isSafeInteger(item?.id) && item.id > 0
      && Number.isFinite(item.recorded) && Number.isFinite(item.expected))
}

async function readAccountTransactions(accountId: number, signal: AbortSignal) {
  const config = { signal, skipGlobalError: true, automaticReplay: false as const }
  const [account, transactions] = await Promise.all([
    getFinanceAccountApi(accountId, config),
    getAccountTransactionsApi({ accountId, pageSize: 200 }, config),
  ])
  if (account?.id !== accountId || !Number.isFinite(account.currentBalance)
    || !Array.isArray(transactions?.list) || transactions.list.some(row => row?.accountId !== accountId)
    || !Number.isSafeInteger(transactions.pagination?.total) || transactions.pagination.total < transactions.list.length
    || !Number.isFinite(transactions.summary?.inAmount) || !Number.isFinite(transactions.summary.outAmount)) {
    throw Error('账户和流水信息不完整，请重新查询')
  }
  // 该窗口只传账户，不筛选日期或类型，后端按发生日和编号倒序。仅比较界面显示到分的读数。
  const last = transactions.pagination.page === 1 && transactions.pagination.total > 0 ? transactions.list[0] : undefined
  const displayed = (amount: number) => money(Math.abs(amount) < 0.005 ? 0 : amount)
  const showDifference = last && Number.isFinite(last.balanceAfter) && displayed(last.balanceAfter) !== displayed(account.currentBalance)
  return { ...transactions, currentBalance: account.currentBalance, differingBalance: showDifference ? last.balanceAfter : null }
}

function FundNotice({ request }: { request: ReturnType<typeof useFundRequest> }) {
  if (!request.error && !request.pending) return null
  return (
    <div className="col-span-full space-y-2 text-sm" role="alert">
      {request.pending && <p>上次提交结果待确认。请先核对结果，或按原内容重试。</p>}
      {request.error && <p className="text-destructive-ink">{request.error}</p>}
      {request.pending && <Button type="button" variant="outline" disabled={request.busy} onClick={request.check}>核对结果</Button>}
    </div>
  )
}

export default function FinanceAccountsPage() {
  const { can } = usePermission()
  const userId = useAuthStore(s => s.user?.id)
  const session = useAuthStore(s => s.sessionGeneration)
  const revision = useSyncExternalStore(subscribeApiClientBaseURL, getApiClientBaseRevision)
  const owner = `${userId}:${session}:${revision}`
  if (!can(PERMISSIONS.FINANCE_ACCOUNT_VIEW)) return <p role="alert">没有查看资金账户的权限</p>
  return <AccountsContent key={owner} owner={owner} />
}

function AccountsContent({ owner }: { owner: string }) {
  const visible = useSectionActive()
  const companyId = useCompanyStore(s => s.companyId)
  const fieldId = useId()
  const qc = useQueryClient()
  const { can } = usePermission()
  const canCreate = can(PERMISSIONS.FINANCE_ACCOUNT_CREATE)
  const canUpdate = can(PERMISSIONS.FINANCE_ACCOUNT_UPDATE)
  const canAdjust = can(PERMISSIONS.FINANCE_ACCOUNT_ADJUST)
  const canDelete = can(PERMISSIONS.FINANCE_ACCOUNT_DELETE)

  const [query, setQuery] = useState<AcctQuery>(EMPTY_ACCT_QUERY)
  const [queryOpen, setQueryOpen] = useState(false)
  const [formOpen, setFormOpen] = useState(false)
  const [editing, setEditing] = useState<FinanceAccount | null>(null)
  const [form, setForm] = useState(EMPTY_FORM)
  const initialForm = useRef(EMPTY_FORM)
  const [txAccount, setTxAccount] = useState<FinanceAccount | null>(null)
  const [adjustTarget, setAdjustTarget] = useState<FinanceAccount | null>(null)
  const [adjustBalance, setAdjustBalance] = useState('')
  const [adjustRemark, setAdjustRemark] = useState('')
  const [adjustConflict, setAdjustConflict] = useState('')
  const lastAdjustment = useRef<AdjustmentIntent | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<FinanceAccount | null>(null)
  const [transferOpen, setTransferOpen] = useState(false)
  const [transferForm, setTransferForm] = useState({ fromAccountId: '', toAccountId: '', amount: '', happenedAt: todayYmd(), remark: '' })
  const [otherOpen, setOtherOpen] = useState(false)
  const [otherForm, setOtherForm] = useState({ accountId: '', direction: '2' as '1' | '2', amount: '', counterpartAccountCode: '银行手续费', happenedAt: todayYmd(), partyName: '', remark: '' })
  const initialTransfer = useRef(transferForm)
  const initialOther = useRef(otherForm)
  const [checkingConsistency, setCheckingConsistency] = useState(false)
  const checkInFlight = useRef<AbortController | null>(null)
  // 自检覆盖全部资金账户。直接订阅以捕捉同轮切回，保留正在编辑的资金表单。
  useLayoutEffect(() => {
    function discardReads() {
      checkInFlight.current?.abort()
      checkInFlight.current = null
      setCheckingConsistency(false)
      setTxAccount(null)
    }
    if (!visible) discardReads()
    const stopCompany = useCompanyStore.subscribe((state, previous) => {
      if (state.companyId !== previous.companyId) discardReads()
    })
    const stopAuth = useAuthStore.subscribe(({ user, sessionGeneration }, previous) => {
      if (sessionGeneration !== previous.sessionGeneration || user?.id !== previous.user?.id
        || !hasPermission(user?.permissions, PERMISSIONS.FINANCE_ACCOUNT_VIEW, user?.roleId)) discardReads()
    })
    return () => {
      stopCompany()
      stopAuth()
      checkInFlight.current?.abort()
      checkInFlight.current = null
    }
  }, [visible])
  useEffect(() => {
    if (!canDelete) setDeleteTarget(null)
  }, [canDelete])

  const { data, isLoading, isFetching, isError, error, refetch } = useVisibleQuery({
    queryKey: ['finance-accounts', query, owner],
    queryFn: () => getAccountsApi({
      keyword: query.keyword || undefined,
      type: query.type || undefined,
      isActive: query.isActive || undefined,
    }),
  })

  const queryChips: QueryChip[] = []
  const dropQ = (k: keyof AcctQuery) => () => setQuery(q => ({ ...q, [k]: '' }))
  if (query.keyword) queryChips.push({ key: 'kw', text: `搜索：${query.keyword}`, onClear: dropQ('keyword') })
  if (query.type) queryChips.push({ key: 'type', text: `类型：${TYPE_NAME[query.type] ?? query.type}`, onClear: dropQ('type') })
  if (query.isActive) queryChips.push({ key: 'act', text: `状态：${query.isActive === '1' ? '启用' : '停用'}`, onClear: dropQ('isActive') })
  const transactionsQuery = useVisibleQuery({
    queryKey: ['finance-account-transactions', txAccount?.id, owner, companyId],
    queryFn: ({ signal }) => readAccountTransactions(txAccount!.id, signal),
    enabled: !!txAccount, retry: false, staleTime: 0, gcTime: 0,
  })
  const transactions = transactionsQuery.isSuccess && transactionsQuery.fetchStatus === 'idle' ? transactionsQuery.data : undefined

  // 未筛选的账户列表已包含全部可选项。筛选后，资金操作独立查询启用账户。
  const filtered = queryChips.length > 0
  const available = useVisibleQuery({
    queryKey: ['finance-accounts', 'active-options', owner, companyId],
    enabled: filtered && canAdjust && (transferOpen || otherOpen),
    queryFn: async ({ signal }) => {
      const options = await getActiveAccountsApi({ signal, skipGlobalError: true, automaticReplay: false })
      if (!Array.isArray(options) || options.some(a => !Number.isSafeInteger(a?.id) || a.id <= 0 || !Number.isFinite(a.currentBalance))) {
        throw Error('账户信息不完整，请重新查询')
      }
      return options
    },
    retry: false, staleTime: 0, gcTime: 0,
  })
  const optionsError = filtered ? available.isError : isError
  const loadingOptions = filtered ? available.fetchStatus !== 'idle' || available.isPending : isLoading || isFetching
  const choices = optionsError || loadingOptions ? [] : (filtered ? available.data : data?.list)?.filter(a => a.isActive) ?? []
  const hasAccount = (id: string) => choices.some(account => String(account.id) === id)
  const canTransfer = hasAccount(transferForm.fromAccountId) && hasAccount(transferForm.toAccountId)
    && transferForm.fromAccountId !== transferForm.toAccountId
  const optionsNotice = optionsError
    ? <QueryErrorState error={filtered ? available.error : error} onRetry={() => void (filtered ? available.refetch() : refetch())} title="可用账户加载失败" compact />
    : loadingOptions && <p role="status" className="text-sm text-muted-foreground">正在核对可用账户…</p>

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ['finance-accounts'] })
    qc.invalidateQueries({ queryKey: ['finance-account-transactions'] })
    // 账户余额变化会改变看板的余额分布与收支，看板缓存与发票跟踪缓存一并失效
    qc.invalidateQueries({ queryKey: ['finance-dashboard'] })
    qc.invalidateQueries({ queryKey: ['acct-invoice-order-tracking'] })
  }

  const supportsReceipts = !isError && data?.fundRequestVersion === 1
  const opening = useFundRequest('finance.account.create', supportsReceipts, code => {
    invalidate()
    if (editing) return
    setFormOpen(false)
    setForm(EMPTY_FORM)
    if (code) toast.success(`账户已创建（${code}）`)
  })
  const editMut = useMutation({
    mutationFn: ({ id, body }: { id: number; body: object }) => updateAccountApi(id, body),
    onSuccess: () => { invalidate(); setFormOpen(false); toast.success('账户已保存') },
  })
  const saving = editMut.isPending || opening.busy
  function saveAccount() {
    if (saving || (editing ? !canUpdate : !canCreate)) return
    const invalid = fundAmountError(form.openingBalance)
    if (invalid && !editing) return opening.setError(invalid)
    const payload = {
      name: form.name.trim(),
      type: Number(form.type),
      accountNo: form.accountNo || undefined,
      bankName: form.bankName || undefined,
      holder: form.holder || undefined,
      openingBalance: Number(form.openingBalance) || 0,
      requireInvoice: form.requireInvoice,
      sortOrder: Number(form.sortOrder) || 0,
      remark: form.remark || undefined,
    }
    if (editing) editMut.mutate({ id: editing.id, body: { ...payload, isActive: form.isActive } })
    else void opening.submit(payload, createAccountApi)
  }
  const adjustMut = useMutation({
    mutationFn: ({ id, expectedBalance, targetBalance, remark, requestKey }: AdjustmentIntent) =>
      adjustAccountApi(id, { expectedBalance, targetBalance, remark: remark || undefined }, requestKey),
    onSuccess: (res) => {
      invalidate(); setAdjustTarget(null)
      toast.success(`余额已调整为 ${money(res.balance)}（${res.diff < 0 ? '减少' : '增加'} ${money(Math.abs(res.diff))}）`)
    },
    onError: (error, intent) => {
      if (!(error instanceof ApiClientError) || error.code !== 'FINANCE_ACCOUNT_BALANCE_CHANGED') return
      const currentBalance = (error.data as { currentBalance?: unknown } | null)?.currentBalance
      if (typeof currentBalance !== 'number' || !Number.isFinite(currentBalance)) return
      invalidate()
      setAdjustConflict(error.message)
      setAdjustTarget(current => current?.id === intent.id ? { ...current, currentBalance } : current)
    },
  })
  const deleteMut = useMutation({
    mutationFn: (id: number) => {
      if (!mayDeleteFinanceAccount()) throw new Error('没有删除资金账户的权限')
      return deleteAccountApi(id)
    },
    onSuccess: () => { invalidate(); setDeleteTarget(null); toast.success('账户已删除') },
  })
  const transfer = useFundRequest('finance.transfer.create', supportsReceipts, transferNo => {
    invalidate()
    setTransferOpen(false)
    initialTransfer.current = { fromAccountId: '', toAccountId: '', amount: '', happenedAt: todayYmd(), remark: '' }
    setTransferForm(initialTransfer.current)
    if (transferNo) toast.success(`账户内部互转成功（${transferNo}）`)
  })
  function submitTransfer() {
    const invalid = fundAmountError(transferForm.amount)
    if (invalid) return transfer.setError(invalid)
    if (transferForm.fromAccountId === transferForm.toAccountId) return transfer.setError('转出账户和转入账户不能相同')
    if (!canTransfer) return transfer.setError('请重新选择可用的转出和转入账户')
    void transfer.submit({
      fromAccountId: Number(transferForm.fromAccountId),
      toAccountId: Number(transferForm.toAccountId),
      amount: Number(transferForm.amount),
      happenedAt: transferForm.happenedAt || undefined,
      remark: transferForm.remark.trim() || undefined,
    }, createFundTransferApi)
  }
  const other = useFundRequest('finance.other.create', supportsReceipts, bizNo => {
    invalidate()
    setOtherOpen(false)
    initialOther.current = { accountId: '', direction: '2', amount: '', counterpartAccountCode: '银行手续费', happenedAt: todayYmd(), partyName: '', remark: '' }
    setOtherForm(initialOther.current)
    if (bizNo) toast.success(`其他资金收支已登记（${bizNo}）`)
  })
  function submitOther() {
    if (!hasAccount(otherForm.accountId)) return other.setError('请重新选择可用的资金账户')
    const invalid = fundAmountError(otherForm.amount)
    if (invalid) return other.setError(invalid)
    void other.submit({
      accountId: Number(otherForm.accountId),
      direction: Number(otherForm.direction) as 1 | 2,
      amount: Number(otherForm.amount),
      counterpartAccountCode: otherForm.counterpartAccountCode.trim(),
      happenedAt: otherForm.happenedAt || undefined,
      partyName: otherForm.partyName.trim() || undefined,
      remark: otherForm.remark.trim() || undefined,
    }, createOtherFundTransactionApi)
  }
  const dirtyAccount = formOpen && (editing ? canUpdate : canCreate) && JSON.stringify(form) !== JSON.stringify(initialForm.current)
  const dirtyTransaction = canAdjust && (
    (!!adjustTarget && (adjustBalance !== String(adjustTarget.currentBalance) || !!adjustRemark))
    || (transferOpen && JSON.stringify(transferForm) !== JSON.stringify(initialTransfer.current))
    || (otherOpen && JSON.stringify(otherForm) !== JSON.stringify(initialOther.current))
  )
  useDirtyGuard(useContext(TabPathContext), dirtyAccount || dirtyTransaction
    || saving || adjustMut.isPending || transfer.busy || other.busy)

  async function runConsistencyCheck() {
    if (!visible || checkInFlight.current || !can(PERMISSIONS.FINANCE_ACCOUNT_VIEW)) return
    const controller = new AbortController()
    checkInFlight.current = controller
    setCheckingConsistency(true)
    try {
      const result = await checkAccountsConsistencyApi(controller.signal)
      if (controller.signal.aborted) return
      if (!hasConsistentCounts(result)) toast.error('无法核对账户余额，请刷新后重新自检')
      else if (result.checked === 0) toast.warning('没有可核对的资金账户')
      else if (result.mismatchCount) toast.warning(`共核对 ${result.checked} 个账户，其中 ${result.mismatchCount} 个账户余额与流水存在差异，请核查`)
      else toast.success(`全部 ${result.checked} 个资金账户余额与流水汇总一致`)
    } catch (e) {
      if (!controller.signal.aborted) toast.error(e instanceof ApiClientError && e.status === 403
        ? '没有查看资金账户的权限' : '账户余额核对失败，请稍后重试')
    } finally {
      if (checkInFlight.current === controller) {
        checkInFlight.current = null
        setCheckingConsistency(false)
      }
    }
  }

  function openCreate() {
    if (!canCreate) return
    if (editing || !opening.pending) setForm(EMPTY_FORM)
    opening.open()
    setEditing(null)
    initialForm.current = EMPTY_FORM
    setFormOpen(true)
  }
  function openAdjustment(account: FinanceAccount) {
    lastAdjustment.current = null
    setAdjustConflict('')
    setAdjustTarget(account)
    setAdjustBalance(String(account.currentBalance))
    setAdjustRemark('')
  }
  function confirmAdjustment() {
    if (!adjustTarget || adjustBalance === '' || adjustMut.isPending) return
    const { id, currentBalance: expectedBalance } = adjustTarget
    const targetBalance = Number(adjustBalance)
    if (targetBalance === expectedBalance) return
    const previous = lastAdjustment.current
    const requestKey = previous?.id === id && previous.expectedBalance === expectedBalance
      && previous.targetBalance === targetBalance && previous.remark === adjustRemark
      ? previous.requestKey
      : createRequestKey('finance-account-adjust')
    const intent = { id, expectedBalance, targetBalance, remark: adjustRemark, requestKey }
    lastAdjustment.current = intent
    adjustMut.mutate(intent)
  }
  function openEdit(a: FinanceAccount) {
    setEditing(a)
    initialForm.current = {
      name: a.name, type: String(a.type), accountNo: a.accountNo ?? '', bankName: a.bankName ?? '',
      holder: a.holder ?? '', openingBalance: String(a.openingBalance), sortOrder: String(a.sortOrder),
      remark: a.remark ?? '', isActive: a.isActive, requireInvoice: !!a.requireInvoice,
    }
    setForm(initialForm.current)
    setFormOpen(true)
  }

  const columns: TableColumn<FinanceAccount>[] = [
    { key: 'code', title: '编码', width: 100 },
    { key: 'name', title: '账户名称', width: 156, render: v => (v as string) || <span className="text-muted-foreground">—</span> },
    { key: 'type', title: '类型', width: 100, render: (_, row) => <SoftStatusLabel label={(row as FinanceAccount).typeName} tone="info" /> },
    { key: 'requireInvoice', title: '开票标记', width: 100, render: (_, row) => {
      const r = row as FinanceAccount
      return r.requireInvoice ? <SoftStatusLabel label="开票账户" tone="active" /> : <span className="text-xs text-muted-foreground">—</span>
    } },
    { key: 'accountNo', title: '账号', width: 180, render: (v, row) => {
      const r = row as FinanceAccount
      return v ? <span className="text-doc-code-muted">{String(v)}{r.bankName ? ` · ${r.bankName}` : ''}</span> : <span className="text-muted-foreground">—</span>
    }},
    { key: 'openingBalance', title: '期初余额', width: 184, noWrap: true, align: 'right', render: v => <span className="tabular-nums text-muted-foreground">{money(v as number)}</span> },
    { key: 'currentBalance', title: '当前余额', width: 184, noWrap: true, align: 'right', render: v => (
      <span className={`tabular-nums font-semibold ${Number(v) < 0 ? 'text-destructive-ink' : 'text-foreground'}`}>{money(v as number)}</span>
    )},
    { key: 'isActive', title: '状态', width: 80, render: (_, row) => {
      const r = row as FinanceAccount
      return <SoftStatusLabel label={r.isActive ? '启用' : '停用'} tone={activeTone(r.isActive)} />
    }},
    { key: 'id', title: '操作', width: 140, render: (_, row) => {
      const a = row as FinanceAccount
      return (
        <TableActionsMenu menuHeading={a.code || a.name}
          primaryLabel="流水"
          primaryVariant="outline"
          onPrimaryClick={() => setTxAccount(a)}
          items={[
            ...(canUpdate ? [{ label: '编辑', afterMenuClose: true, onClick: () => openEdit(a) }] : []),
            ...(canAdjust ? [{ label: '余额调整', afterMenuClose: true, onClick: () => openAdjustment(a) }] : []),
            ...(canDelete ? [{ label: '删除', destructive: true, afterMenuClose: true, onClick: () => {
              if (mayDeleteFinanceAccount()) setDeleteTarget(a)
            } }] : []),
          ]}
        />
      )
    }},
  ]

  const summary = data?.summary
  const adjustmentDiff = adjustTarget && adjustBalance !== '' ? Number(adjustBalance) - adjustTarget.currentBalance : null

  return (
    <div className="space-y-4">
      <PageHeader
        title="账户管理"
        description="余额由流水实时汇总，不可直接修改。"
        actions={(
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" disabled={checkingConsistency} onClick={() => void runConsistencyCheck()}>
              {checkingConsistency ? '核对中…' : '余额自检'}
            </Button>
            {canAdjust && <SecondaryActions label="资金操作">
              <Button variant="outline" onClick={() => { transfer.open(); setTransferOpen(true) }}>内部互转</Button>
              <Button variant="outline" onClick={() => { other.open(); setOtherOpen(true) }}>其他收支</Button>
            </SecondaryActions>}
            <Button variant="outline" onClick={() => downloadExport('/export/finance-accounts', {
              ...(query.keyword ? { keyword: query.keyword } : {}),
              ...(query.type ? { type: query.type } : {}),
              ...(query.isActive ? { isActive: query.isActive } : {}),
            }).catch(e => toast.error((e as Error).message))}>导出 Excel</Button>
            <Button variant="outline" onClick={() => setQueryOpen(true)}>查询</Button>
            {canCreate && <Button onClick={openCreate}>新建账户</Button>}
          </div>
        )}
      />


      {!isError && summary && <SummaryStrip items={[
        { label: `资金合计（${summary.accountCount} 个账户）`, value: money(summary.totalBalance) },
      ]} />}

      <QueryChips chips={queryChips} onClearAll={() => setQuery(EMPTY_ACCT_QUERY)} />

      {isError ? <QueryErrorState title="资金账户加载失败" error={error} onRetry={() => void refetch()} /> :
        <DataTable fluid virtualized scrollLabel="资金账户表格" columnStorageKey="finance-accounts-v2" columns={columns} data={data?.list || []} loading={isLoading} isFetching={isFetching} retainFocusedRow={!!(formOpen || txAccount || adjustTarget || deleteTarget)} rowKey="id" />}
      {!isError && !isLoading && data && <ListSummary total={data.summary?.accountCount ?? data.list.length} unit="个" />}

      <AccountsQueryDialog open={queryOpen} initial={query} onClose={() => setQueryOpen(false)} onApply={setQuery} />

      {/* 新建 / 编辑 */}
      <Dialog open={formOpen && (editing ? canUpdate : canCreate)} onOpenChange={v => { if (!v && !saving) setFormOpen(false) }}>
        <DialogContent className="fc-form-dialog max-w-2xl">
          {/* 编辑态与默认（新建）态一眼可分 */}
          <DialogHeader description={editing ? <>
                正在编辑：<span className="font-medium text-foreground">{editing.code ? `${editing.code} · ` : ''}{editing.name}</span>
              </> : ("填写账户资料与启用状态。")}>
            <DialogTitle className="flex flex-wrap items-center gap-2">
              {editing ? '编辑账户' : '新建账户'}
              {editing && <EditModeBadge />}
            </DialogTitle>

          </DialogHeader>
          <fieldset className="fc-form-dialog-body grid min-w-0 grid-cols-1 sm:grid-cols-2 gap-4" disabled={saving}>
            {!editing && <FundNotice request={opening} />}
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-name`}>账户名称 *</Label>
              <Input id={`${fieldId}-name`} maxLength={80} value={form.name} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setForm(f => ({ ...f, name: e.target.value }))} placeholder="如：工商银行基本户" />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-type`}>类型 *</Label>
              <Select value={form.type} onValueChange={v => setForm(f => ({ ...f, type: v }))}>
                <SelectTrigger id={`${fieldId}-type`} className="h-9"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {TYPE_OPTIONS.map(([v, l]) => <SelectItem key={v} value={v}>{l}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-account-no`}>账号</Label>
              <Input id={`${fieldId}-account-no`} maxLength={60} value={form.accountNo} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setForm(f => ({ ...f, accountNo: e.target.value }))} placeholder="现金账户可留空" />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-bank`}>开户行</Label>
              <Input id={`${fieldId}-bank`} maxLength={80} value={form.bankName} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setForm(f => ({ ...f, bankName: e.target.value }))} />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-holder`}>户名</Label>
              <Input id={`${fieldId}-holder`} maxLength={80} value={form.holder} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setForm(f => ({ ...f, holder: e.target.value }))} />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-opening`}>期初余额</Label>
              <Input id={`${fieldId}-opening`} type="number" step="0.01" value={form.openingBalance}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) => setForm(f => ({ ...f, openingBalance: e.target.value }))} />
              {editing && <p className="text-helper">已有流水后不可再改，需调整请用「余额调整」</p>}
            </div>
            <div className="space-y-1 col-span-full">
              <Label htmlFor={`${fieldId}-remark`}>备注</Label>
              <Input id={`${fieldId}-remark`} maxLength={300} value={form.remark} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setForm(f => ({ ...f, remark: e.target.value }))} />
            </div>
            <div className="col-span-full flex items-center gap-2">
              <input type="checkbox" id={`${fieldId}-require-invoice`} className="accent-primary" checked={form.requireInvoice}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) => setForm(f => ({ ...f, requireInvoice: e.target.checked }))} />
              <Label htmlFor={`${fieldId}-require-invoice`} className="cursor-pointer">
                需要开票/收票的指定账户（如对公基本户，走此账户收付款的采购/销售单自动进入「发票管理」跟踪）
              </Label>
            </div>
            {editing && (
              <div className="col-span-full flex items-center gap-2">
                <input type="checkbox" id={`${fieldId}-active`} className="accent-primary" checked={form.isActive}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) => setForm(f => ({ ...f, isActive: e.target.checked }))} />
                <Label htmlFor={`${fieldId}-active`} className="cursor-pointer">启用（停用后不可再选作收付款账户）</Label>
              </div>
            )}
          </fieldset>
          <DialogFooter>
            <Button variant="outline" disabled={saving} onClick={() => setFormOpen(false)}>取消</Button>
            <Button disabled={!form.name.trim() || saving || (!editing && opening.blocked)} onClick={saveAccount}>
              {saving ? '保存中…' : editing ? '保存修改' : opening.pending ? '按原内容重试' : '保存'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 账户流水 */}
      <Dialog open={!!txAccount} onOpenChange={v => !v && setTxAccount(null)}>
        <DialogContent className="fc-form-dialog max-w-4xl">
          <DialogHeader><DialogTitle>账户流水 — {txAccount?.name}</DialogTitle></DialogHeader>
          <div className="fc-form-dialog-body space-y-4">
            {transactions && (
              <div className="text-sm text-muted-foreground tabular-nums">
                当前余额 <span className="font-semibold text-foreground">{money(transactions.currentBalance)}</span>
                {' '}· 累计收入 <span className="text-success-ink">{money(transactions.summary.inAmount)}</span>
                {' '}· 累计支出 <span className="text-destructive-ink">{money(transactions.summary.outAmount)}</span>
              </div>
            )}
            {transactions && transactions.differingBalance != null && (
              <div role="status" className="flex flex-wrap items-center gap-2 text-sm text-warning-ink">
                <span>最新一笔流水后的余额 {money(transactions.differingBalance)} 与当前余额不同。请重新加载，若仍有差异，请执行余额自检。</span>
                <Button type="button" variant="outline" size="sm" onClick={() => void transactionsQuery.refetch()}>重新加载</Button>
              </div>
            )}
            {transactionsQuery.isError ? (
              <QueryErrorState error={transactionsQuery.error} onRetry={() => void transactionsQuery.refetch()} title="账户流水加载失败" compact />
            ) : !transactions ? (
              <p role="status" className="text-sm text-muted-foreground">正在加载账户流水…</p>
            ) : <div className="overflow-x-auto rounded-md border">
              <ReportTable className="w-full text-sm">
                <thead className="sticky top-0 text-xs text-muted-foreground">
                  <tr>
                    <th className="w-28 whitespace-nowrap px-2 py-1.5 text-left">日期</th>
                    <th className="px-2 py-1.5 text-left">类型</th>
                    <th className="px-2 py-1.5 text-left">关联单号</th>
                    <th className="px-2 py-1.5 text-left">往来方</th>
                    <th className="px-2 py-1.5 text-right">收入</th>
                    <th className="px-2 py-1.5 text-right">支出</th>
                    <th className="px-2 py-1.5 text-right">余额</th>
                  </tr>
                </thead>
                <tbody>
                  {transactions?.list.map(t => (
                    <tr key={t.id} className="border-t">
                      <td className="whitespace-nowrap px-2 py-1.5 tabular-nums">{formatDisplayDate(t.happenedAt)}</td>
                      <td className="px-2 py-1.5"><SoftStatusLabel label={t.bizTypeName} tone={t.bizType === 4 ? 'warning' : 'info'} /></td>
                      <td className="px-2 py-1.5 text-doc-code-muted">{t.bizNo || '—'}</td>
                      <td className="px-2 py-1.5">{t.partyName || '—'}</td>
                      <td className="px-2 py-1.5 text-right tabular-nums text-success-ink">{t.direction === 1 ? money(t.amount) : ''}</td>
                      <td className="px-2 py-1.5 text-right tabular-nums text-destructive-ink">{t.direction === 2 ? money(t.amount) : ''}</td>
                      <td className="px-2 py-1.5 text-right tabular-nums font-medium">{money(t.balanceAfter)}</td>
                    </tr>
                  ))}
                  {transactions && !transactions.list.length && (
                    <tr><td colSpan={7} className="px-2 py-6 text-center text-muted-foreground">该账户还没有流水</td></tr>
                  )}
                </tbody>
              </ReportTable>
            </div>}
            {transactions && transactions.pagination.total > transactions.list.length && (
              <p className="text-xs text-muted-foreground tabular-nums">
                明细显示最近 {transactions.list.length} 条，共 {transactions.pagination.total} 条。累计金额覆盖全部日期。
              </p>
            )}
          </div>
          <DialogFooter><Button variant="outline" onClick={() => setTxAccount(null)}>关闭</Button></DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 余额调整：不直接改余额，补一笔差额流水留痕 */}
      <Dialog open={!!adjustTarget} onOpenChange={v => !v && !adjustMut.isPending && setAdjustTarget(null)}>
        <DialogContent className="fc-form-dialog">
          <DialogHeader description={<>{<>
            账实不符时用它对平。系统会按差额补一笔「余额调整」流水，不会直接改写余额，调整过程可追溯。
          </>}</>}><DialogTitle>余额调整 — {adjustTarget?.name}</DialogTitle></DialogHeader>

          <div className="fc-form-dialog-body space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1">
                <Label htmlFor={`${fieldId}-current`}>当前余额</Label>
                <Input id={`${fieldId}-current`} value={adjustTarget ? money(adjustTarget.currentBalance) : ''} disabled className="bg-muted/50" />
              </div>
              <div className="space-y-1">
                <Label htmlFor={`${fieldId}-adjusted`}>调整后余额 *</Label>
                <Input id={`${fieldId}-adjusted`} type="number" step="0.01" value={adjustBalance} disabled={adjustMut.isPending}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) => setAdjustBalance(e.target.value)} />
              </div>
              <div className="space-y-1 col-span-full">
                <Label htmlFor={`${fieldId}-reason`}>调整原因</Label>
                <Input id={`${fieldId}-reason`} value={adjustRemark} disabled={adjustMut.isPending} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setAdjustRemark(e.target.value)} placeholder="如：与银行流水核对差异" />
              </div>
            </div>
            {adjustConflict && <p role="alert" className="text-sm text-destructive-ink">{adjustConflict}</p>}
            {adjustmentDiff === 0 && <p className="text-sm text-muted-foreground">目标余额与当前余额一致，无需调整。</p>}
            {adjustmentDiff != null && adjustmentDiff !== 0 && (
              <p className="text-sm">
                将产生差额流水：
                <span className={`ml-1 font-semibold tabular-nums ${adjustmentDiff > 0 ? 'text-success-ink' : 'text-destructive-ink'}`}>
                  {adjustmentDiff > 0 ? '+' : '-'}
                  {money(Math.abs(adjustmentDiff))}
                </span>
              </p>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" disabled={adjustMut.isPending} onClick={() => setAdjustTarget(null)}>取消</Button>
            <Button disabled={adjustmentDiff == null || adjustmentDiff === 0 || adjustMut.isPending} onClick={confirmAdjustment}>
              {adjustMut.isPending ? '调整中…' : '确认调整'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={canDelete && !!deleteTarget}
        loading={deleteMut.isPending}
        variant="destructive"
        title="删除账户"
        description={`确定删除账户「${deleteTarget?.name}」？有流水的账户不能删除，请改为停用。`}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => {
          if (canDelete && deleteTarget && !deleteMut.isPending) deleteMut.mutate(deleteTarget.id)
        }}
      />

      {/* 账户内部互转 */}
      <Dialog open={canAdjust && transferOpen} onOpenChange={v => { if (!v && !transfer.busy) setTransferOpen(false) }}>
        <DialogContent className="fc-form-dialog sm:max-w-lg">
          <DialogHeader description="账户间资金调拨（如银行提现/微信提现到对公户），自动生成成对互转流水。">
            <DialogTitle>账户内部互转</DialogTitle>
          </DialogHeader>
          {optionsNotice}
          <form id={`${fieldId}-transfer`} className="fc-form-dialog-body py-2"
            onSubmit={event => { event.preventDefault(); submitTransfer() }}>
            <fieldset className="min-w-0 space-y-3" disabled={transfer.busy}>
              <FundNotice request={transfer} />
              <div className="space-y-1">
                <Label htmlFor={`${fieldId}-transfer-from`}>转出账户 *</Label>
                <Select value={hasAccount(transferForm.fromAccountId) ? transferForm.fromAccountId : ''} disabled={!choices.length}
                  onValueChange={v => setTransferForm(f => ({ ...f, fromAccountId: v, toAccountId: v === f.toAccountId ? '' : f.toAccountId }))}>
                  <SelectTrigger id={`${fieldId}-transfer-from`} className="h-9"><SelectValue placeholder="选择转出账户" /></SelectTrigger>
                  <SelectContent>{choices.map(a => <SelectItem key={a.id} value={String(a.id)}>{a.name}（余额 {money(a.currentBalance)}）</SelectItem>)}</SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <Label htmlFor={`${fieldId}-transfer-to`}>转入账户 *</Label>
                <Select value={hasAccount(transferForm.toAccountId) ? transferForm.toAccountId : ''} disabled={!choices.length}
                  onValueChange={v => setTransferForm(f => ({ ...f, toAccountId: v }))}>
                  <SelectTrigger id={`${fieldId}-transfer-to`} className="h-9"><SelectValue placeholder="选择转入账户" /></SelectTrigger>
                  <SelectContent>{choices.filter(a => String(a.id) !== transferForm.fromAccountId).map(a => <SelectItem key={a.id} value={String(a.id)}>{a.name}</SelectItem>)}</SelectContent>
                </Select>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1"><Label htmlFor={`${fieldId}-transfer-amount`}>互转金额 *</Label><Input id={`${fieldId}-transfer-amount`} type="number" step="0.01" className="text-right tabular-nums" value={transferForm.amount} onChange={e => setTransferForm(f => ({ ...f, amount: e.target.value }))} /></div>
                <div className="space-y-1"><Label htmlFor={`${fieldId}-transfer-date`}>发生日期</Label><DatePicker id={`${fieldId}-transfer-date`} value={transferForm.happenedAt} onChange={v => setTransferForm(f => ({ ...f, happenedAt: v }))} /></div>
              </div>
              <div className="space-y-1"><Label htmlFor={`${fieldId}-transfer-remark`}>备注</Label><Input id={`${fieldId}-transfer-remark`} maxLength={300} value={transferForm.remark} onChange={e => setTransferForm(f => ({ ...f, remark: e.target.value }))} placeholder="如：微信零钱提现至基本户" /></div>
            </fieldset>
          </form>
          <DialogFooter>
            <Button variant="outline" disabled={transfer.busy} onClick={() => setTransferOpen(false)}>取消</Button>
            <Button disabled={transfer.blocked || transfer.busy || !canTransfer || !(Number(transferForm.amount) > 0)} type="submit" form={`${fieldId}-transfer`}>
              {transfer.busy ? '提交中…' : transfer.pending ? '按原内容重试' : '确认互转'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 其他收支登记（手续费/利息/缴税/社保/押金） */}
      <Dialog open={canAdjust && otherOpen} onOpenChange={v => { if (!v && !other.busy) setOtherOpen(false) }}>
        <DialogContent className="fc-form-dialog sm:max-w-lg">
          <DialogHeader description="登记银行手续费、利息收入、缴纳税费、社保公积金缴纳或押金收付，直接写入资金账户流水。">
            <DialogTitle>其他资金收支登记</DialogTitle>
          </DialogHeader>
          {optionsNotice}
          <form id={`${fieldId}-other`} className="fc-form-dialog-body py-2"
            onSubmit={event => { event.preventDefault(); submitOther() }}>
            <fieldset className="min-w-0 space-y-3" disabled={other.busy}>
              <FundNotice request={other} />
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label htmlFor={`${fieldId}-other-account`}>资金账户 *</Label>
                  <Select value={hasAccount(otherForm.accountId) ? otherForm.accountId : ''} disabled={!choices.length} onValueChange={v => setOtherForm(f => ({ ...f, accountId: v }))}>
                    <SelectTrigger id={`${fieldId}-other-account`} className="h-9"><SelectValue placeholder="选择账户" /></SelectTrigger>
                    <SelectContent>{choices.map(a => <SelectItem key={a.id} value={String(a.id)}>{a.name}</SelectItem>)}</SelectContent>
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`${fieldId}-other-direction`}>收支方向 *</Label>
                  <Select value={otherForm.direction} onValueChange={v => setOtherForm(f => ({ ...f, direction: v as '1' | '2' }))}>
                    <SelectTrigger id={`${fieldId}-other-direction`} className="h-9"><SelectValue /></SelectTrigger>
                    <SelectContent><SelectItem value="2">支出（扣减账户余额）</SelectItem><SelectItem value="1">收入（增加账户余额）</SelectItem></SelectContent>
                  </Select>
                </div>
              </div>
              <div className="space-y-1">
                <Label htmlFor={`${fieldId}-other-category`}>收支分类</Label>
                <Select value={otherForm.counterpartAccountCode} onValueChange={v => setOtherForm(f => ({ ...f, counterpartAccountCode: v }))}>
                  <SelectTrigger id={`${fieldId}-other-category`} className="h-9"><SelectValue /></SelectTrigger>
                  <SelectContent>{OTHER_CATEGORY_PRESETS.map(p => <SelectItem key={p.code} value={p.code}>{p.label}</SelectItem>)}</SelectContent>
                </Select>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1"><Label htmlFor={`${fieldId}-other-amount`}>金额 *</Label><Input id={`${fieldId}-other-amount`} type="number" step="0.01" className="text-right tabular-nums" value={otherForm.amount} onChange={e => setOtherForm(f => ({ ...f, amount: e.target.value }))} /></div>
                <div className="space-y-1"><Label htmlFor={`${fieldId}-other-date`}>发生日期</Label><DatePicker id={`${fieldId}-other-date`} value={otherForm.happenedAt} onChange={v => setOtherForm(f => ({ ...f, happenedAt: v }))} /></div>
              </div>
              <div className="space-y-1"><Label htmlFor={`${fieldId}-other-counterpart`}>对方单位/说明</Label><Input id={`${fieldId}-other-counterpart`} maxLength={100} value={otherForm.partyName} onChange={e => setOtherForm(f => ({ ...f, partyName: e.target.value }))} placeholder="如：税务局 / 工商银行" /></div>
              <div className="space-y-1"><Label htmlFor={`${fieldId}-other-remark`}>备注</Label><Input id={`${fieldId}-other-remark`} maxLength={300} value={otherForm.remark} onChange={e => setOtherForm(f => ({ ...f, remark: e.target.value }))} /></div>
            </fieldset>
          </form>
          <DialogFooter>
            <Button variant="outline" disabled={other.busy} onClick={() => setOtherOpen(false)}>取消</Button>
            <Button disabled={other.blocked || other.busy || !hasAccount(otherForm.accountId) || !(Number(otherForm.amount) > 0)} type="submit" form={`${fieldId}-other`}>
              {other.busy ? '登记中…' : other.pending ? '按原内容重试' : '确认登记'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
