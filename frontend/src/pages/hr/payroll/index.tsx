import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import { onlineManager, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import PageHeader from '@/components/shared/PageHeader'
import { SectionCard } from '@/components/shared/SectionCard'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { AppDialog } from '@/components/shared/AppDialog'
import { PeriodPicker } from '@/components/shared/PeriodPicker'
import { DatePicker } from '@/components/shared/DatePicker'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import { EmptyState } from '@/components/shared/EmptyState'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { PayrollLineTable, PayrollVirtualList } from './PayrollVirtualList'
import { baseInputText, rateBaseValue } from './rateInput'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { toast } from '@/lib/toast'
import { usePermission } from '@/hooks/usePermission'
import { useCompanyQueryKey } from '@/hooks/useCompanyQueryKey'
import { useCompanyStore } from '@/store/companyStore'
import { useAuthStore } from '@/store/authStore'
import { hasPermission } from '@/lib/permissions'
import { PERMISSIONS } from '@/lib/permission-codes'
import { money } from '@/lib/format'
import { todayYmd } from '@/lib/dateTime'
import { createRequestKey } from '@/lib/requestKey'
import { useIdempotentSubmit } from '@/components/shared/payments/useIdempotentSubmit'
import {
  accrueHrPayrollApi,
  batchUpdateHrPayrollLinesApi,
  calculateHrPayrollApi,
  createHrEmployeeApi,
  createHrPayrollApi,
  getHrEmployeesApi,
  getHrPayrollDetailApi,
  getHrPayrollsApi,
  getHrSocialRatesApi,
  payHrPayrollApi,
  updateHrEmployeeApi,
  updateHrPayrollLineApi,
  upsertHrSocialRateApi,
  type HrEmployee,
  type HrPayroll,
  type HrSocialRate,
  type HrSocialRateUpdate,
} from '@/api/hr'
import { getActiveAccountsApi } from '@/api/finance'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'

const PAYROLL_STATUS: Record<number, { label: string; tone: 'draft' | 'info' | 'success' }> = {
  1: { label: '草稿', tone: 'draft' },
  2: { label: '已核算', tone: 'info' },
  3: { label: '已发放', tone: 'success' },
}

const rateFields = [
  ['socialCompanyRate', '单位社保总比例'], ['socialPersonalRate', '个人社保总比例'],
  ['fundCompanyRate', '单位公积金比例'], ['fundPersonalRate', '个人公积金比例'],
  ['baseMin', '基数下限'], ['baseMax', '基数上限'],
] as const
type RateField = typeof rateFields[number][0]
type RateDraft = { source: HrSocialRate; edits: Partial<Record<RateField, string>> }
const subscribeOnline = (listener: () => void) => onlineManager.subscribe(listener)
const readOnline = () => onlineManager.isOnline()

function matchesRateScope(rates: HrSocialRate | undefined, year: string, companyId: number): rates is HrSocialRate {
  return rates?.year === year && rates.companyId === companyId
}

function hasRateRevision(rates: HrSocialRate | undefined): rates is HrSocialRate & { revision: string } {
  return !!rates && typeof rates.revision === 'string' && /^[0-9a-f]{64}$/.test(rates.revision)
}

type GrossLine = { lineId: number; gross: number }

class PayAccessChanged extends Error {}

function validGross(text: string) {
  const amount = Number(text)
  return text.trim() !== '' && Number.isFinite(amount) && amount >= 0 && amount <= 999999999.99
    && Math.abs(amount * 100 - Math.round(amount * 100)) < 0.00001
}

function ListFilter({ kind, applied, onApply, shown, truncated }: {
  kind: 'payroll' | 'employee'
  applied: string
  onApply: (value: string) => void
  shown: number
  truncated?: boolean
}) {
  const [draft, setDraft] = useState(applied)
  const payroll = kind === 'payroll'
  const value = draft.trim()
  const valid = payroll ? /^[1-9]\d{3}(0[1-9]|1[0-2])$/.test(value) : !!value
  return (
    <form className="space-y-2 border-b px-4 py-3" onSubmit={e => { e.preventDefault(); if (valid) onApply(value) }}>
      {truncated && (
        <p role="status" className="text-sm text-muted-foreground">
          仅显示前 {shown} {payroll ? '张，请按工资期间查询。' : '名，请按姓名或工号查询。'}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {payroll
          ? <PeriodPicker aria-label="筛选工资期间" value={draft} onChange={setDraft} placeholder="工资期间 YYYYMM" />
          : <Input aria-label="筛选员工姓名或工号" value={draft} onChange={e => setDraft(e.target.value)} placeholder="姓名或工号" className="h-9 min-w-32 flex-1" />}
        <Button type="submit" size="sm" variant="outline" disabled={!valid}>{payroll ? '查询工资单' : '查询员工'}</Button>
        <Button type="button" size="sm" variant="ghost" aria-label={payroll ? '清空工资期间' : '清空员工筛选'}
          disabled={!draft && !applied} onClick={() => { setDraft(''); onApply('') }}>清空</Button>
      </div>
      {payroll && value && !valid && <p className="text-sm text-destructive">请填写有效的六位年月，例如 202611。</p>}
      {value !== applied && <p className="break-all text-xs text-muted-foreground">{applied ? `当前结果仍按「${applied}」查询。` : '尚未应用筛选。'}</p>}
    </form>
  )
}

export default function HrPayrollPage() {
  const companyId = useCompanyStore(s => s.companyId)
  const { can } = usePermission()
  const canManage = can(PERMISSIONS.HR_PAYROLL_MANAGE)
  const canViewAccounts = can(PERMISSIONS.FINANCE_ACCOUNT_VIEW)
  // 切换账套或撤回管理权限时，原账套的弹窗与编辑状态一并失效。
  return <PayrollWorkspace key={`${companyId}:${canManage}`} companyId={companyId} canManage={canManage} canViewAccounts={canViewAccounts} />
}

function PayrollWorkspace({ companyId, canManage, canViewAccounts }: { companyId: number; canManage: boolean; canViewAccounts: boolean }) {
  const qc = useQueryClient()
  const rowLabel = useId()

  const defaultPeriod = todayYmd().slice(0, 7).replace('-', '')
  const [selectedPayrollId, setSelectedPayrollId] = useState<number | null>(null)
  const [confirmPayId, setConfirmPayId] = useState<number | null>(null)
  const [payDate, setPayDate] = useState(() => todayYmd())
  const [payAccountId, setPayAccountId] = useState('')
  const [empDialogOpen, setEmpDialogOpen] = useState(false)
  const [editingEmp, setEditingEmp] = useState<HrEmployee | null>(null)
  const [ratesDialogOpen, setRatesDialogOpen] = useState(false)
  const [rateYear, setRateYear] = useState(() => todayYmd().slice(0, 4))
  const [rateDraft, setRateDraft] = useState<RateDraft | null>(null)
  const [rereadingRates, setRereadingRates] = useState(false)
  const [payrollDialogOpen, setPayrollDialogOpen] = useState(false)
  const [empName, setEmpName] = useState('')
  const [empNo, setEmpNo] = useState('')
  const [empDept, setEmpDept] = useState('')
  const [newPeriod, setNewPeriod] = useState(defaultPeriod)
  const [grossDrafts, setGrossDrafts] = useState<Record<number, string>>({})
  const [confirmCalcOpen, setConfirmCalcOpen] = useState(false)
  const [employeeKeyword, setEmployeeKeyword] = useState('')
  const [payrollPeriod, setPayrollPeriod] = useState('')
  const payAccessRevision = useRef(0)
  // 即使撤权和重新授权合并成一次渲染，也要关闭原发薪窗口，不打断其他工资录入。
  useEffect(() => useAuthStore.subscribe(({ user, sessionGeneration }, previous) => {
    if (sessionGeneration !== previous.sessionGeneration || user?.id !== previous.user?.id
      || !hasPermission(user?.permissions, PERMISSIONS.FINANCE_ACCOUNT_VIEW, user?.roleId)
      || !hasPermission(user?.permissions, PERMISSIONS.HR_PAYROLL_MANAGE, user?.roleId)) {
      payAccessRevision.current++
      setConfirmPayId(null)
      setPayAccountId('')
    }
  }), [])
  const payDialogOpen = canManage && canViewAccounts && confirmPayId != null
  const payRevision = payAccessRevision.current

  const employeesQuery = useQuery({
    queryKey: useCompanyQueryKey(employeeKeyword ? ['hr-employees', employeeKeyword] : ['hr-employees']),
    queryFn: () => getHrEmployeesApi({ page: 1, pageSize: 100, ...(employeeKeyword && { keyword: employeeKeyword }) }),
  })
  const payrollsQuery = useQuery({
    queryKey: useCompanyQueryKey(payrollPeriod ? ['hr-payrolls', payrollPeriod] : ['hr-payrolls']),
    queryFn: () => getHrPayrollsApi({ page: 1, pageSize: 50, ...(payrollPeriod && { period: payrollPeriod }) }),
  })
  const detailQuery = useQuery({
    queryKey: useCompanyQueryKey(['hr-payroll-detail', selectedPayrollId]),
    queryFn: () => getHrPayrollDetailApi(selectedPayrollId!),
    enabled: selectedPayrollId != null,
  })
  const accountsQuery = useQuery({
    // 全局可用账户仍按原前缀刷新。撤权前的在途响应不能被下一次授权复用。
    queryKey: ['finance-accounts-active', 'hr-payroll', payRevision],
    queryFn: ({ signal }) => getActiveAccountsApi({ signal }),
    enabled: payDialogOpen,
    staleTime: 0,
    gcTime: 0,
  })
  const hasYear = /^\d{4}$/.test(rateYear)
  const socialRatesQuery = useQuery({
    queryKey: useCompanyQueryKey(['hr-social-rates', rateYear]),
    queryFn: () => getHrSocialRatesApi(rateYear),
    enabled: ratesDialogOpen && hasYear,
    staleTime: 0,
  })
  // 首次改动即保留当时的六项和版本。网络重连后的查询不得把别人的新值混入本次编辑。
  const latestRates = socialRatesQuery.data
  const rates = rateDraft?.source ?? latestRates
  const ratesMatch = matchesRateScope(rates, rateYear, companyId)
  const rateValue = (field: RateField) => {
    if (!ratesMatch) return ''
    const draft = rateDraft?.edits[field]
    if (draft != null) return draft
    if (field === 'baseMin' && rates.baseMinText) return baseInputText(rates.baseMinText)
    if (field === 'baseMax' && rates.baseMaxText) return baseInputText(rates.baseMaxText)
    return String(rates[field])
  }
  const baseMin = rateBaseValue(rateValue('baseMin'))
  const baseMax = rateBaseValue(rateValue('baseMax'))
  const ratesValid = ratesMatch && rateFields.every(([field]) => {
    if (field === 'baseMin') return baseMin != null
    if (field === 'baseMax') return baseMax != null
    const text = rateValue(field)
    const value = Number(text)
    const scaled = value * 10000
    return text.trim() !== '' && Number.isFinite(value) && value >= 0 && value <= 1
      && Math.abs(scaled - Math.round(scaled)) < 0.00001
  })
  const accountsReady = payDialogOpen && accountsQuery.isSuccess && accountsQuery.fetchStatus === 'idle'
  const activeAccounts = accountsReady ? accountsQuery.data : []
  const selectedAccount = activeAccounts.find(account => String(account.id) === payAccountId)

  const refreshPayroll = (payrollId: number) => Promise.all([
    qc.invalidateQueries({ queryKey: ['hr-payroll-detail', companyId, payrollId] }),
    qc.invalidateQueries({ queryKey: ['hr-payrolls', companyId] }),
  ])
  const clearSaved = (lines: GrossLine[]) => setGrossDrafts(previous => {
    const remaining = { ...previous }
    for (const { lineId, gross } of lines) {
      if (validGross(remaining[lineId] ?? '') && Number(remaining[lineId]) === gross) delete remaining[lineId]
    }
    return remaining
  })

  const createEmp = useMutation({
    mutationFn: () => editingEmp
      ? updateHrEmployeeApi(editingEmp.id, { name: empName.trim(), departmentName: empDept.trim() || null })
      : createHrEmployeeApi({
        name: empName.trim(),
        empNo: empNo.trim() || undefined,
        departmentName: empDept.trim() || null,
      }),
    onSuccess: () => {
      toast.success(editingEmp ? '员工资料已更新' : '员工已创建')
      setEmpDialogOpen(false)
      setEditingEmp(null)
      setEmpName('')
      setEmpNo('')
      setEmpDept('')
      void qc.invalidateQueries({ queryKey: ['hr-employees'] })
    },
  })
  const toggleEmpActive = useMutation({
    mutationFn: (emp: HrEmployee) => updateHrEmployeeApi(emp.id, { isActive: !emp.isActive, status: emp.isActive ? 2 : 1 }),
    onSuccess: () => { toast.success('员工在职状态已更新'); void qc.invalidateQueries({ queryKey: ['hr-employees'] }) },
  })
  const saveRateMut = useMutation({
    mutationFn: async (input: HrSocialRateUpdate) => {
      if (useCompanyStore.getState().companyId !== companyId) throw new Error('账套已变化，请重新核对。')
      const saved = await upsertHrSocialRateApi(input)
      if (!matchesRateScope(saved, input.values.year, companyId) || !hasRateRevision(saved)) {
        throw new Error('保存结果无法核实，请重新打开核对。')
      }
    },
    onSuccess: (_, input) => {
      void qc.invalidateQueries({ queryKey: ['hr-social-rates', companyId, input.values.year], refetchType: 'none' })
      if (useCompanyStore.getState().companyId !== companyId) return
      toast.success('社保公积金比例已保存')
      setRatesDialogOpen(false)
    },
    onError: (e: Error & { code?: string }) => {
      if (e.code !== 'HR_RATE_REVISION_CONFLICT' && useCompanyStore.getState().companyId === companyId) {
        toast.error(e.message || '保存失败')
      }
    },
  })
  const online = useSyncExternalStore(subscribeOnline, readOnline)
  const ratesBusy = saveRateMut.isPending || rereadingRates
  const rateConflict = saveRateMut.error?.code === 'HR_RATE_REVISION_CONFLICT'
    || (rateDraft && (!matchesRateScope(latestRates, rateYear, companyId) || latestRates.revision !== rates?.revision))
  const ratesReady = online && !ratesBusy && ratesMatch && hasRateRevision(rates) && !rateConflict
    && socialRatesQuery.fetchStatus === 'idle' && socialRatesQuery.isSuccess
  const rereadRates = async () => {
    if (!readOnline()) return
    setRereadingRates(true)
    try {
      const result = await socialRatesQuery.refetch()
      if (result.isSuccess && matchesRateScope(result.data, rateYear, companyId) && hasRateRevision(result.data)) {
        setRateDraft(null)
        saveRateMut.reset()
      }
    } finally {
      setRereadingRates(false)
    }
  }
  const batchSaveMut = useMutation({
    mutationFn: async ({ payrollId, lines }: { payrollId: number; lines: GrossLine[] }) => {
      const result = await batchUpdateHrPayrollLinesApi(payrollId, lines)
      if (result.payrollId !== payrollId || result.updated !== lines.length) {
        throw new Error('工资明细未全部保存，请核对原单。已保留本次录入。')
      }
    },
    onSuccess: async (_, { payrollId, lines }) => {
      await refreshPayroll(payrollId)
      clearSaved(lines)
      toast.success('批量保存应发工资成功')
    },
    onError: (e: Error) => toast.error(e.message || '批量保存失败，已保留本次录入。'),
  })
  const accruePayroll = useMutation({
    mutationFn: (id: number) => accrueHrPayrollApi(id),
    onSuccess: async (_, id) => {
      toast.success('已完成月末工资计提确认')
      await refreshPayroll(id)
    },
    onError: (e: Error) => toast.error(e.message || '计提失败'),
  })

  const saveLineKeysRef = useRef<Map<string, string>>(new Map())
  const paySubmit = useIdempotentSubmit({ action: 'hr.payroll.pay', prefix: 'hr-pay' })

  const createPayroll = useMutation({
    mutationFn: () => createHrPayrollApi(newPeriod.trim()),
    onSuccess: (res) => {
      toast.success('工资单已创建')
      setPayrollDialogOpen(false)
      setPayrollPeriod('')
      void qc.invalidateQueries({ queryKey: ['hr-payrolls'] })
      if (res?.id) setSelectedPayrollId(res.id)
    },
  })

  const saveLine = useMutation({
    mutationFn: ({ payrollId, lineId, gross }: { payrollId: number; lineId: number; gross: number }) => {
      const slot = `${payrollId}:${lineId}:${gross}`
      let key = saveLineKeysRef.current.get(slot)
      if (!key) {
        key = createRequestKey('hr-payroll-line')
        saveLineKeysRef.current.set(slot, key)
      }
      return updateHrPayrollLineApi(payrollId, lineId, gross, key)
    },
    onSuccess: async (_res, vars) => {
      saveLineKeysRef.current.delete(`${vars.payrollId}:${vars.lineId}:${vars.gross}`)
      await refreshPayroll(vars.payrollId)
      clearSaved([vars])
      toast.success('应发工资已保存')
    },
  })

  const calcPayroll = useMutation({
    mutationFn: (id: number) => calculateHrPayrollApi(id),
    onSuccess: async (_, id) => {
      toast.success('工资核算完成')
      await refreshPayroll(id)
    },
  })

  const payPayroll = useMutation({
    mutationFn: ({ id, accountId, paidDate, revision }: { id: number; accountId: number; paidDate: string; revision: number }) => {
      if (revision !== payAccessRevision.current || useCompanyStore.getState().companyId !== companyId) {
        throw new PayAccessChanged('权限或账套已变化，请重新核对发薪账户。')
      }
      return payHrPayrollApi(id, { accountId, paidDate }, paySubmit.keyRef.current)
    },
    onSuccess: async (_, { id }) => {
      paySubmit.settle()
      toast.success('工资已发放并扣减资金账户')
      void qc.invalidateQueries({ queryKey: ['finance-accounts-active'] })
      await refreshPayroll(id)
      void qc.invalidateQueries({ queryKey: ['finance-accounts'] })
      void qc.invalidateQueries({ queryKey: ['finance-account-transactions'] })
      void qc.invalidateQueries({ queryKey: ['finance-dashboard'] })
      void qc.invalidateQueries({ queryKey: ['dash-finance'] })
    },
    onError: async (e: Error, { id }) => {
      if (e instanceof PayAccessChanged) {
        toast.error(e.message)
        return
      }
      const outcome = paySubmit.classify(e)
      if (outcome === 'uncertain') {
        void qc.invalidateQueries({ queryKey: ['finance-accounts-active'] })
        toast.error('工资发放结果待核对，请先核对工资单状态和资金流水。')
      }
      await refreshPayroll(id)
    },
  })

  const employees = employeesQuery.data?.list ?? []
  const payrolls = payrollsQuery.data?.list ?? []
  const firstSetup = employeesQuery.isSuccess && payrollsQuery.isSuccess && !employeeKeyword && !payrollPeriod
    && !employees.length && !payrolls.length && selectedPayrollId == null
  const outsidePeriod = !!payrollPeriod && !!detailQuery.data && detailQuery.data.period !== payrollPeriod
  const detail = detailQuery.isError || outsidePeriod ? undefined : detailQuery.data
  const edits = detail?.lines.filter(line => grossDrafts[line.id] !== undefined) ?? []
  const invalidEdits = edits.some(line => !validGross(grossDrafts[line.id]))
  const savingGross = batchSaveMut.isPending || saveLine.isPending
  const busy = savingGross || calcPayroll.isPending || accruePayroll.isPending || payPayroll.isPending || detailQuery.isFetching
  const canCalculate = !busy && edits.length === 0 && !!detail?.lines.length && (detail.status === 1 || detail.status === 2)

  return (
    <div className="space-y-4">
      <PageHeader
        title="工资管理"
        description="维护员工档案、按月录入应发工资并完成社保个税核算与发放。"
        actions={canManage ? (
          <div className="flex items-center gap-2">
            <Button size="sm" variant="outline" className="h-9" onClick={() => {
              setRateYear(todayYmd().slice(0, 4))
              setRateDraft(null)
              saveRateMut.reset()
              setRatesDialogOpen(true)
            }}>
              社保比例
            </Button>
            <Button size="sm" variant="outline" className="h-9" onClick={() => { setEditingEmp(null); setEmpName(''); setEmpNo(''); setEmpDept(''); setEmpDialogOpen(true) }}>
              新增员工
            </Button>
            <Button size="sm" className="h-9" onClick={() => setPayrollDialogOpen(true)}>
              新建工资单
            </Button>
          </div>
        ) : undefined}
      />

      {firstSetup ? (
        <p role="status" className="rounded-lg border bg-card p-4 text-sm text-muted-foreground">
          {canManage ? '请先新增员工，再为在职员工创建月度工资单。' : '暂无员工档案和月度工资单。'}
        </p>
      ) : (
      <div className="grid gap-4 lg:grid-cols-12">
        <div className="space-y-4 lg:col-span-5">
          <SectionCard title={`月度工资单（${payrollsQuery.data?.pagination?.total ?? payrolls.length}）`} compact noPadding>
            {(payrollsQuery.data?.truncated || payrollPeriod) && (
              <ListFilter key={payrollPeriod} kind="payroll" applied={payrollPeriod} onApply={setPayrollPeriod}
                shown={payrolls.length} truncated={payrollsQuery.data?.truncated} />
            )}
            {payrollsQuery.isError ? (
              <div className="p-4">
                <QueryErrorState error={payrollsQuery.error} onRetry={() => void payrollsQuery.refetch()} title="工资单加载失败" compact />
              </div>
            ) : payrollsQuery.isLoading ? (
              <div className="space-y-2.5 p-4">
                <div className="h-12 rounded-md bg-muted motion-safe:animate-pulse" />
                <div className="h-12 rounded-md bg-muted motion-safe:animate-pulse" />
              </div>
            ) : payrolls.length === 0 ? (
              <div className="p-4">{payrollPeriod
                ? <EmptyState variant="no-result" title="未找到该期间的工资单" compact />
                : <p className="text-sm text-muted-foreground">暂无工资单{canManage && employees.length > 0 && '，可新建本月工资单。'}</p>}</div>
            ) : (
              <PayrollVirtualList label="月度工资单" data={payrolls} className="divide-y divide-border/50">
                {(p: HrPayroll) => {
                  const st = PAYROLL_STATUS[p.status] ?? { label: '未知', tone: 'draft' as const }
                  const active = selectedPayrollId === p.id
                  return (
                    <button
                      key={p.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setSelectedPayrollId(p.id)}
                      className={`flex w-full items-center justify-between gap-2 px-4 py-3 text-left text-sm transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${active ? 'bg-accent/60' : ''}`}
                    >
                      <div className="min-w-0 [overflow-wrap:anywhere]">
                        <div className="font-medium text-foreground tabular-nums">{p.period} · {p.payrollNo}</div>
                        <div className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                          人数 {p.empCount} · 应发 {money(p.totalGross)} · 实发 {money(p.totalNet)}
                        </div>
                      </div>
                      <SoftStatusLabel label={st.label} tone={st.tone} />
                    </button>
                  )
                }}
              </PayrollVirtualList>
            )}
          </SectionCard>

          <SectionCard title={`员工档案（${employeesQuery.data?.pagination?.total ?? employees.length}）`} compact noPadding>
            {(employeesQuery.data?.truncated || employeeKeyword) && (
              <ListFilter key={employeeKeyword} kind="employee" applied={employeeKeyword} onApply={setEmployeeKeyword}
                shown={employees.length} truncated={employeesQuery.data?.truncated} />
            )}
            {employeesQuery.isError ? (
              <div className="p-4">
                <QueryErrorState error={employeesQuery.error} onRetry={() => void employeesQuery.refetch()} title="员工档案加载失败" compact />
              </div>
            ) : employeesQuery.isLoading ? (
              <div className="space-y-2 p-4">
                <div className="h-9 rounded-md bg-muted motion-safe:animate-pulse" />
                <div className="h-9 rounded-md bg-muted motion-safe:animate-pulse" />
              </div>
            ) : employees.length === 0 ? (
              <div className="p-4">{employeeKeyword
                ? <EmptyState variant="no-result" title="未找到匹配的员工" compact />
                : <p className="text-sm text-muted-foreground">暂无员工档案{canManage && '，请先新增员工后再新建月度工资单。'}</p>}</div>
            ) : (
              <PayrollVirtualList label="员工档案" data={employees} readOnly={!canManage} retainFocusedRow={empDialogOpen}
                className="max-h-72 overflow-y-auto divide-y divide-border/40">
                {emp => (
                  <div key={emp.id} className="flex items-center justify-between gap-2 px-4 py-2.5 text-sm [overflow-wrap:anywhere]">
                    <div className="min-w-0" id={`${rowLabel}-employee-${emp.id}`}>
                      <span className="font-medium">{emp.name}</span>
                      <span className="ml-2 font-mono text-xs text-muted-foreground tabular-nums">{emp.empNo}</span>
                      {!emp.isActive && <span className="ml-1.5 text-xs text-destructive-ink">已离职</span>}
                    </div>
                    <div className="flex min-w-fit items-center gap-2">
                      <span className="max-w-24 text-xs text-muted-foreground">{emp.departmentName || '未分部门'}</span>
                      {canManage && (
                        <>
                          <Button size="sm" variant="ghost" className="h-6 px-1.5 text-xs" aria-describedby={`${rowLabel}-employee-${emp.id}`}
                            onClick={() => { setEditingEmp(emp); setEmpName(emp.name); setEmpNo(emp.empNo); setEmpDept(emp.departmentName || ''); setEmpDialogOpen(true) }}>编辑</Button>
                          <Button size="sm" variant="ghost" className="h-6 px-1.5 text-xs text-muted-foreground" aria-describedby={`${rowLabel}-employee-${emp.id}`}
                            onClick={() => toggleEmpActive.mutate(emp)}>{emp.isActive ? '离职' : '复职'}</Button>
                        </>
                      )}
                    </div>
                  </div>
                )}
              </PayrollVirtualList>
            )}
          </SectionCard>
        </div>

        <div className="lg:col-span-7">
          <SectionCard
            title={detail ? `工资明细 · ${detail.period}（${detail.payrollNo}）` : '工资明细'}
            compact
            noPadding
            actions={detail && canManage ? (
              <div className="flex flex-wrap items-center gap-2">
                {detail.status === 1 && edits.length > 0 && (
                  <Button size="sm" variant="outline" className="h-9" disabled={busy || invalidEdits} onClick={() => {
                    const lines = edits.map(({ id }) => ({ lineId: id, gross: Number(grossDrafts[id]) }))
                    batchSaveMut.mutate({ payrollId: detail.id, lines })
                  }}>{batchSaveMut.isPending ? '保存中…' : '批量保存'}</Button>
                )}
                {(detail.status === 1 || detail.status === 2) && (
                  <Button size="sm" variant="outline" className="h-9" disabled={!canCalculate}
                    onClick={() => setConfirmCalcOpen(true)}>
                    {calcPayroll.isPending ? '核算中…' : (detail.status === 1 ? '核算个税' : '重新核算')}
                  </Button>
                )}
                {detail.status === 2 && !detail.accruedAt && (
                  <Button size="sm" variant="outline" className="h-9" disabled={busy}
                    onClick={() => accruePayroll.mutate(detail.id)}>
                    {accruePayroll.isPending ? '计提中…' : '月末计提'}
                  </Button>
                )}
                {detail.accruedAt && <SoftStatusLabel label="已计提" tone="info" />}
                {detail.status === 2 && !canViewAccounts && <span className="text-xs text-muted-foreground">请先获取资金账户查看权限，才能选择发薪账户。</span>}
                {detail.status === 2 && (
                  <Button size="sm" className="h-9" disabled={busy || !canViewAccounts}
                    onClick={() => { setPayDate(todayYmd()); setPayAccountId(''); setConfirmPayId(detail.id) }}>
                    {payPayroll.isPending ? '发放中…' : '确认发放'}
                  </Button>
                )}
              </div>
            ) : undefined}
          >
            {detail?.status === 1 && edits.length > 0 && (
              <div role="status" className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2 text-sm">
                <span>{invalidEdits
                  ? '请填写有效应发额，最多两位小数。零工资请填 0。'
                  : `有 ${edits.length} 行应发工资未保存，请先保存再核算。`}</span>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => setGrossDrafts(previous => {
                  const next = { ...previous }
                  for (const { id } of edits) delete next[id]
                  return next
                })}>撤销本单修改</Button>
              </div>
            )}
            {detail?.lines.length === 0 && (
              <p role="status" className="px-4 py-3 text-sm">本单没有员工明细，无法核算，请核对在职状态和入职月份。</p>
            )}
            {selectedPayrollId == null || outsidePeriod ? (
              <p className="p-4 text-sm text-muted-foreground">
                {payrolls.length ? '选择一张工资单即可查看明细。' : '暂无工资明细'}
              </p>
            ) : detailQuery.isError ? (
              <div className="p-4"><QueryErrorState error={detailQuery.error} onRetry={() => void detailQuery.refetch()} title="工资明细加载失败" compact /></div>
            ) : detailQuery.isLoading ? (
              <div className="space-y-2.5 p-4">
                <div className="h-10 rounded-md bg-muted motion-safe:animate-pulse" />
                <div className="h-10 rounded-md bg-muted motion-safe:animate-pulse" />
                <div className="h-10 rounded-md bg-muted motion-safe:animate-pulse" />
              </div>
            ) : !detail ? (
              <div className="p-6"><EmptyState variant="no-data" title="工资明细不存在" compact /></div>
            ) : (
              <div className="overflow-x-auto">
                <PayrollLineTable key={detail.id} data={detail.lines} editable={detail.status === 1 && canManage}
                  head={<thead>
                    <tr>
                      <th className="text-left">员工</th>
                      <th className="text-right">应发工资</th>
                      <th className="text-right">个人社保</th>
                      <th className="text-right">个税</th>
                      <th className="text-right">实发工资</th>
                      {detail.status === 1 && canManage && <th className="text-center">操作</th>}
                    </tr>
                  </thead>}>
                    {(line, focusable) => {
                      const draft = grossDrafts[line.id] ?? (line.gross !== null ? String(line.gross) : '')
                      return (
                        <tr key={line.id} data-payroll-row={line.id} tabIndex={focusable ? 0 : undefined}
                          className="focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">
                          <td className="[overflow-wrap:anywhere]" id={`${rowLabel}-line-${line.id}`}>
                            <span className="font-medium">{line.employeeName}</span>
                            <span className="ml-1.5 font-mono text-xs text-muted-foreground tabular-nums">{line.empNo}</span>
                          </td>
                          <td className="text-right tabular-nums">
                            {detail.status === 1 && canManage ? (
                              <Input
                                type="number"
                                min="0"
                                step="0.01"
                                value={draft}
                                disabled={savingGross || calcPayroll.isPending}
                                aria-invalid={!validGross(draft) && grossDrafts[line.id] !== undefined}
                                placeholder="录入金额"
                                aria-label={`${line.employeeName}应发工资`}
                                aria-describedby={`${rowLabel}-line-${line.id}`}
                                onChange={e => setGrossDrafts(prev => ({ ...prev, [line.id]: e.target.value }))}
                                className="ml-auto h-8 w-28 text-right text-sm tabular-nums"
                              />
                            ) : (line.gross !== null ? money(line.gross) : '未录入')}
                          </td>
                          <td className="text-right tabular-nums">{money(line.socialPersonal)}</td>
                          <td className="text-right tabular-nums">{money(line.tax)}</td>
                          <td className="text-right font-medium tabular-nums">{money(line.net)}</td>
                          {detail.status === 1 && canManage && (
                            <td className="text-center">
                              <Button
                                size="sm"
                                variant="outline"
                                className="h-8 px-2.5 text-xs"
                                aria-describedby={`${rowLabel}-line-${line.id}`}
                                disabled={busy || !validGross(draft)}
                                onClick={() => saveLine.mutate({ payrollId: detail.id, lineId: line.id, gross: Number(draft) })}
                              >
                                {saveLine.isPending && saveLine.variables?.lineId === line.id ? '保存中…' : '保存'}
                              </Button>
                            </td>
                          )}
                        </tr>
                      )
                    }}
                </PayrollLineTable>
              </div>
            )}
          </SectionCard>
        </div>
      </div>
      )}

      <AppDialog
        dialogId="hr-employee-create"
        focusFirstField
        open={empDialogOpen}
        onOpenChange={open => { if (!open && createEmp.isPending) return; setEmpDialogOpen(open); if (!open) setEditingEmp(null) }}
        title={editingEmp ? `编辑员工 · ${editingEmp.empNo}` : '新增员工'}
        formDialog
        sizeToContent
        resizable={false}
        defaultWidth={460}
        footer={
          <>
            <Button variant="outline" disabled={createEmp.isPending} onClick={() => setEmpDialogOpen(false)}>取消</Button>
            <Button disabled={!empName.trim() || createEmp.isPending} onClick={() => createEmp.mutate()}>
              {createEmp.isPending ? '保存中…' : '保存'}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="hr-emp-name">员工姓名 *</Label>
            <Input id="hr-emp-name" className="h-9" value={empName} onChange={e => setEmpName(e.target.value)} placeholder="请输入姓名" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="hr-emp-no">{editingEmp ? '工号（只读）' : '工号（选填）'}</Label>
            <Input id="hr-emp-no" className="h-9" readOnly={!!editingEmp} value={empNo} onChange={e => setEmpNo(e.target.value)} placeholder="留空自动生成" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="hr-emp-dept">部门（选填）</Label>
            <Input id="hr-emp-dept" className="h-9" value={empDept} onChange={e => setEmpDept(e.target.value)} placeholder="例如：仓储部" />
          </div>
        </div>
      </AppDialog>

      <AppDialog
        dialogId="hr-payroll-create"
        focusFirstField
        open={payrollDialogOpen}
        onOpenChange={open => { if (!open && createPayroll.isPending) return; setPayrollDialogOpen(open) }}
        title="新建月度工资单"
        formDialog
        sizeToContent
        resizable={false}
        defaultWidth={440}
        footer={
          <>
            <Button variant="outline" disabled={createPayroll.isPending} onClick={() => setPayrollDialogOpen(false)}>取消</Button>
            <Button disabled={!/^[1-9]\d{3}(0[1-9]|1[0-2])$/.test(newPeriod.trim()) || createPayroll.isPending} onClick={() => createPayroll.mutate()}>
              {createPayroll.isPending ? '创建中…' : '创建'}
            </Button>
          </>
        }
      >
        <div className="space-y-1.5">
          <Label htmlFor="hr-payroll-period">发放期间（YYYYMM） *</Label>
          <div>
            <PeriodPicker id="hr-payroll-period" value={newPeriod} onChange={setNewPeriod} placeholder="例如 202611" />
          </div>
        </div>
      </AppDialog>

      <ConfirmDialog
        open={confirmCalcOpen && !!detail}
        title={detail?.status === 2 ? '确认重新核算个税与社保' : '确认核算个税与社保'}
        description={detail ? `将按当前录入的应发工资${detail.status === 2 ? '重新' : ''}核算 ${detail.period}（${detail.payrollNo}）社保与个税，核算后应发工资将锁定。` : ''}
        confirmText={detail?.status === 2 ? '确认重新核算' : '确认核算'}
        loading={calcPayroll.isPending}
        onCancel={() => { if (!calcPayroll.isPending) setConfirmCalcOpen(false) }}
        onConfirm={() => {
          if (!detail || !canCalculate || !canManage) return
          calcPayroll.mutate(detail.id, { onSettled: () => setConfirmCalcOpen(false) })
        }}
      />

      <AppDialog
        dialogId="hr-payroll-pay-confirm"
        open={payDialogOpen}
        onOpenChange={open => { if (!open && payPayroll.isPending) return; setConfirmPayId(null) }}
        title="确认发放工资单"
        formDialog
        sizeToContent
        resizable={false}
        defaultWidth={460}
        footer={
          <>
            <Button variant="outline" disabled={payPayroll.isPending} onClick={() => setConfirmPayId(null)}>取消</Button>
            <Button
              variant="destructive"
              disabled={!payDate || !selectedAccount || busy || detail?.status !== 2 || detail.id !== confirmPayId || !canManage}
              onClick={() => {
                const targetId = confirmPayId
                if (targetId != null && selectedAccount) {
                  payPayroll.mutate({ id: targetId, accountId: selectedAccount.id, paidDate: payDate, revision: payRevision }, { onSettled: () => setConfirmPayId(null) })
                }
              }}
            >
              {payPayroll.isPending ? '发放中…' : '确认发放'}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <p className="text-sm text-muted-foreground">
            确认发放 {detail ? `${detail.period}（${detail.payrollNo}），共 ${detail.lines.length} 名员工，实发合计 ${money(detail.totalNet)}` : '当前工资单'}？发放后将扣减所选资金账户余额并写入资金流水，不可撤销。
          </p>
          <div className="space-y-1.5">
            <Label htmlFor="hr-payroll-pay-acct">发薪资金账户 *</Label>
            {accountsQuery.isPaused ? (
              <p role="status" className="text-sm text-muted-foreground">网络已暂停，请恢复连接后核对发薪账户。</p>
            ) : accountsQuery.isError ? (
              <QueryErrorState error={accountsQuery.error} onRetry={() => void accountsQuery.refetch()} title="发薪账户加载失败" compact />
            ) : !accountsReady ? (
              <p role="status" className="text-sm text-muted-foreground">正在核对发薪账户余额…</p>
            ) : !activeAccounts.length ? (
              <p role="status" className="text-sm text-muted-foreground">暂无可用的发薪账户</p>
            ) : (
              <Select value={selectedAccount ? payAccountId : ''} onValueChange={setPayAccountId}>
                <SelectTrigger id="hr-payroll-pay-acct" className="h-9"><SelectValue placeholder="请选择发薪账户" /></SelectTrigger>
                <SelectContent>
                  {activeAccounts.map(a => <SelectItem key={a.id} value={String(a.id)}>{a.name}（余额 {money(a.currentBalance)}）</SelectItem>)}
                </SelectContent>
              </Select>
            )}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="hr-payroll-pay-date">发放日期</Label>
            <div>
              <DatePicker id="hr-payroll-pay-date" value={payDate} onChange={setPayDate} />
            </div>
          </div>
        </div>
      </AppDialog>

      <AppDialog
        dialogId="hr-social-rates"
        focusFirstField
        open={ratesDialogOpen}
        onOpenChange={open => { if (!open && ratesBusy) return; setRatesDialogOpen(open) }}
        title="社保公积金比例配置"
        formDialog
        sizeToContent
        resizable={false}
        defaultWidth={520}
        footer={
          <>
            <Button variant="outline" disabled={ratesBusy} onClick={() => setRatesDialogOpen(false)}>取消</Button>
            <Button disabled={!canManage || !ratesReady || !ratesValid} onClick={() => {
              if (!ratesReady || !hasRateRevision(rates) || !readOnline() || baseMin == null || baseMax == null) return
              if (!rateDraft) setRateDraft({ source: rates, edits: {} })
              saveRateMut.mutate({
                expectedRevision: rates.revision,
                values: {
                  year: rateYear,
                  socialCompanyRate: Number(rateValue('socialCompanyRate')),
                  socialPersonalRate: Number(rateValue('socialPersonalRate')),
                  fundCompanyRate: Number(rateValue('fundCompanyRate')),
                  fundPersonalRate: Number(rateValue('fundPersonalRate')),
                  baseMin,
                  baseMax,
                },
              })
            }}>
              {saveRateMut.isPending ? '保存中…' : '保存比例'}
            </Button>
          </>
        }
      >
        <div className="space-y-3 text-sm">
          <label className="block space-y-1">
            <span>适用年度（YYYY）</span>
            <Input className="h-8" value={rateYear} disabled={ratesBusy} inputMode="numeric" onChange={e => {
              const year = e.target.value.replace(/\D/g, '').slice(0, 4)
              if (year === rateYear) return
              setRateYear(year)
              setRateDraft(null)
              saveRateMut.reset()
            }} />
          </label>
          {hasYear && !online && <p role="status" className="text-muted-foreground">网络已暂停，请恢复连接后核对本年度配置。</p>}
          {!hasYear ? (
            <p className="text-muted-foreground">请输入四位年度。</p>
          ) : !rateDraft && socialRatesQuery.isPaused ? null
            : !rateDraft && socialRatesQuery.isError ? (
            <QueryErrorState title="社保公积金比例加载失败" error={socialRatesQuery.error} onRetry={() => void socialRatesQuery.refetch()} compact />
          ) : !rateDraft && socialRatesQuery.isFetching ? (
            <p role="status" className="text-muted-foreground">正在加载 {rateYear} 年的比例…</p>
          ) : !ratesMatch ? (
            <p role="alert" className="text-destructive-ink">费率与当前年度或账套不符，请重新打开核对。</p>
          ) : (
            <>
              {!hasRateRevision(rates) ? (
                <p role="alert" className="text-destructive-ink">当前服务未提供配置版本，请更新服务后再保存。</p>
              ) : (rateConflict || socialRatesQuery.isError) && (
                <div className="space-y-2">
                  <p role="alert" className="text-destructive-ink">
                    {socialRatesQuery.isError ? '未能读取最新配置，已保留本次输入。' : '本年度配置已变化，请重新核对。'}
                    重新读取会放弃本次输入，替换为已保存的六项数值。
                  </p>
                  <Button variant="outline" size="sm" disabled={!online || ratesBusy || socialRatesQuery.isFetching} onClick={() => void rereadRates()}>
                    {rereadingRates ? '读取中…' : '重新读取'}
                  </Button>
                </div>
              )}
              <p className="text-muted-foreground">
                {!rateConflict && rates.id == null && rateFields.every(([field]) => rates[field] === 0) ? '本年度尚未配置，核算时按零费率处理。' : ''}
                比例用小数填写，例如 0.1 表示 10%。基数上限为 0 时不限上限。
              </p>
              <div className="grid grid-cols-2 gap-3">
                {rateFields.map(([field, label]) => (
                  <label key={field} className="space-y-1">
                    <span>{label}</span>
                    <Input
                      className="h-8 text-right tabular-nums" type="number" min={0}
                      max={field.endsWith('Rate') ? 1 : undefined}
                      step={field.endsWith('Rate') ? '0.0001' : '0.01'}
                      value={rateValue(field)} disabled={ratesBusy || !hasRateRevision(rates)}
                      onChange={e => {
                        const value = e.target.value
                        setRateDraft(prev => ({ source: prev?.source ?? rates, edits: { ...prev?.edits, [field]: value } }))
                      }}
                    />
                  </label>
                ))}
              </div>
              {!ratesValid && <p role="alert" className="text-destructive-ink">请填全各项。比例须为 0 至 1，最多四位小数。基数须非负，最多 14 位整数和 2 位小数。</p>}
            </>
          )}
        </div>
      </AppDialog>
    </div>
  )
}
