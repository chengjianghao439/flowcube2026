import * as Tabs from '@radix-ui/react-tabs'
import TableActionsMenu from '@/components/shared/TableActionsMenu'
import ListSummary from '@/components/shared/ListSummary'
import KeepAliveSection from '@/components/shared/KeepAliveSection'
import { money } from '@/lib/format'
import { useActiveWorkspaceTab } from '@/hooks/useActiveWorkspaceTab'
import { FilterCard } from '@/components/shared/FilterCard'
import { PeriodPicker } from '@/components/shared/PeriodPicker'
import { useId, useRef, useState } from 'react'
import PageHeader from '@/components/shared/PageHeader'
import DataTable from '@/components/shared/DataTable'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useCompanyStore } from '@/store/companyStore'
import { toast } from '@/lib/toast'
import { downloadExport } from '@/lib/exportDownload'
import {
  useTaxVat,
  useTaxIncome,
  useTaxAdjustments,
  useCreateTaxAdjustment,
  useDeleteTaxAdjustment,
  type TaxAdjustment,
} from '@/hooks/useTax'
import type { TableColumn } from '@/types'
import { beijingPeriod } from '@/lib/dateTime'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'

const TAX_REPORTS = [{ value: 'vat', label: '增值税' }, { value: 'income', label: '所得税' }] as const

export default function TaxFilingPage() {
  const { companyId } = useCompanyStore()
  const periodId = useId()
  const [period, setPeriod] = useState(() => beijingPeriod())
  const [tab, setTab] = useState<'vat' | 'income'>('vat')
  return (
    <div className="space-y-4">
      <PageHeader
        title="报税数据"
        description="查看增值税与所得税申报数据及税会差异调整。"
        actions={<Button variant="outline" onClick={() => downloadExport('/export/tax-adjustments', {
          ...(period ? { period } : {}),
          taxType: tab === 'vat' ? '1' : '2',
        }).catch(e => toast.error((e as Error).message))}>导出 Excel</Button>}
      />


      <FilterCard>
        <label htmlFor={periodId} className="text-sm font-medium">申报期间</label>
        <PeriodPicker id={periodId} aria-label="申报期间" value={period} onChange={setPeriod} allowRawInput />
      </FilterCard>

      <Tabs.Root value={tab} onValueChange={value => { if (value === 'vat' || value === 'income') setTab(value) }}>
        <Tabs.List aria-label="税种" className="fc-underline-tabs mb-4">
          {TAX_REPORTS.map(report => <Tabs.Trigger key={report.value} value={report.value} onClick={() => setTab(report.value)}
            className="min-h-10 border-b-2 border-transparent px-3 py-2 text-sm font-normal text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-[state=active]:border-primary data-[state=active]:font-semibold data-[state=active]:text-foreground">
            {report.label}
          </Tabs.Trigger>)}
        </Tabs.List>
        {TAX_REPORTS.map(report => <Tabs.Content key={report.value} value={report.value} forceMount hidden={tab !== report.value}>
          <KeepAliveSection active={tab === report.value}>
            <TaxReport companyId={companyId} period={period} tab={report.value} />
          </KeepAliveSection>
        </Tabs.Content>)}
      </Tabs.Root>
    </div>
  )
}

// 固定税种实例持有自己的草稿，异步回执只更新提交所属的实例。
function TaxReport({ companyId, period, tab }: { companyId: number; period: string; tab: 'vat' | 'income' }) {
  const active = useActiveWorkspaceTab()
  const { can } = usePermission()
  const canManage = can(PERMISSIONS.ACCOUNTING_PERIOD_MANAGE)
  const validPeriod = /^\d{4}(0[1-9]|1[0-2])$/.test(period)
  const [adjItem, setAdjItem] = useState('')
  const [adjAmount, setAdjAmount] = useState('')
  const [citRate, setCitRate] = useState<string>('0.25')
  const [deleteTarget, setDeleteTarget] = useState<TaxAdjustment | null>(null)
  const draftRevision = useRef(0)

  const taxType = tab === 'vat' ? 1 : 2
  const vatQuery = useTaxVat(companyId, period, active && tab === 'vat' && validPeriod)
  const incomeQuery = useTaxIncome(companyId, period, active && tab === 'income' && validPeriod, Number(citRate))
  const adjustmentsQuery = useTaxAdjustments(companyId, period, taxType, active && validPeriod)
  const reportQuery = tab === 'vat' ? vatQuery : incomeQuery
  const { data: vat } = vatQuery
  const { data: income } = incomeQuery
  const { data: adjustments } = adjustmentsQuery
  const readReady = validPeriod && reportQuery.isSuccess && adjustmentsQuery.isSuccess
    && !reportQuery.isPaused && !adjustmentsQuery.isPaused

  const { mutate: addAdj, isPending } = useCreateTaxAdjustment(companyId, period, tab)
  const { mutate: removeAdj, isPending: deleting } = useDeleteTaxAdjustment(companyId, period, tab)

  function submitAdjustment() {
    if (!active || !canManage || !readReady) return
    const submittedRevision = draftRevision.current
    addAdj({ adjustItem: adjItem, amount: Number(adjAmount) }, {
      onSuccess: () => {
        toast.success('调整项已保存')
        // 用户可以在请求期间继续编辑；旧回执只清理尚未改动的提交版本。
        if (draftRevision.current !== submittedRevision) return
        draftRevision.current += 1
        setAdjItem('')
        setAdjAmount('')
      },
      onError: (e: Error) => toast.error(e.message),
    })
  }

  const adjColumns: TableColumn<TaxAdjustment>[] = [
    { key: 'period', title: '期间', width: 100, render: v => <span className="text-doc-code">{String(v)}</span> },
    { key: 'adjustItem', title: '调整项' },
    { key: 'amount', title: '金额', width: 120, align: 'right', render: v => <span className={`tabular-nums ${Number(v) !== 0 ? 'text-warning-ink font-medium' : ''}`}>{money(Number(v))}</span> },
    { key: 'remark', title: '备注', expandableText: true, render: v => String(v || '—') },
  ]
  if (canManage) adjColumns.push({
    key: 'id', title: '操作', width: 80, render: (_, r) => <TableActionsMenu primaryVariant="outline" primaryLabel="删除" rowLabel={r.adjustItem}
      onPrimaryClick={() => { if (active && canManage && readReady) setDeleteTarget(r) }} items={[]} />,
  })

  if (!validPeriod) return <p role="status" className="py-6 text-sm text-muted-foreground">请输入有效的申报期间（YYYYMM）</p>
  if (reportQuery.isPaused || adjustmentsQuery.isPaused) return <p role="status" className="py-6 text-sm text-muted-foreground">报税数据读取已暂停，请恢复网络连接后重试</p>
  if (reportQuery.isError || adjustmentsQuery.isError) return <QueryErrorState
    title="报税数据加载失败"
    error={reportQuery.error || adjustmentsQuery.error}
    onRetry={() => { if (active && validPeriod) { void reportQuery.refetch(); void adjustmentsQuery.refetch() } }}
  />
  if (!readReady) return <p role="status" className="py-6 text-sm text-muted-foreground">正在加载报税数据…</p>

  return (
    <>
      {tab === 'vat' ? (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <div className="space-y-2">
            <div className="fc-tax-panel rounded-lg border border-border bg-card">
              <h2 className="fc-report-section-title border-b border-border px-4 py-3 text-sm font-semibold">增值税申报要素</h2>
              <div className="fc-accounting-facts space-y-1.5 px-4 py-3 text-sm">
                <div className="flex justify-between"><span className="text-muted-foreground">销项税额（222102 贷方）</span><span className="tabular-nums">{money(vat?.salesTaxAmount ?? 0)}</span></div>
                <div className="flex justify-between"><span className="text-muted-foreground">本期已认证进项税额（222101 借方）</span><span className="tabular-nums">{money(vat?.inputTaxAmount ?? 0)}</span></div>
                <div className="flex justify-between"><span className="text-muted-foreground">上期留抵税额</span><span className="tabular-nums">{money(vat?.priorCarryover ?? 0)}</span></div>
                <div className="flex justify-between"><span className="text-muted-foreground">期末留抵税额</span><span className="tabular-nums">{money(vat?.endingCarryover ?? 0)}</span></div>
                <div className="flex justify-between"><span className="text-muted-foreground">待认证进项税额（222104 余额，未抵扣）</span><span className="tabular-nums text-muted-foreground">{money(vat?.pendingInputVat ?? 0)}</span></div>
                <div className="flex justify-between border-t border-border pt-2"><span>应纳税额（销项−进项−上期留抵+调整）</span><span className="tabular-nums font-semibold text-primary">{money(vat?.taxDue ?? 0)}</span></div>
              </div>
            </div>
          </div>
          <div className="space-y-2">
            <div className="fc-tax-panel rounded-lg border border-border bg-card">
              <h2 className="fc-report-section-title border-b border-border px-4 py-3 text-sm font-semibold">税会差异调整（增值税）</h2>
              {canManage && <div className="fc-tax-adjustment-form flex flex-wrap items-start gap-2 p-3">
                <Input aria-label="增值税调整项" placeholder="调整项，如：视同销售" value={adjItem} onChange={e => { draftRevision.current += 1; setAdjItem(e.target.value) }} className="h-9" />
                <Input aria-label="增值税调整金额" placeholder="金额" type="number" value={adjAmount} onChange={e => { draftRevision.current += 1; setAdjAmount(e.target.value) }} className="h-9 w-28 text-right" />
                <Button size="sm" disabled={!adjItem.trim() || isPending} onClick={submitAdjustment}>{isPending ? '添加中…' : '添加'}</Button>
              </div>}
            </div>
            <DataTable virtualized fluid scrollLabel="增值税调整项表格" columnStorageKey="acct-tax-vat" columns={adjColumns} data={adjustments ?? []} isFetching={adjustmentsQuery.isFetching} retainFocusedRow={!!deleteTarget} rowKey="id" emptyText="无调整项" />
            <ListSummary total={adjustments?.length ?? 0} unit="项" />
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <div className="space-y-2">
            <div className="fc-tax-panel rounded-lg border border-border bg-card">
              <h2 className="fc-report-section-title flex items-center justify-between border-b border-border px-4 py-3 text-sm font-semibold">
                <span>所得税申报要素（本年累计口径）</span>
                <Select value={citRate} onValueChange={setCitRate}>
                  <SelectTrigger className="h-7 w-32 text-xs"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="0.25">25% 标准税率</SelectItem>
                    <SelectItem value="0.15">15% 高新/西部</SelectItem>
                    <SelectItem value="0.05">5% 小微优惠</SelectItem>
                    <SelectItem value="0">0% 免税</SelectItem>
                  </SelectContent>
                </Select>
              </h2>
              <div className="fc-accounting-facts space-y-1.5 px-4 py-3 text-sm">
                <div className="flex justify-between"><span className="text-muted-foreground">本年累计营业收入</span><span className="tabular-nums">{money(income?.ytdRevenue ?? income?.revenue ?? 0)}</span></div>
                <div className="flex justify-between"><span className="text-muted-foreground">本年累计成本费用</span><span className="tabular-nums">{money(income?.ytdExpense ?? income?.expense ?? 0)}</span></div>
                <div className="flex justify-between border-t border-border pt-2"><span>本年累计利润总额</span><span className={`tabular-nums font-semibold ${(income?.ytdProfit ?? income?.profitTotal ?? 0) < 0 ? 'text-destructive-ink' : ''}`}>{money(income?.ytdProfit ?? income?.profitTotal ?? 0)}</span></div>
                <div className="flex justify-between"><span className="text-muted-foreground">应纳税所得额（+调整，取非负）</span><span className="tabular-nums">{money(income?.taxableIncome ?? 0)}</span></div>
                <div className="flex justify-between"><span>应纳所得税额（{Math.round((income?.taxRate ?? Number(citRate)) * 100)}%）</span><span className="tabular-nums font-semibold text-primary">{money(income?.taxDue ?? 0)}</span></div>
              </div>
            </div>
          </div>
          <div className="space-y-2">
            <div className="fc-tax-panel rounded-lg border border-border bg-card">
              <h2 className="fc-report-section-title border-b border-border px-4 py-3 text-sm font-semibold">税会差异调整（所得税）</h2>
              {canManage && <div className="fc-tax-adjustment-form flex flex-wrap items-start gap-2 p-3">
                <Input aria-label="所得税调整项" placeholder="调整项，如：业务招待费调增" value={adjItem} onChange={e => { draftRevision.current += 1; setAdjItem(e.target.value) }} className="h-9" />
                <Input aria-label="所得税调整金额" placeholder="金额" type="number" value={adjAmount} onChange={e => { draftRevision.current += 1; setAdjAmount(e.target.value) }} className="h-9 w-28 text-right" />
                <Button size="sm" disabled={!adjItem.trim() || isPending} onClick={submitAdjustment}>{isPending ? '添加中…' : '添加'}</Button>
              </div>}
            </div>
            <DataTable virtualized fluid scrollLabel="所得税调整项表格" columnStorageKey="acct-tax-income" columns={adjColumns} data={adjustments ?? []} isFetching={adjustmentsQuery.isFetching} retainFocusedRow={!!deleteTarget} rowKey="id" emptyText="无调整项" />
            <ListSummary total={adjustments?.length ?? 0} unit="项" />
          </div>
        </div>
      )}
      <ConfirmDialog
        open={!!deleteTarget && active && canManage && readReady}
        title="确认删除税会差异调整项"
        description={deleteTarget ? `确认删除调整项「${deleteTarget.adjustItem}」（金额 ${money(Number(deleteTarget.amount))}）？删除后将立即重新计算本期应纳税额。` : ''}
        variant="destructive"
        confirmText="确认删除"
        loading={deleting}
        onConfirm={() => {
          if (deleteTarget && active && canManage && readReady) {
            removeAdj(deleteTarget.id, {
              onSuccess: () => setDeleteTarget(null),
              onError: (e: Error) => toast.error(e.message),
            })
          }
        }}
        onCancel={() => { if (!deleting) setDeleteTarget(null) }}
      />
    </>
  )
}
