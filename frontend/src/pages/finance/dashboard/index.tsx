import { ChartContainer } from '@/components/shared/ChartContainer'
import { chartGrid, chartBarCursor, CHART_TONES, axisTick, CHART_COLORS as PIE_COLORS, wan } from '@/components/dashboard/chartTheme'
import { ChartTooltipContent, ChartLegendContent, ChartValueLegend } from '@/components/shared/ChartPresentation'
import { ResizableTable } from '@/components/shared/ResizableTable'
import { useVisibleQuery } from '@/hooks/useVisibleQuery'
import { useId, useState } from 'react'
import { money } from '@/lib/format'
import { useNavigate } from 'react-router-dom'
import {
  ComposedChart, Bar, Line, XAxis, YAxis, CartesianGrid, Tooltip, Legend,
  PieChart, Pie, Cell, BarChart,
} from 'recharts'
import PageHeader from '@/components/shared/PageHeader'
import { ReportRefresh } from '@/components/shared/ReportRefresh'
import { agingChartRows } from '@/lib/agingChart'
import { SummaryStrip } from '@/components/shared/SummaryStrip'
import { Button } from '@/components/ui/button'
import { DatePicker } from '@/components/shared/DatePicker'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { useWorkspaceStore } from '@/store/workspaceStore'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { getFinanceDashboardApi } from '@/api/finance'
import { getAgingApi } from '@/api/payments'
import type { AgingSide } from '@/api/payments'
import { getMonthDateRange, getRelativeDateRange, isReversedDateRange } from '@/lib/dateRange'
import { downloadExport } from '@/lib/exportDownload'
import { toast } from '@/lib/toast'
import { limitTopSeries } from '@/lib/topSeries'

const pct = (n: number) => `${(n * 100).toFixed(1)}%`

// 账户余额饼图配色：语义色打头，其余用几个协调的固定色轮转。
// 切片数由 limitTopSeries 限到 TOP_SERIES_LIMIT + 1，与本数组长度一致；「其他」项用中性灰，
// 否则它会轮回到第 1 个账户的语义色，读者会误以为是同一个账户（2026-09-19 修复漏改）。
const OTHER_ACCOUNT_COLOR = 'hsl(var(--muted-foreground))'
// 「其他 N 个账户」聚合项的哨兵 ID：真实账户 ID 均为正数（自增主键）
const OTHER_ACCOUNT_ID = -1

/** 占比条：费用构成用，不引图表库，用宽度表达构成 */
function ShareBar({ label, amount, share, tone = 'primary' }: {
  label: string; amount: number; share: number; tone?: 'primary' | 'destructive'
}) {
  const barClass = tone === 'destructive' ? 'bg-destructive/70' : 'bg-primary/70'
  return (
    <div className="space-y-1">
      <div className="flex items-baseline justify-between text-sm">
        <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere] text-foreground">{label}</span>
        <span className="shrink-0 pl-2 tabular-nums text-muted-foreground">{money(amount)} · {pct(share)}</span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-muted">
        <div className={`h-full rounded-full ${barClass}`} style={{ width: `${Math.min(100, share * 100)}%` }} />
      </div>
    </div>
  )
}

/** 敞口概览小卡：总敞口 + 逾期额（红字）+ 笔数 */
function ExposureTile({ title, side, tone }: { title: string; side: AgingSide; tone: 'info' | 'warning' }) {
  const ring = tone === 'warning' ? 'border-warning/30' : 'border-info/30'
  return (
    <div className={`card-base ${ring} p-4`}>
      <div className="flex items-center justify-between">
        <span className="text-sm font-medium text-foreground">{title}</span>
        <SoftStatusLabel label={`${side.totalCount} 笔未清`} tone={tone === 'warning' ? 'warning' : 'info'} />
      </div>
      <p className="mt-1 tabular-nums text-2xl font-bold text-foreground" title={money(side.total)}>{money(side.total)}</p>
      <p className="mt-1 text-xs">
        {side.overdueAmount > 0
          ? <span className="text-destructive-ink tabular-nums">其中逾期 {money(side.overdueAmount)}（{side.overdueCount} 笔）</span>
          : <span className="text-success-ink">暂无逾期</span>}
      </p>
    </div>
  )
}

/** 催收 / 催付 Top 名单 */
function PartyList({ title, parties, emptyText }: {
  title: string; parties: AgingSide['topParties']; emptyText: string
}) {
  return (
    <div className="card-base p-4">
      <h3 className="text-card-title">{title}</h3>
      {parties.length === 0 ? (
        <p className="py-6 text-center text-sm text-muted-foreground">{emptyText}</p>
      ) : (
        <div className="mt-3 overflow-x-auto">
          <ResizableTable columns={[{ key: 'party', title: '往来方', width: 190 }, { key: 'amount', title: '敞口', width: 128, align: 'right' }, { key: 'overdue', title: '逾期', width: 128, align: 'right' }, { key: 'aging', title: '账龄', width: 112, align: 'right' }]} columnStorageKey={`finance-aging-${title}`} minWidth={558}>
            <tbody>
              {parties.map(p => (
                <tr key={p.partyName} className="border-t border-border">
                  <td className="max-w-[10rem] min-w-0 whitespace-normal [overflow-wrap:anywhere] py-1.5" title={p.partyName}>{p.partyName}</td>
                  <td className="py-1.5 text-right tabular-nums">{money(p.amount)}</td>
                  <td className="py-1.5 text-right tabular-nums">
                    {p.overdueAmount > 0
                      ? <span className="font-medium text-destructive-ink">{money(p.overdueAmount)}</span>
                      : <span className="text-muted-foreground">—</span>}
                  </td>
                  <td className="py-1.5 text-right">
                    {p.maxOverdueDays > 0
                      ? <SoftStatusLabel label={`${p.maxOverdueDays}天`} tone={p.maxOverdueDays > 90 ? 'danger' : 'warning'} />
                      : <span className="text-xs text-success-ink">未到期</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </ResizableTable>
        </div>
      )}
    </div>
  )
}

export default function FinanceDashboardPage() {
  const navigate = useNavigate()
  const addTab = useWorkspaceStore(s => s.addTab)
  const { can } = usePermission()
  const canViewAging = can(PERMISSIONS.PAYMENT_VIEW)
  const canViewExpenses = can(PERMISSIONS.FINANCE_EXPENSE_VIEW)
  const [applied, setApplied] = useState(() => getRelativeDateRange(180))
  const [startDate, setStartDate] = useState(applied.startDate)
  const [endDate, setEndDate] = useState(applied.endDate)
  const [rangeVersion, setRangeVersion] = useState(0)
  const rangeErrorId = useId()
  const rangeInvalid = isReversedDateRange(startDate, endDate)

  const { data, isLoading, isError, isFetching, dataUpdatedAt, error, refetch } = useVisibleQuery({
    queryKey: ['finance-dashboard', applied],
    queryFn: () => getFinanceDashboardApi(applied),
    staleTime: 0,
  })
  // 账龄是 as-of 今天、与区间无关；仅在有账款查看权限时拉取（看板路由只要求账户查看权限）
  const agingQuery = useVisibleQuery({
    queryKey: ['finance-dashboard', 'aging'],
    queryFn: () => getAgingApi(6),
    enabled: canViewAging,
    staleTime: 0,
  })
  const aging = canViewAging && !agingQuery.isError ? agingQuery.data : undefined
  const displayedRange = !isError && data?.range ? data.range : applied
  function applyRange(start: string, end: string) {
    if (isReversedDateRange(start, end)) return
    if (start === applied.startDate && end === applied.endDate) {
      void refetch({ cancelRefetch: false })
    } else {
      setApplied({ startDate: start, endDate: end })
    }
  }
  function refresh() {
    void refetch({ cancelRefetch: false })
    if (canViewAging) void agingQuery.refetch({ cancelRefetch: false })
  }

  function openPath(path: string, title: string) {
    addTab({ key: path, title, path })
    navigate(path)
  }

  const monthlyData = (data?.monthly ?? []).map(m => ({
    month: m.month, 收入: m.inAmount, 支出: m.outAmount, 净额: m.netAmount,
  }))
  const agingChart = aging ? agingChartRows(aging.receivable.buckets, aging.payable.buckets) : []
  const hasNegative = data?.accounts.some(account => account.balance < 0)
  const balancesZero = data?.accounts.every(account => account.balance === 0)
  // 账户数量没有上界（开发库 94 个启用账户），而饼图只有 8 色：全量成系列时第 9 个切片开始
  // 颜色重复、图例糊成一团。取余额 Top 8，其余合并为「其他 N 个账户」，占比同样守恒
  //（2026-09-19 修复：本页此前漏了 Top 8 上限，同页其它图表与 ChartWidgets 早已有）
  const accounts = limitTopSeries(data?.accounts ?? [], {
    value: a => Number(a.balance),
    makeRest: (rest, restBalance) => ({
      id: OTHER_ACCOUNT_ID,
      code: '',
      name: `其他 ${rest.length} 个账户`,
      typeName: '',
      balance: restBalance,
      share: rest.reduce((sum, a) => sum + a.share, 0),
    }),
  })

  return (
    <div className="fc-finance-dashboard space-y-4">
      <PageHeader
        title="资金看板"
        description={<span role="status">收支区间 {displayedRange.startDate || '默认起日'} 至 {displayedRange.endDate || '默认截止日'}</span>}
        actions={(
          <>
            <form className="flex flex-wrap items-center gap-2" aria-label="现金流区间"
              onInvalid={event => event.preventDefault()}
              onSubmit={event => {
                event.preventDefault()
                applyRange(startDate, endDate)
              }}>
              {([
                ['近 90 天', () => getRelativeDateRange(90)],
                ['近 180 天', () => getRelativeDateRange(180)],
                ['本月', () => getMonthDateRange()],
              ] as const).map(([label, range]) => (
                <Button key={label} type="button" variant="outline" onClick={() => {
                  const r = range()
                  setStartDate(r.startDate)
                  setEndDate(r.endDate)
                  applyRange(r.startDate, r.endDate)
                  setRangeVersion(version => version + 1)
                }}>{label}</Button>
              ))}
              <div className="flex flex-wrap items-center gap-2" key={rangeVersion}>
                <DatePicker value={startDate} onChange={setStartDate} onEnter={v => applyRange(v, endDate)} max={endDate} aria-label="开始日期" className="h-9 w-36"
                  aria-invalid={rangeInvalid} aria-describedby={rangeInvalid ? rangeErrorId : undefined} />
                <span className="text-muted-foreground">至</span>
                <DatePicker value={endDate} onChange={setEndDate} onEnter={v => applyRange(startDate, v)} min={startDate} aria-label="结束日期" className="h-9 w-36"
                  aria-invalid={rangeInvalid} aria-describedby={rangeInvalid ? rangeErrorId : undefined} />
                <Button type="submit" disabled={rangeInvalid}>查询</Button>
              </div>
              {rangeInvalid && <p id={rangeErrorId} role="alert" className="basis-full text-xs text-destructive-ink">开始日期不能晚于结束日期。</p>}
            </form>
            <ReportRefresh updatedAt={dataUpdatedAt} busy={isFetching || (canViewAging && agingQuery.isFetching)} onRefresh={refresh} />
            <Button variant="outline" onClick={() => openPath('/finance/accounts', '账户管理')}>账户管理</Button>
            {canViewExpenses && <Button variant="outline" onClick={() => openPath('/finance/expenses', '费用报销')}>费用报销</Button>}
          </>
        )}
      />

      {isError && <QueryErrorState error={error} onRetry={() => void refetch()} title="资金数据加载失败" compact />}
      {isLoading && <p role="status" className="py-10 text-center text-sm text-muted-foreground">加载中…</p>}

      {data && !isError && (
        <>
          <SummaryStrip items={[
            { label: '账户余额合计', value: money(data.summary.totalBalance) },
            { label: '区间收入', value: <>
              {money(data.summary.inAmount)}
              <span className="block text-xs font-normal text-muted-foreground">含收款、供应商退款、余额调整入账及内部调入</span>
            </>, tone: 'text-success-ink' },
            { label: '区间支出', value: <>
              {money(data.summary.outAmount)}
              <span className="block text-xs font-normal text-muted-foreground">含付款、费用报销、退货退款、余额调整出账及内部调出</span>
            </>, tone: 'text-destructive-ink' },
            { label: '区间净现金流', value: money(data.summary.netAmount), tone: data.summary.netAmount >= 0 ? 'text-success-ink' : 'text-destructive-ink' },
          ]} />

          {/* 报销待办 */}
          {(data.pending.approveCount > 0 || data.pending.payCount > 0) && (
            <div className="flex flex-wrap items-center gap-3 rounded-lg border border-warning/20 bg-warning/10 px-4 py-3">
              <span className="text-sm font-medium text-foreground">报销待办</span>
              {data.pending.approveCount > 0 && (
                <SoftStatusLabel label={`待审批 ${data.pending.approveCount} 笔 · ${money(data.pending.approveAmount)}`} tone="warning" />
              )}
              {data.pending.payCount > 0 && (
                <SoftStatusLabel label={`待付款 ${data.pending.payCount} 笔 · ${money(data.pending.payAmount)}`} tone="active" />
              )}
              {canViewExpenses && (
                <Button size="sm" variant="outline" className="ml-auto" onClick={() => openPath('/finance/expenses', '费用报销')}>
                  去处理
                </Button>
              )}
            </div>
          )}
        </>
      )}

      {canViewAging && (
        <section className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <h2 className="text-section-title">应收 / 应付账龄</h2>
              {aging && <span className="text-xs text-muted-foreground tabular-nums">截至 {aging.asOf} · 全量未结清敞口</span>}
            </div>
            <Button variant="outline"
              onClick={() => downloadExport('/export/aging').catch(e => toast.error((e as Error).message))}>
              导出账龄 Excel
            </Button>
          </div>
          {agingQuery.isError && <QueryErrorState error={agingQuery.error} onRetry={() => void agingQuery.refetch()} title="账龄数据加载失败" compact />}
          {agingQuery.isLoading && <p role="status" className="text-sm text-muted-foreground">正在加载账龄…</p>}
          {aging && (
            <>
              <div className="grid gap-4 md:grid-cols-2">
                <ExposureTile title="应收账款（待收回）" side={aging.receivable} tone="info" />
                <ExposureTile title="应付账款（待支付）" side={aging.payable} tone="warning" />
              </div>

              {(aging.receivable.totalCount > 0 || aging.payable.totalCount > 0) && (
                <div className="grid gap-4 xl:grid-cols-2">
                  <PartyList title="催收 Top（应收敞口）" parties={aging.receivable.topParties} emptyText="暂无应收敞口" />
                  <PartyList title="催付 Top（应付敞口）" parties={aging.payable.topParties} emptyText="暂无应付敞口" />
                </div>
              )}

              <div className="card-base p-4">
                <h3 className="text-card-title">账龄分布</h3>
                {agingChart.every(d => d.应收 === 0 && d.应付 === 0) ? (
                  <p className="py-8 text-center text-sm text-muted-foreground">当前没有未结清账款</p>
                ) : (
                  <ChartContainer width="100%" height={240}>
                    <BarChart data={agingChart} margin={{ top: 8, right: 12, left: 4, bottom: 4 }}>
                      <CartesianGrid {...chartGrid} />
                      <XAxis axisLine={false} tickLine={false} tickMargin={10} dataKey="label" tick={axisTick} />
                      <YAxis axisLine={false} tickLine={false} tick={axisTick} tickFormatter={wan} width={48} />
                      <Tooltip formatter={(v) => money(Number(v ?? 0))} content={<ChartTooltipContent />} cursor={chartBarCursor} />
                      <Legend content={<ChartLegendContent />} />
                      <Bar maxBarSize={28} dataKey="应收" fill={CHART_TONES.info} radius={[5, 5, 0, 0]} />
                      <Bar maxBarSize={28} dataKey="应付" fill={CHART_TONES.warning} radius={[5, 5, 0, 0]} />
                    </BarChart>
                  </ChartContainer>
                )}
              </div>
            </>
          )}
        </section>
      )}

      {data && !isError && (
        <>
          {/* 月度收支 + 账户余额分布 */}
          <div className="fc-finance-charts grid gap-4 xl:grid-cols-2">
            <div className="card-base p-4">
              <h3 className="text-card-title">月度收支</h3>
              {monthlyData.length === 0 ? (
                <p className="py-8 text-center text-sm text-muted-foreground">该区间内没有资金流水</p>
              ) : (
                <ChartContainer width="100%" height={260}>
                  <ComposedChart data={monthlyData} margin={{ top: 8, right: 12, left: 4, bottom: 4 }}>
                    <CartesianGrid {...chartGrid} />
                    <XAxis axisLine={false} tickLine={false} tickMargin={10} dataKey="month" padding={{ left: 12, right: 24 }} tick={axisTick} />
                    <YAxis axisLine={false} tickLine={false} tick={axisTick} tickFormatter={wan} width={48} />
                    <Tooltip formatter={(v) => money(Number(v ?? 0))} content={<ChartTooltipContent />} cursor={chartBarCursor} />
                    <Legend content={<ChartLegendContent />} />
                    <Bar dataKey="收入" fill={CHART_TONES.success} radius={[5, 5, 0, 0]} maxBarSize={28} />
                    <Bar dataKey="支出" fill={CHART_TONES.destructive} radius={[5, 5, 0, 0]} maxBarSize={28} />
                    <Line type="monotone" dataKey="净额" stroke="hsl(var(--primary))" strokeWidth={2} dot={{ r: 2.5, strokeWidth: 0, fill: 'hsl(var(--primary))' }} activeDot={{ r: 4, strokeWidth: 2, stroke: 'hsl(var(--card))' }} />
                  </ComposedChart>
                </ChartContainer>
              )}
            </div>

            <div className="card-base p-4">
              <h3 className="text-card-title">账户余额分布</h3>
              <p className="text-xs text-muted-foreground">{data.summary.accountCount} 个启用账户</p>
              {accounts.length === 0 ? (
                <p className="py-8 text-center text-sm text-muted-foreground">还没有启用的资金账户</p>
              ) : (
                <div>
                  {hasNegative || balancesZero ? (
                    <p className="mt-3 text-sm text-muted-foreground">
                      {hasNegative ? '含负余额，按金额列示，不计算占比。' : '启用账户余额均为零。'}
                    </p>
                  ) : (
                    <ChartContainer width="100%" height={220}>
                      <PieChart>
                        <Pie
                          data={accounts} dataKey="balance" nameKey="name"
                          cx="50%" cy="50%" innerRadius={64} outerRadius={92} paddingAngle={3} cornerRadius={4}
                        >
                          {accounts.map((a, i) => (
                            <Cell
                              key={a.id}
                              fill={a.id === OTHER_ACCOUNT_ID ? OTHER_ACCOUNT_COLOR : PIE_COLORS[i % PIE_COLORS.length]}
                            />
                          ))}
                        </Pie>
                        <Tooltip formatter={(v, _n, p) => [`${money(Number(v ?? 0))} · ${pct((p?.payload?.share as number) ?? 0)}`, p?.payload?.name as string]} content={<ChartTooltipContent />} />
                      </PieChart>
                    </ChartContainer>
                  )}
                  <ChartValueLegend entries={accounts.map((account, index) => ({
                    key: account.id, label: account.name, value: <span className={account.balance < 0 ? 'text-destructive-ink' : undefined}>{money(account.balance)}</span>,
                    color: account.id === OTHER_ACCOUNT_ID ? OTHER_ACCOUNT_COLOR : PIE_COLORS[index % PIE_COLORS.length],
                  }))} />
                </div>
              )}
            </div>
          </div>

          {/* 费用构成 + 业务类型 */}
          {!data.expenseByCategory.length && !data.byBizType.length ? (
            <p className="rounded-lg border bg-card px-4 py-3 text-sm text-muted-foreground">该区间内没有已付款的报销或按业务类型汇总的流水。</p>
          ) : <div className="grid gap-4 xl:grid-cols-2">
            <div className="card-base p-4">
              <h3 className="text-card-title">费用构成（已付款）</h3>
              <div className="mt-3 space-y-3">
                {data.expenseByCategory.map(c => (
                  <ShareBar key={c.categoryName} label={`${c.categoryName}（${c.claimCount} 单）`} amount={c.amount} share={c.share} tone="destructive" />
                ))}
                {!data.expenseByCategory.length && (
                  <p className="py-6 text-center text-sm text-muted-foreground">该区间内没有已付款的报销</p>
                )}
              </div>
            </div>

            <div className="card-base p-4">
              <h3 className="text-card-title">资金流水按业务类型</h3>
              <div className="mt-3 overflow-x-auto">
                <ResizableTable columns={[{ key: 'type', title: '业务类型', width: 180 }, { key: 'count', title: '笔数', width: 80, align: 'right' }, { key: 'in', title: '收入', width: 128, align: 'right' }, { key: 'out', title: '支出', width: 128, align: 'right' }]} columnStorageKey="finance-dashboard-business-types" minWidth={516}>
                  <tbody>
                    {data.byBizType.map(b => (
                      <tr key={b.bizType} className="border-t border-border">
                        <td className="py-1.5"><SoftStatusLabel label={b.bizTypeName} tone={b.bizType === 4 ? 'warning' : 'info'} /></td>
                        <td className="py-1.5 text-right tabular-nums text-muted-foreground">{b.txCount}</td>
                        <td className="py-1.5 text-right tabular-nums text-success-ink">{b.inAmount > 0 ? money(b.inAmount) : '—'}</td>
                        <td className="py-1.5 text-right tabular-nums text-destructive-ink">{b.outAmount > 0 ? money(b.outAmount) : '—'}</td>
                      </tr>
                    ))}
                    {!data.byBizType.length && (
                      <tr><td colSpan={4} className="py-6 text-center text-muted-foreground">该区间内没有资金流水</td></tr>
                    )}
                  </tbody>
                </ResizableTable>
              </div>
            </div>
          </div>}
        </>
      )}
    </div>
  )
}
