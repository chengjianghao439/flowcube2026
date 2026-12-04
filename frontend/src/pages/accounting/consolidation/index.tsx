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
  createCompanyApi, listCompaniesApi, getConsolidatedBalanceSheetApi, getConsolidatedIncomeApi,
  type AcctCompany,
} from '@/api/accounting'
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
  const bs = bsQuery.data
  const inc = incQuery.data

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
      width: 140,
      render: (_, r) => companyId === r.id ? <SoftStatusLabel label="当前账套" tone="active" /> : (
        <TableActionsMenu primaryVariant="outline" primaryLabel="切换" rowLabel={r.name}
          primaryDisabled={createMutation.isPending} items={[]} onPrimaryClick={() => {
            if (companyId === r.id) return
            useDirtyGuardStore.getState().showConfirm('切换账套将关闭会计页面中的未保存编辑，确定切换吗？', () => {
              try { setCompany(r.id, r.name) } catch (error) { toast.error((error as Error).message) }
            })
          }} />
      ),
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

      {companyId > 0 && (group?.isGroup || companyId === 1) && (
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
      )}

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
