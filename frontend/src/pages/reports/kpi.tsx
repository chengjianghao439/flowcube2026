import { ReportRefresh } from '@/components/shared/ReportRefresh'
import { InlineHelp } from '@/components/shared/CompactDisclosure'
import { ChartContainer } from '@/components/shared/ChartContainer'
import { ChartTooltipContent, ChartLegendContent } from '@/components/shared/ChartPresentation'
import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useReportQuery } from './reportAccess'
import { Wallet, BarChart3, ShoppingCart, HandCoins, ReceiptText } from 'lucide-react'
import {
  ComposedChart, Bar, Line, XAxis, YAxis, CartesianGrid, Tooltip, Legend,
} from 'recharts'
import PageHeader from '@/components/shared/PageHeader'
import { Button } from '@/components/ui/button'
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@/components/ui/select'
import { StatTile } from '@/components/dashboard/StatTile'
import { ReportPanel } from '@/components/shared/ReportPanel'
import { ReportQueryFeedback } from './ReportQueryFeedback'
import { useActiveWorkspaceTab } from '@/hooks/useActiveWorkspaceTab'
import { useWorkspaceStore } from '@/store/workspaceStore'
import { usePermission } from '@/hooks/usePermission'
import { canOpenWorkbenchPath } from '@/lib/workbench'
import { todayYmd } from '@/lib/dateTime'
import DataTable from '@/components/shared/DataTable'
import { getKpiApi, type KpiMetric, type KpiByWarehouseRow } from '@/api/reports'
import { chartGrid, CHART_TONES, axisTick, money, wan } from '@/components/dashboard/chartTheme'
import type { TableColumn } from '@/types'

/**
 * 销售按 sale_date 业务日期，回款按 payment_date；销售净额与成本规则同利润分析，
 * 但利润分析按创建时间筛选，不能直接视为相同期间口径。
 */

/** 生成最近 12 个月的「YYYY-MM」选项（当前月在前） */
function monthOptions(): string[] {
  const [year, month] = todayYmd().slice(0, 7).split('-').map(Number)
  const out: string[] = []
  for (let i = 0; i < 12; i++) {
    const d = new Date(Date.UTC(year, month - 1 - i, 1))
    out.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`)
  }
  return out
}

const METRIC_ICON: Record<string, typeof Wallet> = {
  gmv: Wallet,
  grossProfit: BarChart3,
  orderCount: ShoppingCart,
  received: HandCoins,
  avgOrderValue: ReceiptText,
}

function MetricCard({ metric, isMoney, loading }: { metric: KpiMetric; isMoney: boolean; loading?: boolean }) {
  const pct = metric.changePct
  const pctLabel = pct === null ? undefined : `${pct > 0 ? '+' : ''}${pct}%`
  const value = isMoney ? money(metric.current) : Number(metric.current).toLocaleString('zh-CN')
  return (
    <StatTile
      label={metric.key === 'gmv' ? '销售净额' : metric.label}
      tone={metric.key === 'grossProfit' && metric.current < 0 ? 'danger' : 'primary'}
      accent={metric.key === 'grossProfit' && metric.current < 0}
      value={value}
      icon={METRIC_ICON[metric.key] ?? Wallet}
      trendValue={pctLabel}
      hint={loading ? '…' : `上期 ${isMoney ? money(metric.previous) : Number(metric.previous).toLocaleString('zh-CN')}`}
      loading={loading}
    />
  )
}

export default function KpiPage() {
  const active = useActiveWorkspaceTab()
  const navigate = useNavigate()
  const addTab = useWorkspaceStore(s => s.addTab)
  const { can } = usePermission()
  const options = useMemo(monthOptions, [])
  const [period, setPeriod] = useState(options[0] ?? '')

  function openWarehouseSales(row: KpiByWarehouseRow) {
    const [y, m] = (data?.period || period).split('-').map(Number)
    const lastDay = y && m ? new Date(Date.UTC(y, m, 0)).getUTCDate() : 31
    const startDate = `${data?.period || period}-01`
    const endDate = `${data?.period || period}-${String(lastDay).padStart(2, '0')}`
    const path = `/sale?warehouseId=${row.warehouseId}&warehouseName=${encodeURIComponent(row.warehouseName)}&startDate=${startDate}&endDate=${endDate}`
    if (canOpenWorkbenchPath(path, can) && addTab({ key: path, title: `${row.warehouseName}·销售`, path })) {
      navigate(path)
    }
  }

  const { data, isLoading, isFetching, isError, error, refetch, revoked } = useReportQuery({
    queryKey: ['reports-kpi', period],
    enabled: active,
    queryFn: () => getKpiApi({ period }),
  })

  const trendRows = data?.trend ?? []
  const chartRows = trendRows.map(r => ({ month: r.month, 销售净额: r.gmv, 毛利: r.grossProfit, 回款: r.received }))
  // 成本口径提示（2026-09-27 P2）：这是**经营估算口径**（快照优先，缺快照用当前进价估算），
  // 与凭证侧的**快照记账口径**不是一回事。**两期都要看**——卡片展示"当期 vs 上期 + 环比"，
  // 任一期含估算/缺失都会让环比不再可靠，只提示当期会漏掉"上期有问题"的情形。
  const costBasisNote = (() => {
    const basis = data?.costBasis
    if (!basis) return ''
    const describe = (label: string, b?: { missingCostLineCount?: number; estimatedCostAmount?: number }) => {
      const bits: string[] = []
      if (Number(b?.missingCostLineCount) > 0) bits.push(`${b?.missingCostLineCount} 行无成本按 0 计`)
      if (Number(b?.estimatedCostAmount) > 0) bits.push(`原出库成本中 ${money(b?.estimatedCostAmount)} 按当前进价估算`)
      return bits.length ? `${label}：${bits.join('，')}` : ''
    }
    const notes = [describe('当期', basis.current), describe('上期', basis.previous)].filter(Boolean)
    const head = ' 毛利为经营估算口径（出库时记录的成本优先），不等同会计成本'
    return notes.length ? `${head}；${notes.join('；')}。` : `${head}。`
  })()
  const totalGmv = (data?.byWarehouse ?? []).reduce((sum, row) => sum + row.gmv, 0)

  const warehouseColumns: TableColumn<KpiByWarehouseRow>[] = [
    { key: 'warehouseName', title: '仓库', width: 144, render: v => <span className="font-medium">{String(v)}</span> },
    { key: 'gmv', title: '销售净额', width: 120, align: 'right', render: v => <span className="tabular-nums">{money(Number(v))}</span> },
    { key: 'grossProfit', title: '毛利', width: 120, align: 'right', render: v => <span className={`tabular-nums ${Number(v) < 0 ? 'text-destructive-ink' : 'text-success-ink'}`}>{money(Number(v))}</span> },
    { key: 'orderCount', title: '订单数', width: 100, align: 'right', render: v => <span className="tabular-nums">{Number(v).toLocaleString('zh-CN')}</span> },
    { key: 'avgOrderValue', title: '平均客单', width: 120, align: 'right', render: v => <span className="tabular-nums">{money(Number(v))}</span> },
    { key: 'share', title: '销售净额占比', width: 140, align: 'right', render: (_, r) => <span className="tabular-nums text-muted-foreground">{(totalGmv > 0 ? (r.gmv / totalGmv) * 100 : 0).toFixed(1)}%</span> },
    { key: 'actions', title: '销售单', width: 170, render: (_, r) => canOpenWorkbenchPath('/sale', can) && <Button size="sm" variant="outline" onClick={() => openWarehouseSales(r)}>按创建日查看销售单</Button> },
  ]

  return (
    <div className="space-y-4">
      <PageHeader
        title="经营 KPI"
        description={<>销售按业务日期统计，部分发货按实发计。<InlineHelp label="统计口径">净额已扣整单折扣、有效退货和直接关联的有效销项税。回款按收款明细日期统计，含退款等负向记录。受限仓库账号仅统计可归属且有权查看的销售单回款。分仓以订单头仓库归属，环比遇负值上期按其绝对值计算。</InlineHelp>{costBasisNote}</>}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <span className="desktop-page-meta tabular-nums">与 {data?.prevPeriod ? '上期(' + data.prevPeriod + ')' : '上期'} 环比</span>
            <Select value={period} onValueChange={setPeriod}>
              <SelectTrigger aria-label="统计月份" className="h-9 w-36">
                <SelectValue placeholder="选择月份" />
              </SelectTrigger>
              <SelectContent>
                {options.map((m) => <SelectItem key={m} value={m}>{m}</SelectItem>)}
              </SelectContent>
            </Select>
            <ReportRefresh busy={isFetching} disabled={revoked} onRefresh={() => void refetch()} />
          </div>
        }
      />

      <ReportQueryFeedback title="经营 KPI" hasData={!!data} isError={isError} isFetching={isFetching} error={error} onRetry={() => void refetch()} />
      {(!isError || !!data) && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 md:grid-cols-5">
          {(data?.metrics ?? Array.from({ length: 5 }, (_, i) => ({
            key: ['gmv', 'grossProfit', 'orderCount', 'received', 'avgOrderValue'][i],
            label: ['销售净额', '毛利', '订单数', '回款', '平均客单'][i],
            current: 0, previous: 0, changePct: null,
          }))).map((m) => (
            <MetricCard key={m.key} metric={m} isMoney={['gmv', 'grossProfit', 'received', 'avgOrderValue'].includes(m.key)} loading={!data} />
          ))}
        </div>
      )}

      {isLoading && <div role="status" aria-label="加载中" className="flex h-32 items-center justify-center"><div className="h-8 w-8 motion-safe:animate-spin rounded-full border-2 border-primary border-t-transparent" /></div>}

      {!!data && (
        <>
          <ReportPanel
            title="近 12 个月经营趋势"
            description="销售净额 / 毛利折线 + 回款柱状，口径与上方卡片一致"
            empty={chartRows.length === 0}
            emptyTitle="暂无趋势数据"
            emptyDescription="当前期间范围内没有销售或回款记录"
          >
            <div className="h-80">
              <ChartContainer width="100%" height="100%">
                <ComposedChart data={chartRows} margin={{ top: 8, right: 12, left: 4, bottom: 4 }}>
                  <CartesianGrid {...chartGrid} />
                  <XAxis axisLine={false} tickLine={false} tickMargin={10} dataKey="month" padding={{ left: 12, right: 24 }} tick={axisTick} />
                  <YAxis axisLine={false} tickLine={false} tick={axisTick} width={48} tickFormatter={wan} />
                  <Tooltip formatter={(v) => money(Number(v ?? 0))} content={<ChartTooltipContent />} cursor={{ stroke: 'hsl(var(--border))' }} />
                  <Legend content={<ChartLegendContent />} />
                  <Bar dataKey="回款" fill={CHART_TONES.success} radius={[5, 5, 0, 0]} maxBarSize={24} />
                  <Line type="monotone" dataKey="销售净额" stroke="hsl(var(--primary))" strokeWidth={2} dot={{ r: 2.5, strokeWidth: 0, fill: 'hsl(var(--primary))' }} activeDot={{ r: 4, strokeWidth: 2, stroke: 'hsl(var(--card))' }} />
                  <Line type="monotone" dataKey="毛利" stroke={CHART_TONES.warning} strokeWidth={2} dot={{ r: 2.5, strokeWidth: 0, fill: CHART_TONES.warning }} activeDot={{ r: 4, strokeWidth: 2, stroke: 'hsl(var(--card))' }} />
                </ComposedChart>
              </ChartContainer>
            </div>
          </ReportPanel>

          <ReportPanel
            title="当月分仓表现"
            description={`${data?.period ?? ''} 各仓库销售净额 / 毛利 / 订单数 / 客单。销售单列表按创建日期筛选，可含未发货订单，与本表统计范围不同。`}
            empty={!data?.byWarehouse?.length}
            emptyTitle="该月暂无分仓数据"
            emptyDescription="当前期间内没有已出库销售单"
          >
            <DataTable
              columns={warehouseColumns}
              data={data?.byWarehouse ?? []}
              isFetching={isFetching}
              rowKey="warehouseId"
              emptyText="暂无分仓数据"
              onRowDoubleClick={canOpenWorkbenchPath('/sale', can) ? openWarehouseSales : undefined}
            />
          </ReportPanel>
        </>
      )}
    </div>
  )
}
