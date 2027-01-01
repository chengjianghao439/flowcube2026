import { ReportRefresh } from '@/components/shared/ReportRefresh'
/**
 * 批次效率报表
 * 路由：/reports/wave-performance
 */
import { progressPercent } from '@/lib/progressPercent'
import { useState } from 'react'
import { Layers, CheckCircle2, Clock4, Boxes, PackageOpen } from 'lucide-react'
import { getWavePerformanceApi } from '@/api/reports'
import PageHeader from '@/components/shared/PageHeader'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { DateRangeQueryBar } from '@/components/shared/DateRangeQueryBar'
import { AppliedDateRange } from '@/components/shared/AppliedDateRange'
import { EmptyState } from '@/components/shared/EmptyState'
import { ApiClientError } from '@/api/client'
import { ReportPanel } from '@/components/shared/ReportPanel'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import type { StatusTone } from '@/lib/statusTone'
import { getMonthDateRange, getRelativeDateRange } from '@/lib/dateRange'
import { usePollingReport } from '@/hooks/usePollingReport'
import { beijingYmd, formatDisplayDateTime, shiftYmd } from '@/lib/dateTime'
import type { WaveStats } from '@/api/reports'
import DataTable from '@/components/shared/DataTable'
import ListSummary from '@/components/shared/ListSummary'
import type { TableColumn } from '@/types'
import { StatTile } from '@/components/dashboard/StatTile'
import { ReportMeter } from '@/components/shared/ReportMeter'

/** 与 pages/picking-waves 的批次状态取色保持一致 */
const STATUS_TONE: Record<number, StatusTone> = {
  1: 'draft', 2: 'active', 3: 'active', 4: 'success', 5: 'danger',
}

function fmtDuration(min: number | null): string {
  if (min == null) return '—'
  if (min < 60) return `${min} 分钟`
  return `${Math.floor(min / 60)}h ${min % 60}m`
}

function EfficiencyBar({ value, max, label }: { value: number; max: number; label: string }) {
  return (
    <div className="flex items-center gap-2">
      <ReportMeter value={value} max={max} label={label} valueText={`${value.toFixed(1)} 件/分`} />
      <span className="text-xs tabular-nums text-foreground w-20 text-right shrink-0">
        {value.toFixed(1)} 件/分
      </span>
    </div>
  )
}

export default function WavePerformancePage() {
  const recent7d = getRelativeDateRange(7)
  const recent30d = getRelativeDateRange(30)
  const monthRange = getMonthDateRange()
  const [startDate, setStartDate] = useState(recent7d.startDate)
  const [endDate, setEndDate]     = useState(recent7d.endDate)
  const [applied, setApplied]     = useState<{ startDate: string; endDate: string }>(recent7d)
  const [sortField, setSortField] = useState<string>('createdAt')
  const [sortAsc, setSortAsc]     = useState(false)

  const wavePerformanceQ = usePollingReport({
    queryKey: ['wave-performance', applied],
    queryFn:  () => getWavePerformanceApi(applied),
    intervalMs: 60_000,
  })

  const { data: report, isLoading, isFetching, isError, error, dataUpdatedAt, refetch } = wavePerformanceQ
  const data = isError ? undefined : report
  const hasDetailRange = Boolean(applied.startDate || applied.endDate)
  // 汇总查询的起点为北京时间数据库 CURDATE() 往前 30 天，明细请求使用独立的日期条件。
  const summaryStart = data && dataUpdatedAt ? shiftYmd(beijingYmd(new Date(dataUpdatedAt)), -30) : undefined

  const apply = () => setApplied({ startDate, endDate })
  const reset = () => {
    setStartDate(recent7d.startDate)
    setEndDate(recent7d.endDate)
    setApplied(recent7d)
  }
  const presetItems = [
    { label: '近 7 天', ...recent7d },
    { label: '近 30 天', ...recent30d },
    { label: '本月', ...monthRange },
  ]

  function toggleSort(field: string) {
    if (sortField === field) setSortAsc(a => !a)
    else { setSortField(field); setSortAsc(false) }
  }

  const waves: WaveStats[] = (data?.waves ?? []).slice().sort((a, b) => {
    const va = (a as unknown as Record<string, unknown>)[sortField]
    const vb = (b as unknown as Record<string, unknown>)[sortField]
    if (va == null && vb == null) return 0
    if (va == null) return sortAsc ? -1 : 1
    if (vb == null) return sortAsc ? 1 : -1
    const res = va < vb ? -1 : va > vb ? 1 : 0
    return sortAsc ? res : -res
  })

  const maxEfficiency = Math.max(...waves.map(w => w.efficiency ?? 0), 0.01)

  const cols: TableColumn<WaveStats>[] = [
    {
      key: 'waveNo', title: '批次号', width: 180,
      render: (_, w) => (
        <div>
          <p className="text-doc-code-strong">{w.waveNo}</p>
          <p className="text-helper tabular-nums">{formatDisplayDateTime(w.createdAt)}</p>
        </div>
      ),
    },
    {
      key: 'statusName', title: '状态', width: 100,
      render: (_, w) => <SoftStatusLabel label={w.statusName} tone={STATUS_TONE[w.status] ?? 'draft'} />,
    },
    { key: 'operatorName', title: '操作员', width: 110 },
    { key: 'taskCount', title: '任务数', width: 90, align: 'right', sortable: true, render: v => <span className="tabular-nums">{String(v ?? 0)}</span> },
    {
      key: 'skuCount', title: 'SKU', width: 90, align: 'right', sortable: true,
      render: v => <span className="tabular-nums"><span className="font-semibold text-foreground">{String(v)}</span><span className="ml-1 text-xs text-muted-foreground">种</span></span>,
    },
    {
      key: 'totalPickedQty', title: '拣货量', width: 100, align: 'right', sortable: true,
      render: v => <span className="tabular-nums"><span className="font-semibold text-primary">{Number(v).toFixed(0)}</span><span className="ml-1 text-xs text-muted-foreground">件</span></span>,
    },
    {
      key: 'durationMinutes', title: '时长', width: 100, align: 'right', sortable: true,
      render: v => <span className="tabular-nums">{fmtDuration(v as number | null)}</span>,
    },
    {
      key: 'efficiency', title: '拣货效率', width: 160,
      render: (v, row) => v != null
        ? <EfficiencyBar value={v as number} max={maxEfficiency} label={`${row.waveNo} 拣货效率`} />
        : <span className="text-xs text-muted-foreground">—</span>,
    },
  ]

  return (
    <div className="space-y-4">
      <PageHeader
        title="批次效率"
        description="汇总展示最近 30 天，明细按批次创建日期筛选。"
        actions={<ReportRefresh updatedAt={dataUpdatedAt} busy={isFetching}
          disabled={!wavePerformanceQ.isActiveTab || (error instanceof ApiClientError && error.status === 403)}
          onRefresh={() => void refetch()} />}
      />

      {error instanceof ApiClientError && error.status === 403 ? (
        <EmptyState variant="no-permission" description="当前账号无权查看批次效率。" />
      ) : isError && (
        <QueryErrorState
          error={error}
          onRetry={() => void refetch()}
          title="批次效率加载失败"
          description="当前批次效率数据暂时无法加载，请点击重试或稍后再试"
          compact
        />
      )}

      <DateRangeQueryBar
        label="创建日期"
        startDate={startDate}
        endDate={endDate}
        onStartDateChange={setStartDate}
        onEndDateChange={setEndDate}
        onApply={apply}
        onReset={reset}
        presets={presetItems}
        onPresetSelect={(preset) => {
          setStartDate(preset.startDate)
          setEndDate(preset.endDate)
          setApplied({ startDate: preset.startDate, endDate: preset.endDate })
        }}
      />

      {summaryStart && <AppliedDateRange label="汇总范围" startDate={summaryStart} />}
      {/* 汇总卡片 */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 md:grid-cols-5">
        <StatTile icon={Layers} label="总批次数" value={data?.summary.totalWaves ?? '—'} />
        <StatTile
          icon={CheckCircle2}
          label="已完成批次"
          value={data?.summary.completedWaves ?? '—'}
          hint={data ? `完成率 ${progressPercent(data.summary.completedWaves, data.summary.totalWaves)}%` : undefined}
          tone="success"
        />
        <StatTile
          icon={Clock4}
          label="平均拣货时长"
          value={data?.summary.avgDurationMinutes != null ? fmtDuration(Math.round(data.summary.avgDurationMinutes)) : '—'}
          hint="批次平均完成时间"
        />
        <StatTile icon={Boxes} label="平均 SKU 数" value={data?.summary.avgSkuCount ?? '—'} hint="每批次平均种类" />
        <StatTile icon={PackageOpen} label="累计拣货量" value={data?.summary.totalPickedQty.toFixed(0) ?? '—'} hint="件" />
      </div>

      {/* 批次明细表 */}
      <AppliedDateRange label="明细创建日期" startDate={applied.startDate} endDate={applied.endDate}
        onClear={() => {
          setStartDate('')
          setEndDate('')
          setApplied({ startDate: '', endDate: '' })
        }} />
      {!isError && <ReportPanel
        title="批次明细"
        description="点击列标题排序，查看每个批次的任务数、SKU 与效率。"
        helper="当前列表支持按任务数、SKU、拣货量和时长排序"
        empty={!isLoading && !isError && waves.length === 0}
        emptyTitle={hasDetailRange ? '没有符合日期条件的批次' : '暂无批次数据'}
        emptyDescription={hasDetailRange ? '可调整明细创建日期，或清除日期限制。' : '当前可查看的仓库还没有批次记录。'}
      >
        {isLoading ? (
          <div role="status" aria-label="加载中" className="flex h-40 items-center justify-center">
            <div className="h-6 w-6 motion-safe:animate-spin rounded-full border-2 border-primary border-t-transparent" />
          </div>
        ) : (
          <DataTable
            columns={cols}
            data={waves}
            isFetching={isFetching}
            rowKey="id"
            emptyText="暂无批次数据"
            sortKey={sortField}
            sortDirection={sortAsc ? 'asc' : 'desc'}
            onSortChange={toggleSort}
          />
        )}
      </ReportPanel>}
      {data && !isLoading && !isError && <ListSummary total={waves.length} unit="个" />}
    </div>
  )
}
