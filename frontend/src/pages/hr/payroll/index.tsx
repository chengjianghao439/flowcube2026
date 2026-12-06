import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Calculator, CheckCircle2, Plus, UserPlus } from 'lucide-react'
import PageHeader from '@/components/shared/PageHeader'
import { SectionCard } from '@/components/shared/SectionCard'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { AppDialog } from '@/components/shared/AppDialog'
import { PeriodPicker } from '@/components/shared/PeriodPicker'
import { DatePicker } from '@/components/shared/DatePicker'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import { EmptyState } from '@/components/shared/EmptyState'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { ReportTable } from '@/components/shared/ReportTable'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { toast } from '@/lib/toast'
import { usePermission } from '@/hooks/usePermission'
import { useCompanyQueryKey } from '@/hooks/useCompanyQueryKey'
import { useCompanyStore } from '@/store/companyStore'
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
} from '@/api/hr'
import { getActiveAccountsApi } from '@/api/finance'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'

const PAYROLL_STATUS: Record<number, { label: string; tone: 'draft' | 'info' | 'success' }> = {
  1: { label: '草稿', tone: 'draft' },
  2: { label: '已核算', tone: 'info' },
  3: { label: '已发放', tone: 'success' },
}

export default function HrPayrollPage() {
  const { can } = usePermission()
  const canManage = can(PERMISSIONS.HR_PAYROLL_MANAGE)
  const qc = useQueryClient()

  const companyId = useCompanyStore(s => s.companyId)
  const defaultPeriod = todayYmd().slice(0, 7).replace('-', '')
  const [selectedPayrollId, setSelectedPayrollId] = useState<number | null>(null)
  const [confirmPayId, setConfirmPayId] = useState<number | null>(null)
  const [payDate, setPayDate] = useState(() => todayYmd())
  const [payAccountId, setPayAccountId] = useState('')
  const [empDialogOpen, setEmpDialogOpen] = useState(false)
  const [editingEmp, setEditingEmp] = useState<HrEmployee | null>(null)
  const [ratesDialogOpen, setRatesDialogOpen] = useState(false)
  const [rateDraft, setRateDraft] = useState<HrSocialRate>({
    year: todayYmd().slice(0, 4), socialCompanyRate: 0.255, socialPersonalRate: 0.105,
    fundCompanyRate: 0.07, fundPersonalRate: 0.07, baseMin: 4000, baseMax: 35000,
  })
  const [payrollDialogOpen, setPayrollDialogOpen] = useState(false)
  const [empName, setEmpName] = useState('')
  const [empNo, setEmpNo] = useState('')
  const [empDept, setEmpDept] = useState('')
  const [newPeriod, setNewPeriod] = useState(defaultPeriod)
  const [grossDrafts, setGrossDrafts] = useState<Record<number, string>>({})
  const [confirmCalcOpen, setConfirmCalcOpen] = useState(false)

  useEffect(() => {
    setSelectedPayrollId(null)
    setConfirmCalcOpen(false)
    setConfirmPayId(null)
    setGrossDrafts({})
  }, [companyId])

  const employeesQuery = useQuery({
    queryKey: useCompanyQueryKey(['hr-employees']),
    queryFn: () => getHrEmployeesApi({ page: 1, pageSize: 100 }),
  })
  const payrollsQuery = useQuery({
    queryKey: useCompanyQueryKey(['hr-payrolls']),
    queryFn: () => getHrPayrollsApi({ page: 1, pageSize: 50 }),
  })
  const detailQuery = useQuery({
    queryKey: useCompanyQueryKey(['hr-payroll-detail', selectedPayrollId]),
    queryFn: () => getHrPayrollDetailApi(selectedPayrollId!),
    enabled: selectedPayrollId != null,
  })
  const accountsQuery = useQuery({
    queryKey: ['finance-accounts-active'],
    queryFn: () => getActiveAccountsApi(),
    enabled: confirmPayId != null,
  })
  const socialRatesQuery = useQuery({
    queryKey: ['hr-social-rates'],
    queryFn: getHrSocialRatesApi,
    enabled: ratesDialogOpen,
  })
  const activeAccounts = accountsQuery.data ?? []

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
    mutationFn: () => upsertHrSocialRateApi(rateDraft),
    onSuccess: () => { toast.success('社保公积金比例已保存'); setRatesDialogOpen(false); void qc.invalidateQueries({ queryKey: ['hr-social-rates'] }) },
    onError: (e: Error) => toast.error(e.message || '保存失败'),
  })
  const batchSaveMut = useMutation({
    mutationFn: ({ payrollId, lines }: { payrollId: number; lines: Array<{ lineId: number; gross: number }> }) =>
      batchUpdateHrPayrollLinesApi(payrollId, lines),
    onSuccess: () => {
      toast.success('批量保存应发工资成功')
      setGrossDrafts({})
      void qc.invalidateQueries({ queryKey: ['hr-payroll-detail', selectedPayrollId] })
      void qc.invalidateQueries({ queryKey: ['hr-payrolls'] })
    },
  })
  const accruePayroll = useMutation({
    mutationFn: (id: number) => accrueHrPayrollApi(id),
    onSuccess: () => {
      toast.success('已完成月末工资计提确认')
      void qc.invalidateQueries({ queryKey: ['hr-payroll-detail', selectedPayrollId] })
      void qc.invalidateQueries({ queryKey: ['hr-payrolls'] })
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
    onSuccess: (_res, vars) => {
      saveLineKeysRef.current.delete(`${vars.payrollId}:${vars.lineId}:${vars.gross}`)
      toast.success('应发工资已保存')
      void qc.invalidateQueries({ queryKey: ['hr-payroll-detail', selectedPayrollId] })
      void qc.invalidateQueries({ queryKey: ['hr-payrolls'] })
    },
  })

  const calcPayroll = useMutation({
    mutationFn: (id: number) => calculateHrPayrollApi(id),
    onSuccess: () => {
      toast.success('工资核算完成')
      void qc.invalidateQueries({ queryKey: ['hr-payroll-detail', selectedPayrollId] })
      void qc.invalidateQueries({ queryKey: ['hr-payrolls'] })
    },
  })

  const payPayroll = useMutation({
    mutationFn: ({ id, accountId, paidDate }: { id: number; accountId: number; paidDate: string }) =>
      payHrPayrollApi(id, { accountId, paidDate }, paySubmit.keyRef.current),
    onSuccess: () => {
      paySubmit.settle()
      toast.success('工资已发放并扣减资金账户')
      void qc.invalidateQueries({ queryKey: ['hr-payroll-detail'] })
      void qc.invalidateQueries({ queryKey: ['hr-payrolls'] })
      void qc.invalidateQueries({ queryKey: ['finance-accounts'] })
      void qc.invalidateQueries({ queryKey: ['finance-account-transactions'] })
      void qc.invalidateQueries({ queryKey: ['finance-dashboard'] })
      void qc.invalidateQueries({ queryKey: ['dash-finance'] })
    },
    onError: (e: Error) => {
      const outcome = paySubmit.classify(e)
      if (outcome === 'uncertain') {
        toast.error('网络超时或响应异常，已保留原请求标识，重试将自动防重')
      }
    },
  })

  const employees = employeesQuery.data?.list ?? []
  const payrolls = payrollsQuery.data?.list ?? []
  const detail = detailQuery.data

  return (
    <div className="space-y-4">
      <PageHeader
        title="工资管理"
        description="维护员工档案、按月录入应发工资并完成社保个税核算与发放。"
        actions={canManage ? (
          <div className="flex items-center gap-2">
            <Button size="sm" variant="outline" className="h-9" onClick={() => setRatesDialogOpen(true)}>
              社保比例
            </Button>
            <Button size="sm" variant="outline" className="h-9 gap-1.5" onClick={() => { setEditingEmp(null); setEmpName(''); setEmpNo(''); setEmpDept(''); setEmpDialogOpen(true) }}>
              <UserPlus className="h-4 w-4" aria-hidden="true" />新增员工
            </Button>
            <Button size="sm" className="h-9 gap-1.5" onClick={() => setPayrollDialogOpen(true)}>
              <Plus className="h-4 w-4" aria-hidden="true" />新建工资单
            </Button>
          </div>
        ) : undefined}
      />

      <div className="grid gap-4 lg:grid-cols-12">
        <div className="space-y-4 lg:col-span-5">
          <SectionCard title={`月度工资单（${payrolls.length}）`} compact noPadding>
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
              <div className="p-4"><EmptyState variant="no-data" title="暂无工资单" description="点击右上角「新建工资单」创建本月工资表。" compact /></div>
            ) : (
              <div className="divide-y divide-border/50">
                {payrolls.map((p: HrPayroll) => {
                  const st = PAYROLL_STATUS[p.status] ?? { label: '未知', tone: 'draft' as const }
                  const active = selectedPayrollId === p.id
                  return (
                    <button
                      key={p.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => { setSelectedPayrollId(p.id); setGrossDrafts({}) }}
                      className={`flex w-full items-center justify-between px-4 py-3 text-left text-sm transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${active ? 'bg-accent/60' : ''}`}
                    >
                      <div>
                        <div className="font-medium text-foreground tabular-nums">{p.period} · {p.payrollNo}</div>
                        <div className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                          人数 {p.empCount} · 应发 {money(p.totalGross)} · 实发 {money(p.totalNet)}
                        </div>
                      </div>
                      <SoftStatusLabel label={st.label} tone={st.tone} />
                    </button>
                  )
                })}
              </div>
            )}
          </SectionCard>

          <SectionCard title={`员工档案（${employees.length}）`} compact noPadding>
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
              <div className="p-4"><EmptyState variant="no-data" title="暂无员工档案" description="请先新增员工后再新建月度工资单。" compact /></div>
            ) : (
              <div className="max-h-72 overflow-y-auto divide-y divide-border/40">
                {employees.map(emp => (
                  <div key={emp.id} className="flex items-center justify-between px-4 py-2.5 text-sm">
                    <div>
                      <span className="font-medium">{emp.name}</span>
                      <span className="ml-2 font-mono text-xs text-muted-foreground tabular-nums">{emp.empNo}</span>
                      {!emp.isActive && <span className="ml-1.5 text-xs text-destructive-ink">已离职</span>}
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="text-xs text-muted-foreground">{emp.departmentName || '未分部门'}</span>
                      {canManage && (
                        <>
                          <Button size="sm" variant="ghost" className="h-6 px-1.5 text-xs" onClick={() => { setEditingEmp(emp); setEmpName(emp.name); setEmpNo(emp.empNo); setEmpDept(emp.departmentName || ''); setEmpDialogOpen(true) }}>编辑</Button>
                          <Button size="sm" variant="ghost" className="h-6 px-1.5 text-xs text-muted-foreground" onClick={() => toggleEmpActive.mutate(emp)}>{emp.isActive ? '离职' : '复职'}</Button>
                        </>
                      )}
                    </div>
                  </div>
                ))}
              </div>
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
                {detail.status === 1 && Object.keys(grossDrafts).length > 0 && (
                  <Button size="sm" variant="outline" className="h-9" disabled={batchSaveMut.isPending} onClick={() => {
                    const lines = Object.entries(grossDrafts)
                      .filter(([, v]) => v.trim() !== '' && !Number.isNaN(Number(v)))
                      .map(([k, v]) => ({ lineId: Number(k), gross: Number(v) }))
                    if (lines.length) batchSaveMut.mutate({ payrollId: detail.id, lines })
                  }}>批量保存</Button>
                )}
                {(detail.status === 1 || detail.status === 2) && (
                  <Button size="sm" variant="outline" className="h-9 gap-1" disabled={calcPayroll.isPending}
                    onClick={() => setConfirmCalcOpen(true)}>
                    <Calculator className="h-3.5 w-3.5" aria-hidden="true" />
                    {calcPayroll.isPending ? '核算中…' : (detail.status === 1 ? '核算个税' : '重新核算')}
                  </Button>
                )}
                {detail.status === 2 && !detail.accruedAt && (
                  <Button size="sm" variant="outline" className="h-9" disabled={accruePayroll.isPending}
                    onClick={() => accruePayroll.mutate(detail.id)}>
                    {accruePayroll.isPending ? '计提中…' : '月末计提'}
                  </Button>
                )}
                {detail.accruedAt && <SoftStatusLabel label="已计提" tone="info" />}
                {detail.status === 2 && (
                  <Button size="sm" className="h-9 gap-1" disabled={payPayroll.isPending}
                    onClick={() => { setPayDate(todayYmd()); setPayAccountId(''); setConfirmPayId(detail.id) }}>
                    <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                    {payPayroll.isPending ? '发放中…' : '确认发放'}
                  </Button>
                )}
              </div>
            ) : undefined}
          >
            {selectedPayrollId == null ? (
              <div className="p-6"><EmptyState variant="no-data" title="尚未选择工资单" description="请从左侧选择一张工资单查看或录入明细。" compact /></div>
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
                <ReportTable className="fc-table-compact w-full">
                  <thead>
                    <tr>
                      <th className="text-left">员工</th>
                      <th className="text-right">应发工资</th>
                      <th className="text-right">个人社保</th>
                      <th className="text-right">个税</th>
                      <th className="text-right">实发工资</th>
                      {detail.status === 1 && canManage && <th className="text-center">操作</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {detail.lines.map(line => {
                      const draft = grossDrafts[line.id] ?? (line.gross !== null ? String(line.gross) : '')
                      return (
                        <tr key={line.id}>
                          <td>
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
                                placeholder="录入金额"
                                aria-label={`${line.employeeName}应发工资`}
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
                                disabled={saveLine.isPending || draft.trim() === '' || Number.isNaN(Number(draft))}
                                onClick={() => saveLine.mutate({ payrollId: detail.id, lineId: line.id, gross: Number(draft) })}
                              >
                                {saveLine.isPending && saveLine.variables?.lineId === line.id ? '保存中…' : '保存'}
                              </Button>
                            </td>
                          )}
                        </tr>
                      )
                    })}
                  </tbody>
                </ReportTable>
              </div>
            )}
          </SectionCard>
        </div>
      </div>

      <AppDialog
        dialogId="hr-employee-create"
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
            <Label htmlFor="hr-emp-no">工号（选填）</Label>
            <Input id="hr-emp-no" className="h-9" value={empNo} onChange={e => setEmpNo(e.target.value)} placeholder="留空自动生成" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="hr-emp-dept">部门（选填）</Label>
            <Input id="hr-emp-dept" className="h-9" value={empDept} onChange={e => setEmpDept(e.target.value)} placeholder="例如：仓储部" />
          </div>
        </div>
      </AppDialog>

      <AppDialog
        dialogId="hr-payroll-create"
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
          if (!detail) return
          calcPayroll.mutate(detail.id, { onSettled: () => setConfirmCalcOpen(false) })
        }}
      />

      <AppDialog
        dialogId="hr-payroll-pay-confirm"
        open={confirmPayId != null}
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
              disabled={!payDate || !payAccountId || payPayroll.isPending}
              onClick={() => {
                const targetId = confirmPayId
                if (targetId != null && payAccountId) {
                  payPayroll.mutate({ id: targetId, accountId: Number(payAccountId), paidDate: payDate }, { onSettled: () => setConfirmPayId(null) })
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
            <Select value={payAccountId} onValueChange={setPayAccountId}>
              <SelectTrigger id="hr-payroll-pay-acct" className="h-9"><SelectValue placeholder="请选择发薪账户" /></SelectTrigger>
              <SelectContent>
                {activeAccounts.map(a => <SelectItem key={a.id} value={String(a.id)}>{a.name}（余额 {money(a.currentBalance)}）</SelectItem>)}
              </SelectContent>
            </Select>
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
        open={ratesDialogOpen}
        onOpenChange={open => { if (!open && saveRateMut.isPending) return; setRatesDialogOpen(open) }}
        title="社保公积金比例配置"
        formDialog
        sizeToContent
        resizable={false}
        defaultWidth={520}
        footer={
          <>
            <Button variant="outline" onClick={() => setRatesDialogOpen(false)}>取消</Button>
            <Button disabled={saveRateMut.isPending || !/^\d{4}$/.test(rateDraft.year.trim())} onClick={() => saveRateMut.mutate()}>
              {saveRateMut.isPending ? '保存中…' : '保存比例'}
            </Button>
          </>
        }
      >
        <div className="space-y-3 text-sm">
          {socialRatesQuery.data && socialRatesQuery.data.length > 0 && (
            <div className="text-xs text-muted-foreground">
              当前已配置：{socialRatesQuery.data.map(r => `${r.year}年(单位社保${(r.socialCompanyRate * 100).toFixed(1)}%/个人${(r.socialPersonalRate * 100).toFixed(1)}%/公积金${(r.fundCompanyRate * 100).toFixed(1)}%)`).join('；')}
            </div>
          )}
          <div className="grid grid-cols-2 gap-3">
            <label className="space-y-1 col-span-2"><span>适用年度（YYYY）</span><Input className="h-8" value={rateDraft.year} onChange={e => setRateDraft(r => ({ ...r, year: e.target.value.replace(/\D/g, '').slice(0, 4) }))} /></label>
            <label className="space-y-1"><span>单位社保总比例</span><Input className="h-8 text-right" type="number" step="0.001" value={rateDraft.socialCompanyRate} onChange={e => setRateDraft(r => ({ ...r, socialCompanyRate: Number(e.target.value) }))} /></label>
            <label className="space-y-1"><span>个人社保总比例</span><Input className="h-8 text-right" type="number" step="0.001" value={rateDraft.socialPersonalRate} onChange={e => setRateDraft(r => ({ ...r, socialPersonalRate: Number(e.target.value) }))} /></label>
            <label className="space-y-1"><span>单位公积金比例</span><Input className="h-8 text-right" type="number" step="0.001" value={rateDraft.fundCompanyRate} onChange={e => setRateDraft(r => ({ ...r, fundCompanyRate: Number(e.target.value) }))} /></label>
            <label className="space-y-1"><span>个人公积金比例</span><Input className="h-8 text-right" type="number" step="0.001" value={rateDraft.fundPersonalRate} onChange={e => setRateDraft(r => ({ ...r, fundPersonalRate: Number(e.target.value) }))} /></label>
            <label className="space-y-1"><span>基数下限</span><Input className="h-8 text-right" type="number" value={rateDraft.baseMin} onChange={e => setRateDraft(r => ({ ...r, baseMin: Number(e.target.value) }))} /></label>
            <label className="space-y-1"><span>基数上限</span><Input className="h-8 text-right" type="number" value={rateDraft.baseMax} onChange={e => setRateDraft(r => ({ ...r, baseMax: Number(e.target.value) }))} /></label>
          </div>
        </div>
      </AppDialog>
    </div>
  )
}
