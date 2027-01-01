import { useId, useState, type ReactNode } from 'react'
import DataTable from '@/components/shared/DataTable'
import { FilterCard } from '@/components/shared/FilterCard'
import { KeywordQueryChips, KeywordQueryDialog } from '@/components/shared/KeywordQueryDialog'
import ListSummary from '@/components/shared/ListSummary'
import { OrderStatusFilter } from '@/components/shared/OrderStatusFilter'
import { ProductIdentitySummary } from '@/components/shared/ProductIdentitySummary'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { Button } from '@/components/ui/button'
import { formatDisplayDateTime } from '@/lib/dateTime'
import { money, qty } from '@/lib/format'
import type { TableColumn } from '@/types'
import type { AbcClassRow } from '@/types/stockcheck'
import RecomputeAbcDialog from './RecomputeAbcDialog'
import { ABC_TONE, metricLabel, sameBasis, type useAbcResults } from '../abc.model'

const OPTIONS = [{ value: '', label: '全部' }, ...['A', 'B', 'C'].map(value => ({ value, label: value + ' 类' }))]

function basis(row: AbcClassRow) {
  return row.metricType === 'stock_value' ? metricLabel(row) : `${metricLabel(row)} · ${row.windowDays} 天`
}

function ResultTable({ query }: Pick<ReturnType<typeof useAbcResults>, 'query'>) {
  const { data, isLoading, isFetching } = query
  const rows = data?.rows ?? []
  const first = rows[0]
  const common = first && rows.every(row => sameBasis(first, row)) ? first : null
  const columns: TableColumn<AbcClassRow>[] = [
    { key: 'productId', title: '商品', width: 350, render: (_, row) => <ProductIdentitySummary product={row} /> },
    { key: 'abcClass', title: '档位', width: 110, render: (_, row) => <SoftStatusLabel label={row.abcClass + ' 类'} tone={ABC_TONE[row.abcClass] ?? 'info'} /> },
    { key: 'metricValue', title: common ? metricLabel(common) : '指标值', width: 150, align: 'right',
      render: (_, row) => <span className="tabular-nums">{row.metricType === 'sold_qty' ? qty(row.metricValue) : money(row.metricValue)}</span> },
    { key: 'cumulativePct', title: '累计占比', width: 125, align: 'right',
      render: (_, row) => <span className="tabular-nums">{(row.cumulativePct * 100).toFixed(2)}%</span> },
  ]
  if (first && !common) columns.push(
    { key: 'metricType', title: '统计口径', width: 190, render: (_, row) => basis(row) },
    { key: 'computedAt', title: '计算时间', width: 164, render: (_, row) => formatDisplayDateTime(row.computedAt) },
  )
  if (query.isError) return <div role="alert"><QueryErrorState
    title={data ? '商品分档结果刷新失败' : '商品分档结果加载失败'}
    error={query.error} onRetry={() => void query.refetch()} compact
  /></div>
  return <div>
    {data && <div className="flex flex-wrap items-center justify-between gap-x-3 text-xs text-muted-foreground">
      {common && <span className="tabular-nums">
        {common.metricType !== 'stock_value' && `统计 ${common.windowDays} 天 · `}
        计算时间 {formatDisplayDateTime(common.computedAt)}
      </span>}
      {data.uncertain
        ? <span role="status" className="py-3 text-warning-ink">旧版服务可能未显示全部商品，请按档位缩小范围。</span>
        : <ListSummary total={data.total} unit="个商品" loaded={rows.length} truncated={data.truncated} />}
    </div>}
    <DataTable fluid virtualized columnStorageKey="stockcheck-abc" scrollLabel="商品分档结果表格" rowKey="productId"
      columns={columns} data={rows} loading={isLoading} isFetching={isFetching} emptyText="当前范围暂无分档结果" />
  </div>
}

export function AbcResults({ warehouseId, warehouseName, warehouseSelect, loading, failed, canManage, results }: {
  warehouseId: number; warehouseName?: string; warehouseSelect: ReactNode; loading: boolean; failed: boolean
  canManage: boolean; results: ReturnType<typeof useAbcResults>
}) {
  const [open, setOpen] = useState(false)
  const id = useId()
  const { keyword, setKeyword, abcClass, setAbcClass, query } = results
  return <div className="space-y-1">
    <FilterCard>
      {warehouseSelect}
      <OrderStatusFilter label="分档档位" variant="segmented" value={abcClass} options={OPTIONS} onChange={setAbcClass} />
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>查询商品</Button>
      <KeywordQueryChips keyword={keyword} onClear={() => setKeyword('')} />
      {canManage && <RecomputeAbcDialog disabled={!query.isSuccess || query.isFetching} key={warehouseId} warehouseId={warehouseId} warehouseName={warehouseName} />}
    </FilterCard>
    <KeywordQueryDialog open={open} dialogId={id} title="查询商品" label="商品关键词" initial={keyword}
      placeholder="商品编码、名称、供应商型号、型号或颜色" onClose={() => setOpen(false)} onApply={value => setKeyword(value.trim())} />
    {warehouseId > 0 ? <ResultTable query={query} />
      : !failed && <p role="status" className="px-1 pt-2 text-sm text-muted-foreground">{loading ? '正在加载仓库选项…' : '先选择仓库'}</p>}
  </div>
}
