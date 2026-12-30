import { getCoverageApi } from '@/api/stockcheck'
import { CHART_TONES } from '@/components/dashboard/chartTheme'
import DataTable from '@/components/shared/DataTable'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { ReportMeter } from '@/components/shared/ReportMeter'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { useVisibleQuery } from '@/hooks/useVisibleQuery'
import type { TableColumn } from '@/types'
import type { CoverageRow } from '@/types/stockcheck'
import { ABC_TONE } from '../abc.model'

function CoverageRate({ row }: { row: CoverageRow }) {
  if (row.enabled === false) return <SoftStatusLabel label="停用" tone="draft" />
  const tone = row.coverageRate >= 80 ? 'success' : (row.coverageRate >= 50 ? 'warning' : 'danger')
  const textClass = tone === 'success' ? 'text-success-ink' : tone === 'warning' ? 'text-warning-ink' : 'text-destructive-ink'
  return <div className="flex items-center gap-2">
    <ReportMeter value={row.coverageRate} max={100} label={`${row.warehouseName} ${row.abcClass} 类按期盘点率`}
      valueText={row.coverageRate + '%'} color={tone === 'success' ? CHART_TONES.success : tone === 'warning' ? CHART_TONES.warning : CHART_TONES.destructive} />
    <span aria-hidden className={'tabular-nums text-sm ' + textClass}>{row.coverageRate}%</span>
  </div>
}

const columns: TableColumn<CoverageRow>[] = [
  { key: 'warehouseName', title: '仓库', width: 150 },
  { key: 'abcClass', title: '档位', width: 95, render: (_, row) => <SoftStatusLabel label={row.abcClass + ' 类'} tone={ABC_TONE[row.abcClass] ?? 'info'} /> },
  { key: 'intervalDays', title: '盘点周期', width: 96, align: 'right',
    render: (_, row) => <span className="tabular-nums">{row.enabled !== false && row.intervalDays ? row.intervalDays + ' 天' : '—'}</span> },
  { key: 'totalItems', title: '在库商品', width: 100, align: 'right', render: (_, row) => <span className="tabular-nums">{row.totalItems}</span> },
  { key: 'dueItems', title: '到期未盘', width: 100, align: 'right', render: (_, row) => row.enabled === false ? '—' :
    <span className={row.dueItems > 0 ? 'tabular-nums text-destructive-ink font-semibold' : 'tabular-nums text-muted-foreground'}>{row.dueItems}</span> },
  { key: 'coverageRate', title: '按期盘点率', width: 188, render: (_, row) => <CoverageRate row={row} /> },
]

const localColumns = columns.filter(column => column.key !== 'warehouseName')

export function AbcCoverage({ warehouseId, active }: {
  warehouseId: number; active: boolean
}) {
  const query = useVisibleQuery({
    queryKey: ['cycle-coverage', warehouseId],
    queryFn: () => getCoverageApi(warehouseId ? { warehouseId } : {}),
    enabled: active,
  })
  const rows = (query.data ?? []).filter(r => !warehouseId || r.warehouseId === warehouseId)
  if (query.isError) return <div role="alert"><QueryErrorState
    title="按期盘点率加载失败" error={query.error} onRetry={() => void query.refetch()} compact
  /></div>
  return <DataTable fluid columnStorageKey={warehouseId ? 'stockcheck-abc-coverage-local' : 'stockcheck-abc-coverage'}
    scrollLabel="按期盘点率表格" columns={warehouseId ? localColumns : columns}
    data={rows} loading={query.isLoading} isFetching={query.isFetching} rowKey="rowKey" emptyText="当前范围暂无已分档的在库商品" />
}
