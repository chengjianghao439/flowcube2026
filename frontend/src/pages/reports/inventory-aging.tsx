import { ReportRefresh } from '@/components/shared/ReportRefresh'
import { ReportQueryFeedback } from './ReportQueryFeedback'
import { qty } from '@/lib/format'
import KeepAliveSection from '@/components/shared/KeepAliveSection'
import { useActiveWorkspaceTab } from '@/hooks/useActiveWorkspaceTab'
import ListSummary from '@/components/shared/ListSummary'
import { agingPeriods } from './inventory-aging.periods'
import { InventoryAgingSummary } from './InventoryAgingSummary'
import { CurrentValuationCost } from './CurrentValuationCost'
import { productIdentityColumns } from '@/components/shared/productIdentityColumns'
import { useMemo, useState } from 'react'
import { useVisibleQuery } from '@/hooks/useVisibleQuery'
import PageHeader from '@/components/shared/PageHeader'
import DataTable from '@/components/shared/DataTable'
import { QueryChips } from '@/components/shared/QueryChips'
import { Button } from '@/components/ui/button'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { formatDisplayDateTime } from '@/lib/dateTime'
import { getInventoryAgingApi, type AgingItem } from '@/api/inventory'
import InventoryAgingQueryDialog, { type InventoryAgingQueryValues } from './InventoryAgingQueryDialog'
import type { TableColumn } from '@/types'

function periodQuantity(value: unknown, oldest = false) {
  const amount = Number(value)
  if (!Number.isFinite(amount) || !amount) return <span className="text-muted-foreground">—</span>
  return <span className={oldest ? 'tabular-nums font-medium text-warning-ink' : 'tabular-nums'}>{qty(amount)}</span>
}

export default function InventoryAgingPage() {
  const active = useActiveWorkspaceTab()
  const [warehouseId, setWarehouseId] = useState<number | null>(null)
  const [warehouseName, setWarehouseName] = useState('')
  const [keyword, setKeyword] = useState('')
  const [staleDays, setStaleDays] = useState(90)
  const [queryOpen, setQueryOpen] = useState(false)

  const agingQ = useVisibleQuery({
    enabled: active,
    queryKey: ['inventory-aging', keyword, warehouseId, staleDays],
    queryFn: ({ signal }) => getInventoryAgingApi({
      page: 1, keyword: keyword || undefined, warehouseId: warehouseId ?? undefined, staleDays,
    }, signal),
  })

  const report = agingQ.isSuccess && !agingQ.isPaused && !agingQ.isPlaceholderData ? agingQ.data : undefined
  const list = report?.list ?? []

  const initialQuery = useMemo<InventoryAgingQueryValues>(() => ({
    keyword, warehouseId, warehouseName, staleDays,
  }), [keyword, warehouseId, warehouseName, staleDays])
  function applyQuery(v: InventoryAgingQueryValues) {
    setKeyword(v.keyword)
    setWarehouseId(v.warehouseId)
    setWarehouseName(v.warehouseId ? v.warehouseName : '')
    setStaleDays(v.staleDays)
    setQueryOpen(false)
  }
  function clearAll() {
    setKeyword(''); setWarehouseId(null); setWarehouseName(''); setStaleDays(90)
  }

  // 当前生效筛选摘要（可逐项移除；滞销阈值默认 90 天不显示）
  const chips = [
    keyword && { key: 'keyword', text: `关键字：${keyword}`, onClear: () => setKeyword('') },
    warehouseId && { key: 'warehouse', text: `仓库：${warehouseName || `#${warehouseId}`}`, onClear: () => { setWarehouseId(null); setWarehouseName('') } },
    staleDays !== 90 && { key: 'staleDays', text: `滞销阈值：${staleDays} 天`, onClear: () => setStaleDays(90) },
  ].filter(Boolean) as { key: string; text: string; onClear: () => void }[]

  const agingCols: TableColumn<AgingItem>[] = [
    { ...productIdentityColumns({ compact: true })[0], width: 208 },
    { key: 'warehouseName', title: '仓库', width: 132 },
    { key: 'qty0_30', title: agingPeriods['0-30'], width: 78, align: 'right', render: v => periodQuantity(v) },
    { key: 'qty30_60', title: agingPeriods['30-60'], width: 82, align: 'right', render: v => periodQuantity(v) },
    { key: 'qty60_90', title: agingPeriods['60-90'], width: 82, align: 'right', render: v => periodQuantity(v) },
    { key: 'qty90p', title: agingPeriods['90+'], width: 100, align: 'right', render: v => periodQuantity(v, true) },
    { key: 'totalQty', title: '合计', width: 110, align: 'right', render: (_, r) => (
      <span className="tabular-nums font-medium">{qty(r.totalQty)} {r.unit?.trim() || <span className="text-xs text-warning-ink">单位待核</span>}</span>
    ) },
    { key: 'avgAgeDays', title: '平均存放时长', width: 104, align: 'right', render: v => <span className="tabular-nums">{Number(v)} 天</span> },
    { key: 'totalValue', title: '库存估值', width: 120, align: 'right', render: (_, r) => (
      <CurrentValuationCost productName={r.productName} value={r.unitCost} total={r.totalValue} source={r.unitCostSource} />
    ) },
    { key: 'lastOutboundAt', title: '最后出库', width: 162, render: v => <span className="tabular-nums">{formatDisplayDateTime(v)}</span> },
    { key: 'isStale', title: '滞销状态', width: 112, align: 'center', render: (_, r) => (
      r.isStale
        ? <SoftStatusLabel label={r.daysSinceOutbound == null ? '从未出库' : `${r.daysSinceOutbound} 天未出库`} tone="danger" />
        : <span className="text-xs text-muted-foreground">正常</span>
    ) },
  ]

  return (
    <div className="space-y-4">
      <PageHeader
        title="存放时长与滞销"
        description={`${report?.asOfDate ? '截至 ' + report.asOfDate + '，' : ''}库龄自入库本仓起算，超 ${staleDays} 天或从未出库的库存纳入滞销。`}
        actions={
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" onClick={() => setQueryOpen(true)}>查询</Button>
            <ReportRefresh busy={agingQ.isFetching} onRefresh={() => void agingQ.refetch()} />
          </div>
        }
      />
      {agingQ.isPaused
        ? <p role="status" className="text-sm text-muted-foreground">连接已中断，恢复网络后将重新读取存放明细。</p>
        : <ReportQueryFeedback title="存放明细" hasData={!!report} isError={agingQ.isError} isFetching={agingQ.isFetching} error={agingQ.error} onRetry={() => void agingQ.refetch()} />}
      {!!report?.buckets.length && <InventoryAgingSummary buckets={report.buckets} />}
      {report?.truncated && <div className="flex flex-wrap items-center justify-between gap-x-3">
        <span className="text-xs text-muted-foreground">上方汇总包含所有符合条件的库存。</span>
        <ListSummary total={report.pagination.total} loaded={list.length} truncated />
      </div>}
      {chips.length > 0 && <QueryChips chips={chips} onClearAll={clearAll} />}
      <KeepAliveSection active={!agingQ.isError && !agingQ.isPaused}>
        <DataTable virtualized preserveFocus columns={agingCols} data={list} loading={agingQ.isLoading} isFetching={agingQ.isFetching} rowKey="id" scrollLabel="存放明细表格" emptyText="暂无库存数据" />
      </KeepAliveSection>

      <InventoryAgingQueryDialog
        open={queryOpen}
        initial={initialQuery}
        onClose={() => setQueryOpen(false)}
        onApply={applyQuery}
      />
    </div>
  )
}
