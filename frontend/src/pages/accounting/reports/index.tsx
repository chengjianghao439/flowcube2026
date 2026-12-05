import { amount } from '@/lib/format'
import KeepAliveSection from '@/components/shared/KeepAliveSection'
import { PeriodPicker } from '@/components/shared/PeriodPicker'
import { FilterCard } from '@/components/shared/FilterCard'
import { ReportTable } from '@/components/shared/ReportTable'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
/**
 * 会计报表（文档 10 · Phase 2 简版）：利润表 / 资产负债表 / 现金流量表。
 * 简版口径：利润表=主营收入−成本−费用；资产负债表=资产 vs 负债+权益+未分配利润；
 * 现金流量表从资金流水归集。数字与勾稽一律以接口为准，前端只渲染。
 */
import { useId, useState } from 'react'
import { CheckCircle2, AlertTriangle } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import PageHeader from '@/components/shared/PageHeader'
import { cn } from '@/lib/utils'
import { toast } from '@/lib/toast'
import { downloadExport } from '@/lib/exportDownload'
import { useIncomeStatement, useBalanceSheet, useCashFlow } from '@/hooks/useLedger'
import type { ReportRow, BalanceSheetItem } from '@/types/accounting'
import { beijingPeriod } from '@/lib/dateTime'

type Tab = 'income' | 'balance' | 'cashflow'
// 统一走 lib/format 的 amount（会计口径：千分位 + 两位小数、不带 ¥）
const m = amount

const TABS: Array<{ key: Tab; label: string }> = [
  { key: 'income', label: '利润表' },
  { key: 'balance', label: '资产负债表' },
  { key: 'cashflow', label: '现金流量表' },
]

function SimpleReport({ rows, loading, showYtd = false }: { rows: ReportRow[]; loading: boolean; showYtd?: boolean }) {
  if (loading) return <div role="status" className="py-12 text-center text-sm text-muted-foreground">加载中…</div>
  const hasYtd = showYtd && rows.some(r => r.ytdAmount !== undefined)
  return (
    <ReportTable className="w-full text-sm">
      {hasYtd && (
        <thead className="border-b border-border bg-muted/40 text-xs text-muted-foreground">
          <tr>
            <th className="px-4 py-2 text-left font-medium">项目</th>
            <th className="px-4 py-2 text-right font-medium">本月金额</th>
            <th className="px-4 py-2 text-right font-medium">本年累计</th>
          </tr>
        </thead>
      )}
      <tbody>
        {rows.length === 0 ? (
          <tr><td colSpan={hasYtd ? 3 : 2} className="px-4 py-6 text-center text-muted-foreground">暂无数据</td></tr>
        ) : rows.map((r, i) => (
          <tr key={i} className={cn('border-b border-border/40', r.bold && 'bg-muted/20 font-semibold')}>
            <td className="px-4 py-2.5">{r.name}</td>
            <td className="px-4 py-2.5 text-right tabular-nums">{m(r.amount)}</td>
            {hasYtd && <td className="px-4 py-2.5 text-right tabular-nums">{r.ytdAmount !== undefined ? m(r.ytdAmount) : '—'}</td>}
          </tr>
        ))}
      </tbody>
    </ReportTable>
  )
}

function IncomeView({ period }: { period: string }) {
  const { data, isLoading, isFetching, isError, error, refetch } = useIncomeStatement(period)
  return <div className="card-base overflow-hidden p-0">
    {isError && !isFetching
      ? <div role="alert"><QueryErrorState error={error} onRetry={() => void refetch()} title="利润表加载失败" compact /></div>
      : <SimpleReport rows={data?.rows ?? []} loading={isLoading || isFetching} showYtd />}
  </div>
}

function CashFlowView({ period }: { period: string }) {
  const { data, isLoading, isFetching, isError, error, refetch } = useCashFlow(period)
  const cs = data?.cashSummary
  return <div className="space-y-3">
    {cs && !isLoading && !isFetching && !isError && (
      <div className="card-base flex flex-wrap items-center gap-4 p-3 text-sm tabular-nums">
        {cs.matched
          ? <CheckCircle2 className="h-4 w-4 text-success-ink" />
          : <AlertTriangle className="h-4 w-4 text-warning-ink" />}
        <span>期初现金 {m(cs.opening)}</span>
        <span>+ 本期净增 {m(cs.net)}</span>
        <span>= 期末现金 {m(cs.closing)}</span>
        <span className="text-muted-foreground">（总账 1001+1002：{m(cs.ledgerClosing)}）</span>
      </div>
    )}
    <div className="card-base overflow-hidden p-0">
      {isError && !isFetching
        ? <div role="alert"><QueryErrorState error={error} onRetry={() => void refetch()} title="现金流量表加载失败" compact /></div>
        : <SimpleReport rows={data?.rows ?? []} loading={isLoading || isFetching} />}
    </div>
  </div>
}

function BalanceSheetView({ period }: { period: string }) {
  const { data, isLoading, isFetching, isError, error, refetch } = useBalanceSheet(period)
  if (isError && !isFetching) return <div role="alert" className="card-base"><QueryErrorState error={error} onRetry={() => void refetch()} title="资产负债表加载失败" compact /></div>
  if (isLoading || isFetching || !data) return <div role="status" className="card-base p-12 text-center text-sm text-muted-foreground">资产负债表加载中…</div>
  const hasYearStart = data.assets.some(i => i.yearStart !== undefined) || data.liabilities.some(i => i.yearStart !== undefined)
  const side = (title: string, items: BalanceSheetItem[], total: number, totalLabel: string, yearStartTotal?: number) => (
    <div className="card-base overflow-hidden p-0">
      <div className="border-b border-border bg-muted/40 px-4 py-2 text-sm font-medium">{title}</div>
      <ReportTable className="w-full text-sm">
        {hasYearStart && (
          <thead className="border-b border-border bg-muted/20 text-xs text-muted-foreground">
            <tr>
              <th className="px-4 py-1.5 text-left font-medium">项目</th>
              <th className="px-4 py-1.5 text-right font-medium">期末余额</th>
              <th className="px-4 py-1.5 text-right font-medium">年初余额</th>
            </tr>
          </thead>
        )}
        <tbody>
          {items.length === 0 ? (
            <tr><td colSpan={hasYearStart ? 3 : 2} className="px-4 py-3 text-muted-foreground">无</td></tr>
          ) : items.map((it, i) => (
            <tr key={i} className="border-b border-border/40">
              <td className="px-4 py-2.5">{it.code !== '——' && <span className="mr-1 font-mono text-doc-code-muted">{it.code}</span>}{it.name}</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{m(it.amount)}</td>
              {hasYearStart && <td className="px-4 py-2.5 text-right tabular-nums text-muted-foreground">{it.yearStart !== undefined ? m(it.yearStart) : '—'}</td>}
            </tr>
          ))}
          <tr className="bg-muted/20 font-semibold">
            <td className="px-4 py-2.5">{totalLabel}</td>
            <td className="px-4 py-2.5 text-right tabular-nums">{m(total)}</td>
            {hasYearStart && <td className="px-4 py-2.5 text-right tabular-nums text-muted-foreground">{yearStartTotal !== undefined ? m(yearStartTotal) : ''}</td>}
          </tr>
        </tbody>
      </ReportTable>
    </div>
  )
  return (
    <div>
      <div className="mb-3 flex items-center gap-2 text-sm tabular-nums" role={data.balanced ? undefined : 'alert'}>
        {data.balanced
          ? <><CheckCircle2 className="h-4 w-4 text-success-ink" /><span>资产 {m(data.assetTotal)} = 负债+所有者权益 {m(data.liabEquityTotal)}，会计等式成立</span></>
          : <><AlertTriangle className="h-4 w-4 text-warning-ink" /><span className="text-warning-ink">资产 {m(data.assetTotal)} ≠ 负债+权益 {m(data.liabEquityTotal)}</span></>}
      </div>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {side('资产', data.assets, data.assetTotal, '资产合计', data.yearStartAssetTotal)}
        <div className="space-y-4">
          {side('负债', data.liabilities, data.liabTotal, '负债合计')}
          {side('所有者权益', data.equity, data.equityTotal, '所有者权益合计')}
        </div>
      </div>
    </div>
  )
}

export default function ReportsPage() {
  const periodId = useId()
  const [period, setPeriod] = useState(beijingPeriod())
  const [tab, setTab] = useState<Tab>('income')
  const exportType = tab === 'balance' ? 'balance-sheet' : tab === 'cashflow' ? 'cash-flow' : 'income'
  return (
    <div className="space-y-4">
      <PageHeader title="会计报表"
        description="利润表（含本年累计）/ 资产负债表（含年初数）/ 现金流量表（含现金勾稽）。"
        actions={
          <div className="flex items-center gap-2">
            <Button variant="outline" onClick={() => window.print()}>打印</Button>
            <Button variant="outline" onClick={() => downloadExport('/accounting/reports/export', { type: exportType, period }).catch(e => toast.error((e as Error).message))}>导出 Excel</Button>
          </div>
        }
      />


      <FilterCard>
        <ToggleGroup type="single" aria-label="报表类型" value={tab}
          onValueChange={value => {
            const next = TABS.find(item => item.key === value)
            if (next) setTab(next.key)
          }}>
          {TABS.map(item => <ToggleGroupItem key={item.key} value={item.key}>{item.label}</ToggleGroupItem>)}
        </ToggleGroup>
        <label htmlFor={periodId} className="ml-2 text-sm text-muted-foreground">会计期间</label>
        <PeriodPicker id={periodId} value={period} onChange={setPeriod} />
        {tab === 'balance' && <span className="text-xs text-muted-foreground">期末时点</span>}
      </FilterCard>

      <KeepAliveSection active={tab === 'income'}><IncomeView period={period} /></KeepAliveSection>
      <KeepAliveSection active={tab === 'balance'}><BalanceSheetView period={period} /></KeepAliveSection>
      <KeepAliveSection active={tab === 'cashflow'}><CashFlowView period={period} /></KeepAliveSection>
    </div>
  )
}
