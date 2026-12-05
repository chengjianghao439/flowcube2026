import { useDirtyGuardStore } from '@/store/dirtyGuardStore'
import { money } from '@/lib/format'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { PeriodPicker } from '@/components/shared/PeriodPicker'
import { FilterCard } from '@/components/shared/FilterCard'
import { ReportTable } from '@/components/shared/ReportTable'
import { ReportPanel } from '@/components/shared/ReportPanel'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import PageHeader from '@/components/shared/PageHeader'
import TableActionsMenu from '@/components/shared/TableActionsMenu'
import ListSummary from '@/components/shared/ListSummary'
import DataTable from '@/components/shared/DataTable'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { useCompanyStore } from '@/store/companyStore'
import { useAuthStore } from '@/store/authStore'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import {
  createCompanyApi, updateCompanyApi, listCompaniesApi,
  getConsolidatedBalanceSheetApi, getConsolidatedIncomeApi,
  listConsolidationEliminationsApi, createConsolidationEliminationApi, deleteConsolidationEliminationApi,
  type AcctCompany,
} from '@/api/accounting'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { toast } from '@/lib/toast'
import { downloadExport } from '@/lib/exportDownload'
import type { TableColumn } from '@/types'
import { beijingPeriod } from '@/lib/dateTime'

function LedgerTable({ title, rows, total, accent }: { title: string; rows: Array<{ code: string; name: string; amount: number }>; total: number; accent?: boolean }) {
  return (
    <ReportPanel title={title} action={<span className="text-sm tabular-nums text-muted-foreground">{money(total)}</span>} className="fc-ledger-panel">
      <ReportTable className="w-full text-sm">
        <tbody>
          {rows.map(r => (
            <tr key={r.code} className="border-t border-border/60">
              <td className="px-4 py-1.5 text-doc-code text-xs w-20">{r.code}</td>
              <td className="px-4 py-1.5">{r.name}</td>
              <td className={`px-4 py-1.5 text-right tabular-nums ${accent ? 'font-medium' : 'text-muted-foreground'}`}>{money(r.amount)}</td>
            </tr>
          ))}
          {!rows.length && <tr><td colSpan={3} className="px-4 py-4 text-center text-muted-foreground">无数据</td></tr>}
        </tbody>
      </ReportTable>
    </ReportPanel>
  )
}

export default function ConsolidationPage() {
  const { companyId, setCompany } = useCompanyStore()
  const authUser = useAuthStore(s => s.user)
  const { can } = usePermission()
  const canManageCompany = authUser == null || can(PERMISSIONS.ACCOUNTING_PERIOD_MANAGE)
  const [period, setPeriod] = useState(() => beijingPeriod())
  const queryClient = useQueryClient()
  const createInFlight = useRef(false)
  const [createOpen, setCreateOpen] = useState(false)
  const [newCode, setNewCode] = useState('')
  const [newName, setNewName] = useState('')
  const [editCompany, setEditCompany] = useState<AcctCompany | null>(null)
  const [editName, setEditName] = useState('')
  const [editIsGroup, setEditIsGroup] = useState(false)
  const [editParentId, setEditParentId] = useState<string>('')
  const [elimDebit, setElimDebit] = useState('2202')
  const [elimCredit, setElimCredit] = useState('1122')
  const [elimAmount, setElimAmount] = useState('')
  const [elimSummary, setElimSummary] = useState('')

  const companiesQuery = useQuery({
    queryKey: ['acct-companies'],
    queryFn: () => listCompaniesApi({ pageSize: 50 }),
  })
  const companyList = companiesQuery.data?.list ?? []
  const group = companyList.find(c => c.id === companyId)

  const bsQuery = useQuery({
    queryKey: ['consol-bs', companyId, period],
    queryFn: () => getConsolidatedBalanceSheetApi(companyId, period),
    enabled: companyId > 0 && !!period,
  })
  const incQuery = useQuery({
    queryKey: ['consol-inc', companyId, period],
    queryFn: () => getConsolidatedIncomeApi(companyId, period),
    enabled: companyId > 0 && !!period,
  })
  const elimQuery = useQuery({
    queryKey: ['consol-elim', companyId, period],
    queryFn: () => listConsolidationEliminationsApi(companyId, period),
    enabled: companyId > 0 && !!period && bsQuery.isSuccess,
  })
  const bs = bsQuery.data
  const inc = incQuery.data
  const eliminations = elimQuery.data ?? []

  const updateCompanyMut = useMutation({
    mutationFn: () => updateCompanyApi(editCompany!.id, {
      name: editName.trim(),
      isGroup: editIsGroup,
      parentId: editParentId ? Number(editParentId) : null,
    }),
    onSuccess: async () => {
      toast.success('账套设置已保存')
      setEditCompany(null)
      await queryClient.invalidateQueries({ queryKey: ['acct-companies'] })
      await queryClient.invalidateQueries({ queryKey: ['consol-bs'] })
      await queryClient.invalidateQueries({ queryKey: ['consol-inc'] })
    },
    onError: (e: Error) => toast.error(e.message || '保存失败'),
  })
  const addElimMut = useMutation({
    mutationFn: () => createConsolidationEliminationApi({
      groupCompanyId: companyId,
      period,
      debitAccountCode: elimDebit.trim(),
      creditAccountCode: elimCredit.trim(),
      amount: Number(elimAmount),
      summary: elimSummary.trim() || null,
    }),
    onSuccess: async () => {
      toast.success('抵消分录已添加')
      setElimAmount('')
      setElimSummary('')
      await queryClient.invalidateQueries({ queryKey: ['consol-elim'] })
      await queryClient.invalidateQueries({ queryKey: ['consol-bs'] })
      await queryClient.invalidateQueries({ queryKey: ['consol-inc'] })
    },
    onError: (e: Error) => toast.error(e.message || '添加抵消分录失败'),
  })
  const delElimMut = useMutation({
    mutationFn: (id: number) => deleteConsolidationEliminationApi(id),
    onSuccess: async () => {
      toast.success('抵消分录已删除')
      await queryClient.invalidateQueries({ queryKey: ['consol-elim'] })
      await queryClient.invalidateQueries({ queryKey: ['consol-bs'] })
      await queryClient.invalidateQueries({ queryKey: ['consol-inc'] })
    },
    onError: (e: Error) => toast.error(e.message || '删除失败'),
  })

  const createMutation = useMutation({
    mutationFn: createCompanyApi,
    onSuccess: async (company) => {
      toast.success(`已创建账套 ${company.code}`)
      setCreateOpen(false)
      setNewCode('')
      setNewName('')
      await queryClient.invalidateQueries({ queryKey: ['acct-companies'] })
    },
    onError: (error) => { toast.error(error.message || '创建失败') },
    onSettled: () => { createInFlight.current = false },
  })
  const createCompany = () => {
    if (createInFlight.current) return
    if (!newCode.trim() || !newName.trim()) return toast.warning('请填写账套编码和名称')
    // 同一事件循环内的连点也必须被拦住，不能只等 React 的 pending 重渲染。
    createInFlight.current = true
    createMutation.mutate({ code: newCode.trim(), name: newName.trim(), isGroup: false })
  }

  const companyColumns: TableColumn<AcctCompany>[] = [
    { key: 'code', title: '编码', width: 100, render: v => <span className="text-doc-code">{String(v)}</span> },
    { key: 'name', title: '名称' },
    { key: 'isGroup', title: '类型', width: 90, render: (_, r) => <SoftStatusLabel label={r.isGroup ? '集团' : '公司'} tone={r.isGroup ? 'warning' : 'info'} /> },
    { key: 'isActive', title: '状态', width: 80, render: (_, r) => <SoftStatusLabel label={r.isActive ? '启用' : '停用'} tone={r.isActive ? 'success' : 'danger'} /> },
    {
      key: 'id',
      title: '操作',
      width: 180,
      render: (_, r) => {
        const openEdit = () => {
          setEditCompany(r)
          setEditName(r.name)
          setEditIsGroup(Boolean(r.isGroup))
          setEditParentId(r.parentId ? String(r.parentId) : '')
        }
        const editItems = canManageCompany ? [{ label: '编辑归属/集团属性', onClick: openEdit }] : []
        if (companyId === r.id) {
          return (
            <div className="flex items-center gap-2">
              <SoftStatusLabel label="当前账套" tone="active" />
              {canManageCompany && <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={openEdit}>设置</Button>}
            </div>
          )
        }
        return (
          <TableActionsMenu primaryVariant="outline" primaryLabel="切换" rowLabel={r.name}
            primaryDisabled={createMutation.isPending} items={editItems} onPrimaryClick={() => {
              if (companyId === r.id) return
              useDirtyGuardStore.getState().showConfirm('切换账套将关闭会计页面中的未保存编辑，确定切换吗？', () => {
                try { setCompany(r.id, r.name) } catch (error) { toast.error((error as Error).message) }
              })
            }} />
        )
      },
    },
  ]

  return (
    <div className="space-y-4">
      <PageHeader
        title="合并报表与账套"
        description="管理账套并查看集团合并报表。"
        actions={
          <>
            <Button variant="outline" onClick={() => downloadExport('/export/companies').catch(e => toast.error((e as Error).message))}>导出 Excel</Button>
            {canManageCompany && <Button disabled={createMutation.isPending} onClick={() => setCreateOpen(true)}>新建账套</Button>}
          </>
        }
      />


      {/* 账套列表 */}
      {companiesQuery.isError && !companiesQuery.isFetching
        ? <div role="alert" className="card-base"><QueryErrorState error={companiesQuery.error} onRetry={() => void companiesQuery.refetch()} title="账套列表加载失败" /></div>
        : <DataTable fluid virtualized scrollLabel="账套表格" columnStorageKey="acct-consolidation-companies" columns={companyColumns} data={companyList} rowKey="id" loading={companiesQuery.isLoading} isFetching={companiesQuery.isFetching} emptyText="暂无账套" />}

      {companiesQuery.isSuccess && !companiesQuery.isFetching && <ListSummary total={companiesQuery.data.pagination?.total ?? companyList.length} unit="个" />}

      {/* 合并报表 */}
      <FilterCard>
        <div className="flex items-center gap-2 text-sm font-medium">
          <span>合并期间</span>
          <PeriodPicker aria-label="合并期间" value={period} onChange={setPeriod} />
        </div>
        <div className="text-sm text-muted-foreground">
          {group ? `合并根：${group.name}` : '选择集团账套后可查看合并报表'}
        </div>
      </FilterCard>

      {bs?.fundOwnershipReview?.hasCrossCompanyUsage && (
        <div role="alert" className="card-base border-warning/50 p-3 text-sm">
          <div className="font-medium text-warning-ink">资金账户跨账套使用提醒（定位 A 隔离校验）</div>
          <div className="mt-1 text-muted-foreground">
            检测到 {bs.fundOwnershipReview.accountCount} 个资金账户存在 {bs.fundOwnershipReview.transactionCount} 笔归属子账套的经营流水，请在「账户管理」确认账户所属账套。
          </div>
        </div>
      )}

      {companyId > 0 && (group?.isGroup || companyId === 1) && (
        <>
        <div className="grid gap-4 lg:grid-cols-2">
          <div className="space-y-2">
            {bsQuery.isError && !bsQuery.isFetching
              ? <div role="alert" className="card-base"><QueryErrorState error={bsQuery.error} onRetry={() => void bsQuery.refetch()} title="合并资产负债表加载失败" compact /></div>
              : bsQuery.isLoading || bsQuery.isFetching || !bs
                ? <div role="status" className="card-base p-12 text-center text-sm text-muted-foreground">合并资产负债表加载中…</div>
                : <>
                  <LedgerTable title="资产" rows={bs.assets ?? []} total={bs.assetTotal ?? 0} accent />
                  <LedgerTable title="负债" rows={bs.liabilities ?? []} total={bs.liabTotal ?? 0} />
                  <LedgerTable title="权益" rows={bs.equity ?? []} total={bs.equityTotal ?? 0} />
                  <div className="rounded-lg border border-border bg-muted/30 px-4 py-2 text-sm">
                    资产合计 <span className="font-semibold tabular-nums">{money(bs.assetTotal ?? 0)}</span>
                    <span className="mx-2 text-muted-foreground">=</span>
                    负债+权益 <span className="font-semibold tabular-nums">{money(bs.liabEquityTotal ?? 0)}</span>
                    <SoftStatusLabel label={bs.balanced ? '平衡' : '不平！'} tone={bs.balanced ? 'success' : 'danger'} />
                  </div>
                </>}
          </div>
          <div className="space-y-2">
            {incQuery.isError && !incQuery.isFetching
              ? <div role="alert" className="card-base"><QueryErrorState error={incQuery.error} onRetry={() => void incQuery.refetch()} title="合并利润表加载失败" compact /></div>
              : incQuery.isLoading || incQuery.isFetching || !inc
                ? <div role="status" className="card-base p-12 text-center text-sm text-muted-foreground">合并利润表加载中…</div>
                : <>
                  <LedgerTable title="收入" rows={inc.revenue ?? []} total={inc.revenueTotal ?? 0} />
                  <LedgerTable title="费用/成本" rows={inc.expenses ?? []} total={inc.expenseTotal ?? 0} />
                  <div className="rounded-lg border border-border bg-muted/30 px-4 py-2 text-sm">
                    净利润 <span className="font-semibold tabular-nums">{money(inc.netProfit ?? 0)}</span>
                    <span className="ml-2 text-xs text-muted-foreground">（{inc.companies.map(c => c.name).join(' + ')}）</span>
                  </div>
                </>}
          </div>
        </div>
        <ReportPanel title={`合并抵消分录（${period}，共 ${eliminations.length} 条）`}>
          <div className="space-y-3 p-3">
            {canManageCompany && (
              <div className="flex flex-wrap items-center gap-2">
                <Input className="h-8 w-28 font-mono text-xs" placeholder="借方科目如2202" value={elimDebit} onChange={e => setElimDebit(e.target.value)} />
                <Input className="h-8 w-28 font-mono text-xs" placeholder="贷方科目如1122" value={elimCredit} onChange={e => setElimCredit(e.target.value)} />
                <Input className="h-8 w-32 text-right tabular-nums text-xs" type="number" placeholder="抵消金额" value={elimAmount} onChange={e => setElimAmount(e.target.value)} />
                <Input className="h-8 flex-1 min-w-[160px] text-xs" placeholder="抵消摘要（如内部往来抵消）" value={elimSummary} onChange={e => setElimSummary(e.target.value)} />
                <Button size="sm" disabled={addElimMut.isPending || !elimDebit.trim() || !elimCredit.trim() || !(Number(elimAmount) > 0)} onClick={() => addElimMut.mutate()}>添加抵消</Button>
              </div>
            )}
            {eliminations.length > 0 && (
              <ReportTable className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border text-xs text-muted-foreground">
                    <th className="px-3 py-1.5 text-left">借方科目</th>
                    <th className="px-3 py-1.5 text-left">贷方科目</th>
                    <th className="px-3 py-1.5 text-right">金额</th>
                    <th className="px-3 py-1.5 text-left">摘要</th>
                    {canManageCompany && <th className="px-3 py-1.5 text-right">操作</th>}
                  </tr>
                </thead>
                <tbody>
                  {eliminations.map(el => (
                    <tr key={el.id} className="border-t border-border/40">
                      <td className="px-3 py-1.5 font-mono text-xs">{el.debitAccountCode}</td>
                      <td className="px-3 py-1.5 font-mono text-xs">{el.creditAccountCode}</td>
                      <td className="px-3 py-1.5 text-right tabular-nums">{money(el.amount)}</td>
                      <td className="px-3 py-1.5 text-muted-foreground">{el.summary || '—'}</td>
                      {canManageCompany && (
                        <td className="px-3 py-1.5 text-right">
                          <Button size="sm" variant="ghost" className="h-7 px-2 text-xs text-destructive-ink" disabled={delElimMut.isPending} onClick={() => delElimMut.mutate(el.id)}>删除</Button>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </ReportTable>
            )}
          </div>
        </ReportPanel>
        </>
      )}

      <Dialog open={!!editCompany} onOpenChange={open => { if (!open && !updateCompanyMut.isPending) setEditCompany(null) }}>
        <DialogContent className="fc-form-dialog sm:max-w-lg">
          <DialogHeader description="配置账套名称、集团属性及上级合并账套。"><DialogTitle>编辑账套 · {editCompany?.code}</DialogTitle></DialogHeader>
          <div className="fc-form-dialog-body space-y-3 py-2">
            <label className="block space-y-1 text-sm">
              <span>账套名称</span>
              <Input value={editName} onChange={e => setEditName(e.target.value)} />
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={editIsGroup} onChange={e => setEditIsGroup(e.target.checked)} className="accent-primary" />
              设为集团合并根账套
            </label>
            <div className="space-y-1 text-sm">
              <span>上级合并账套</span>
              <Select value={editParentId || 'none'} onValueChange={v => setEditParentId(v === 'none' ? '' : v)}>
                <SelectTrigger className="h-9"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">无上级</SelectItem>
                  {companyList.filter(c => c.id !== editCompany?.id).map(c => (
                    <SelectItem key={c.id} value={String(c.id)}>{c.code} {c.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditCompany(null)} disabled={updateCompanyMut.isPending}>取消</Button>
            <Button onClick={() => updateCompanyMut.mutate()} disabled={updateCompanyMut.isPending || !editName.trim()}>{updateCompanyMut.isPending ? '保存中…' : '保存'}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={createOpen} onOpenChange={open => { if (!createInFlight.current) setCreateOpen(open) }}>
        <DialogContent className="fc-form-dialog sm:max-w-xl">
          <DialogHeader description={<>{<>填写账套编码和名称，创建期间请等待操作完成。</>} {<>新账套会自动复制主账套的预置会计科目；后续可在会计科目页维护其独立科目。</>}</>}><DialogTitle>新建账套</DialogTitle></DialogHeader>
          <div className="fc-form-dialog-body grid grid-cols-1 sm:grid-cols-2 gap-4">
            <label className="space-y-2 text-sm">
              <span className="block">账套编码 <span aria-hidden="true" className="text-destructive-ink">*</span></span>
              <Input required disabled={createMutation.isPending} placeholder="如 SUB5" value={newCode} onChange={e => setNewCode(e.target.value)} />
            </label>
            <label className="space-y-2 text-sm">
              <span className="block">账套名称 <span aria-hidden="true" className="text-destructive-ink">*</span></span>
              <Input required disabled={createMutation.isPending} placeholder="账套名称" value={newName} onChange={e => setNewName(e.target.value)} />
            </label>
          </div>

          <DialogFooter><Button variant="outline" disabled={createMutation.isPending} onClick={() => { if (!createInFlight.current) setCreateOpen(false) }}>取消</Button><Button disabled={createMutation.isPending} onClick={createCompany}>{createMutation.isPending ? '创建中…' : '创建'}</Button></DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
