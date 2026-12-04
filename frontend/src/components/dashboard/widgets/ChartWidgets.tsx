import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { ChartContainer } from '@/components/shared/ChartContainer'
import { ChartTooltipContent, ChartLegendContent } from '@/components/shared/ChartPresentation'
import { useState } from 'react'
import { WrappedCategoryTick } from './WrappedCategoryTick'
import { categoryChartHeight } from './chartLabelLayout'
import { formatDisplayDate } from '@/lib/dateTime'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import {
  AreaChart, Area, BarChart, Bar, ComposedChart, Line,
  Cell, XAxis, YAxis, CartesianGrid, Tooltip, Legend,
} from 'recharts'
import {
  Activity, BarChart3, Warehouse, TrendingUp, ShoppingBag, CalendarClock, Coins,
  PieChart as PieChartIcon,
} from 'lucide-react'
import { ChartWidgetShell } from '../WidgetShell'
import { chartGrid, chartBarCursor, CHART_TONES, axisTick, CHART_COLORS, money, wan, EMPTY_HINT } from '../chartTheme'
import { limitTopSeries } from '@/lib/topSeries'
import {
  useTrend, useTopStock, useInventoryStats, useSaleStats, usePurchaseStats,
  useAging, useFinanceDashboard,
} from '@/hooks/useDashboard'

// —— 出入库趋势（dashboard.view）——
export function ChartIoTrend() {
  const { data, isLoading, error, refetch } = useTrend(7)
  const rows = (data ?? []).map(d => ({ date: formatDisplayDate(d.date).slice(5), 入库: d.inbound, 出库: d.outbound }))
  return (
    <ChartWidgetShell loading={isLoading} error={error} onRetry={() => void refetch()} title="近 7 天出入库趋势" icon={Activity} tone="info">
      {rows.length === 0 ? <p className={EMPTY_HINT}>暂无出入库流水</p> : (
        <ChartContainer width="100%" height="100%">
          <AreaChart data={rows} margin={{ top: 8, right: 12, left: 0, bottom: 4 }}>
            <defs>
              <linearGradient id="dash-grad-in" x1="0" y1="0" x2="0" y2="1">
                <stop offset="5%" stopColor={CHART_TONES.success} stopOpacity={0.16} />
                <stop offset="95%" stopColor={CHART_TONES.success} stopOpacity={0} />
              </linearGradient>
              <linearGradient id="dash-grad-out" x1="0" y1="0" x2="0" y2="1">
                <stop offset="5%" stopColor={CHART_TONES.destructive} stopOpacity={0.12} />
                <stop offset="95%" stopColor={CHART_TONES.destructive} stopOpacity={0} />
              </linearGradient>
            </defs>
            <CartesianGrid {...chartGrid} />
            <XAxis axisLine={false} tickLine={false} dataKey="date" padding={{ left: 12, right: 24 }} tick={axisTick} />
            <YAxis axisLine={false} tickLine={false} tick={axisTick} width={36} />
            <Tooltip content={<ChartTooltipContent />} cursor={{ stroke: 'hsl(var(--border))' }} />
            <Legend content={<ChartLegendContent />} />
            <Area isAnimationActive={false} type="monotone" dataKey="入库" stroke={CHART_TONES.success} strokeWidth={2} fill="url(#dash-grad-in)" />
            <Area isAnimationActive={false} type="monotone" dataKey="出库" stroke={CHART_TONES.destructive} strokeWidth={2} fill="url(#dash-grad-out)" />
          </AreaChart>
        </ChartContainer>
      )}
    </ChartWidgetShell>
  )
}

// —— 库存价值 Top 10（dashboard.view）——
export function ChartTopStock() {
  const { data, isLoading, error, refetch } = useTopStock()
  const rows = (data ?? []).slice(0, 10).map(d => ({
    name: d.name, fullName: d.name,
    价值: d.value,
  }))
  return (
    <ChartWidgetShell loading={isLoading} error={error} onRetry={() => void refetch()} title="库存价值 Top 10" icon={BarChart3} tone="primary" scrollBody>
      {rows.length === 0 ? <p className={EMPTY_HINT}>暂无库存数据</p> : (
        <div style={{ height: categoryChartHeight(rows.map(row => row.name)) }}><ChartContainer width="100%" height="100%">
          <BarChart data={rows} layout="vertical" margin={{ top: 4, right: 12, left: 0, bottom: 4 }}>
            <CartesianGrid {...chartGrid} vertical horizontal={false} />
            <XAxis axisLine={false} tickLine={false} type="number" tick={axisTick} tickFormatter={wan} />
            <YAxis axisLine={false} tickLine={false} type="category" dataKey="name" tick={<WrappedCategoryTick />} width={112} interval={0} />
            <Tooltip labelFormatter={(label, payload) => payload?.[0]?.payload?.fullName || label} formatter={(v) => [money(Number(v ?? 0)), '库存价值']} content={<ChartTooltipContent />} cursor={chartBarCursor} />
            <Bar isAnimationActive={false} dataKey="价值" fill="hsl(var(--primary))" radius={[0, 5, 5, 0]} maxBarSize={24} />
          </BarChart>
        </ChartContainer></div>
      )}
    </ChartWidgetShell>
  )
}

// —— 各仓库存分布（report.view）——
export function ChartWarehouseStock() {
  const { data, isLoading, error, refetch } = useInventoryStats()
  // 仓库数量没有上限（开发/演练库 253 个仓库），全量成系列时图例与坐标轴直接糊成一团。
  // 按价值取 Top 8，其余合并为「其他 N 个仓」，与「库存价值 Top 10」同一口径
  //（2026-09-17 验收 ISSUE-010）。
  const rows = limitTopSeries(
    (data?.byWarehouse ?? []).map(w => ({ name: w.warehouseName, 价值: w.totalValue })),
    {
      value: w => w.价值,
      makeRest: (rest, restValue) => ({ name: `其他 ${rest.length} 个仓`, 价值: restValue }),
    },
  )
  return (
    <ChartWidgetShell loading={isLoading} error={error} onRetry={() => void refetch()} title="各仓库存价值分布" icon={Warehouse} tone="info" scrollBody>
      {rows.length === 0 ? <p className={EMPTY_HINT}>暂无仓库库存数据</p> : (
        <div style={{ height: categoryChartHeight(rows.map(row => row.name)) }}><ChartContainer width="100%" height="100%">
          <BarChart data={rows} layout="vertical" margin={{ top: 4, right: 16, left: 4, bottom: 4 }}>
            <CartesianGrid {...chartGrid} vertical horizontal={false} />
            <XAxis axisLine={false} tickLine={false} type="number" tick={axisTick} tickFormatter={wan} />
            <YAxis axisLine={false} tickLine={false} type="category" dataKey="name" tick={<WrappedCategoryTick />} width={112} interval={0} />
            <Tooltip formatter={(v) => [money(Number(v ?? 0)), '库存价值']} content={<ChartTooltipContent />} cursor={chartBarCursor} />
            <Bar isAnimationActive={false} dataKey="价值" fill={CHART_TONES.info} radius={[0, 5, 5, 0]} maxBarSize={22} />
          </BarChart>
        </ChartContainer></div>
      )}
    </ChartWidgetShell>
  )
}

// —— 月度销售趋势（report.view）——
export function ChartSaleTrend() {
  const { data, isLoading, error, refetch } = useSaleStats()
  const [metric, setMetric] = useState<'totalAmount' | 'shippedAmount' | 'orderCount'>('totalAmount')
  const choices = [{key:'totalAmount',label:'订单金额'}, {key:'shippedAmount',label:'已出库订单金额'}, {key:'orderCount',label:'订单数'}] as const
  const count = metric === 'orderCount'
  const label = choices.find(c=>c.key===metric)!.label
  return <ChartWidgetShell loading={isLoading} error={error} onRetry={() => void refetch()} title="月度销售趋势" icon={TrendingUp} bodyClassName="flex flex-col" action={
    <Select value={metric} onValueChange={value => setMetric(value as typeof metric)}>
      <SelectTrigger aria-label="销售趋势指标" className="h-9 w-auto max-w-full px-2 text-xs"><SelectValue /></SelectTrigger>
      <SelectContent align="end">{choices.map(choice => <SelectItem key={choice.key} value={choice.key}>{choice.label}</SelectItem>)}</SelectContent>
    </Select>
  }>
    <p className="mb-2 text-xs text-muted-foreground">按订单创建月份归集 · {count ? '单位：单' : '单位：元，沿用报表订单金额'}{metric === 'shippedAmount' && ' · 仅统计已出库状态订单'}</p>
    {error ? <QueryErrorState error={error} onRetry={()=>void refetch()} compact/> : isLoading ? <div className="h-40 rounded bg-muted motion-safe:animate-pulse"/> : !data?.byMonth.length ? <p className={EMPTY_HINT}>该区间内暂无销售</p> : <div className="min-h-0 flex-1"><ChartContainer width="100%" height="100%">
      <BarChart data={data.byMonth} margin={{top:12,right:12,left:0,bottom:4}}>
        <CartesianGrid {...chartGrid}/>
        <XAxis axisLine={false} tickLine={false} dataKey="month" padding={{ left: 12, right: 24 }} tick={axisTick} tickMargin={10}/><YAxis axisLine={false} tickLine={false} tick={axisTick} width={52} allowDecimals={!count} tickFormatter={count ? v=>String(v) : wan}/>
        <Tooltip formatter={v=>[count ? `${Number(v)} 单` : money(Number(v)),label]} content={<ChartTooltipContent />} cursor={chartBarCursor} />
        <Bar isAnimationActive={false} dataKey={metric} name={label} fill="hsl(var(--primary))" radius={[5,5,0,0]} maxBarSize={32}/>
      </BarChart>
    </ChartContainer></div>}
  </ChartWidgetShell>
}

// —— 月度采购趋势（report.view）——
export function ChartPurchaseTrend() {
  const { data, isLoading, error, refetch } = usePurchaseStats()
  const rows = (data?.byMonth ?? []).map(m => ({ month: m.month, 采购额: m.totalAmount, 已收货: m.receivedAmount }))
  return (
    <ChartWidgetShell loading={isLoading} error={error} onRetry={() => void refetch()} title="月度采购趋势" icon={ShoppingBag} tone="warning">
      {rows.length === 0 ? <p className={EMPTY_HINT}>该区间内暂无采购</p> : (
        <ChartContainer width="100%" height="100%">
          <ComposedChart data={rows} margin={{ top: 8, right: 12, left: 4, bottom: 4 }}>
            <CartesianGrid {...chartGrid} />
            <XAxis axisLine={false} tickLine={false} dataKey="month" padding={{ left: 12, right: 24 }} tick={axisTick} />
            <YAxis axisLine={false} tickLine={false} tick={axisTick} width={44} tickFormatter={wan} />
            <Tooltip formatter={(v) => money(Number(v ?? 0))} content={<ChartTooltipContent />} cursor={chartBarCursor} />
            <Legend content={<ChartLegendContent />} />
            <Bar isAnimationActive={false} dataKey="采购额" fill={CHART_TONES.warning} radius={[5, 5, 0, 0]} maxBarSize={28} />
            <Line isAnimationActive={false} type="monotone" dataKey="已收货" stroke="hsl(var(--primary))" strokeWidth={2} dot={{ r: 2.5, strokeWidth: 0, fill: 'hsl(var(--primary))' }} activeDot={{ r: 4, strokeWidth: 2, stroke: 'hsl(var(--card))' }} />
          </ComposedChart>
        </ChartContainer>
      )}
    </ChartWidgetShell>
  )
}

// —— 应收 / 应付账龄分布（payment.view）——
const BUCKET_SHORT: Record<string, string> = { current: '未到期', d1_30: '1–30', d31_60: '31–60', d61_90: '61–90', d90p: '90天+' }
export function ChartAging() {
  const { data, isLoading, error, refetch } = useAging()
  const rows = data
    ? data.receivable.buckets.map((b, i) => ({
      label: BUCKET_SHORT[b.key] ?? b.label,
      应收: b.amount,
      应付: data.payable.buckets[i]?.amount ?? 0,
    }))
    : []
  const empty = rows.every(r => r.应收 === 0 && r.应付 === 0)
  return (
    <ChartWidgetShell loading={isLoading} error={error} onRetry={() => void refetch()} title="应收 / 应付账龄" icon={CalendarClock} tone="info">
      {empty ? <p className={EMPTY_HINT}>当前没有未结清账款</p> : (
        <ChartContainer width="100%" height="100%">
          <BarChart data={rows} margin={{ top: 8, right: 12, left: 4, bottom: 4 }}>
            <CartesianGrid {...chartGrid} />
            <XAxis axisLine={false} tickLine={false} dataKey="label" tick={axisTick} />
            <YAxis axisLine={false} tickLine={false} tick={axisTick} width={44} tickFormatter={wan} />
            <Tooltip formatter={(v) => money(Number(v ?? 0))} content={<ChartTooltipContent />} cursor={chartBarCursor} />
            <Legend content={<ChartLegendContent />} />
            <Bar isAnimationActive={false} dataKey="应收" fill={CHART_TONES.info} radius={[5, 5, 0, 0]} maxBarSize={24} />
            <Bar isAnimationActive={false} dataKey="应付" fill={CHART_TONES.warning} radius={[5, 5, 0, 0]} maxBarSize={24} />
          </BarChart>
        </ChartContainer>
      )}
    </ChartWidgetShell>
  )
}

// —— 月度现金流（finance.account.view）——
export function ChartCashflow() {
  const { data, isLoading, error, refetch } = useFinanceDashboard()
  const rows = (data?.monthly ?? []).map(m => ({ month: m.month, 收入: m.inAmount, 支出: m.outAmount, 净额: m.netAmount }))
  return (
    <ChartWidgetShell loading={isLoading} error={error} onRetry={() => void refetch()} title="月度现金流" icon={Coins} tone="primary">
      {rows.length === 0 ? <p className={EMPTY_HINT}>该区间内没有资金流水</p> : (
        <ChartContainer width="100%" height="100%">
          <ComposedChart data={rows} margin={{ top: 8, right: 12, left: 4, bottom: 4 }}>
            <CartesianGrid {...chartGrid} />
            <XAxis axisLine={false} tickLine={false} dataKey="month" padding={{ left: 12, right: 24 }} tick={axisTick} />
            <YAxis axisLine={false} tickLine={false} tick={axisTick} width={44} tickFormatter={wan} />
            <Tooltip formatter={(v) => money(Number(v ?? 0))} content={<ChartTooltipContent />} cursor={chartBarCursor} />
            <Legend content={<ChartLegendContent />} />
            <Bar isAnimationActive={false} dataKey="收入" fill={CHART_TONES.success} radius={[5, 5, 0, 0]} maxBarSize={24} />
            <Bar isAnimationActive={false} dataKey="支出" fill={CHART_TONES.destructive} radius={[5, 5, 0, 0]} maxBarSize={24} />
            <Line isAnimationActive={false} type="monotone" dataKey="净额" stroke="hsl(var(--primary))" strokeWidth={2} dot={{ r: 2.5, strokeWidth: 0, fill: 'hsl(var(--primary))' }} activeDot={{ r: 4, strokeWidth: 2, stroke: 'hsl(var(--card))' }} />
          </ComposedChart>
        </ChartContainer>
      )}
    </ChartWidgetShell>
  )
}

// —— 账户余额分布（finance.account.view）——
export function ChartAccountBalance() {
  const { data, isLoading, error, refetch } = useFinanceDashboard()
  // 同上：账户数量无上界（开发库 94 个），取余额 Top 8 + 「其他」（ISSUE-010）
  const accounts = limitTopSeries(
    (data?.accounts ?? []).map(a => ({ id: a.id, name: a.name, balance: Number(a.balance) })),
    {
      value: a => a.balance,
      makeRest: (rest, restBalance) => ({ id: -1, name: `其他 ${rest.length} 个账户`, balance: restBalance }),
    },
  )
  return (
    <ChartWidgetShell loading={isLoading} error={error} onRetry={() => void refetch()}
      title="账户余额分布" icon={PieChartIcon} tone="primary" scrollBody
      action={data ? <span className="text-xs tabular-nums text-muted-foreground">合计 {money(data.summary.totalBalance)}</span> : undefined}
    >
      {accounts.length === 0 ? <p className={EMPTY_HINT}>还没有启用的资金账户</p> : (
        <div style={{ height: categoryChartHeight(accounts.map(account => account.name)) }}><ChartContainer width="100%" height="100%">
          <BarChart data={accounts} layout="vertical" margin={{ top: 4, right: 16, left: 0, bottom: 4 }}>
            <CartesianGrid {...chartGrid} vertical horizontal={false} />
            <XAxis type="number" tick={axisTick} tickFormatter={wan} axisLine={false} tickLine={false} />
            <YAxis type="category" dataKey="name" width={112} interval={0} tick={<WrappedCategoryTick />} axisLine={false} tickLine={false} />
            <Tooltip formatter={v => [money(Number(v ?? 0)), '账户余额']} content={<ChartTooltipContent />} cursor={chartBarCursor} />
            <Bar dataKey="balance" maxBarSize={24} radius={[0, 5, 5, 0]} isAnimationActive={false}>
              {accounts.map((account, i) => <Cell key={account.id} fill={account.id === -1 ? 'hsl(var(--muted-foreground))' : CHART_COLORS[i % CHART_COLORS.length]} />)}
            </Bar>
          </BarChart>
        </ChartContainer></div>
      )}
    </ChartWidgetShell>
  )
}
