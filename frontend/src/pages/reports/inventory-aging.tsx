import { ReportRefresh } from '@/components/shared/ReportRefresh'
import { ReportQueryFeedback } from './ReportQueryFeedback'
import { money, qty } from '@/lib/format'
import KeepAliveSection from '@/components/shared/KeepAliveSection'
import { useActiveWorkspaceTab } from '@/hooks/useActiveWorkspaceTab'
import { SummaryStrip } from '@/components/shared/SummaryStrip'
import { productIdentityColumns } from '@/components/shared/productIdentityColumns'
import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import PageHeader from '@/components/shared/PageHeader'
import DataTable from '@/components/shared/DataTable'
import { QueryChips } from '@/components/shared/QueryChips'
import { Button } from '@/components/ui/button'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { formatDisplayDateTime } from '@/lib/dateTime'
import { getInventoryAgingApi, type AgingItem } from '@/api/inventory'
import InventoryAgingQueryDialog, { type InventoryAgingQueryValues } from './InventoryAgingQueryDialog'
import type { TableColumn } from '@/types'

// 数量统一走 lib/format 的 qty；这里只是把 unknown 收敛成它接受的类型
const fmtQty = (v: unknown) => qty(v as number | null | undefined)

export default function InventoryAgingPage() {
  const active = useActiveWorkspaceTab()
  const [warehouseId, setWarehouseId] = useState<number | null>(null)
  const [warehouseName, setWarehouseName] = useState('')
  const [keyword, setKeyword] = useState('')
  const [staleDays, setStaleDays] = useState(90)
  const [queryOpen, setQueryOpen] = useState(false)

  const agingQ = useQuery({
    enabled: active,
    queryKey: ['inventory-aging', keyword, warehouseId, staleDays],
    queryFn: () => getInventoryAgingApi({ page: 1, pageSize: 500, keyword: keyword || undefined, warehouseId: warehouseId ?? undefined, staleDays }),
  })

  const buckets = agingQ.data?.buckets ?? []
  const list = agingQ.data?.list ?? []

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
    { ...productIdentityColumns({ compact: true })[0], width: 220 },
    { key: 'warehouseName', title: '仓库', width: 136 },
    { key: 'qty0_30', title: '0-30天', width: 82, align: 'right', render: v => <span className="tabular-nums">{fmtQty(v)}</span> },
    { key: 'qty30_60', title: '30-60天', width: 90, align: 'right', render: v => <span className="tabular-nums">{fmtQty(v)}</span> },
    { key: 'qty60_90', title: '60-90天', width: 90, align: 'right', render: v => <span className="tabular-nums">{fmtQty(v)}</span> },
    { key: 'qty90p', title: '90+天', width: 78, align: 'right', render: v => Number(v) > 0 ? <span className="tabular-nums font-medium text-warning-ink">{fmtQty(v)}</span> : <span className="tabular-nums text-muted-foreground">—</span> },
    { key: 'totalQty', title: '合计', width: 74, align: 'right', render: v => <span className="tabular-nums font-medium">{fmtQty(v)}</span> },
    { key: 'avgAgeDays', title: '平均存放时长', width: 100, align: 'right', render: v => <span className="tabular-nums">{Number(v)} 天</span> },
    { key: 'totalValue', title: '金额', width: 110, align: 'right', render: v => <span className="tabular-nums">{money(Number(v))}</span> },
    { key: 'lastOutboundAt', title: '最后出库', width: 128, render: v => <span className="tabular-nums">{formatDisplayDateTime(v)}</span> },
    { key: 'isStale', title: '滞销状态', width: 98, render: (_, r) => (
      r.isStale
        ? <SoftStatusLabel label={r.daysSinceOutbound == null ? '从未出库' : `${r.daysSinceOutbound} 天未出库`} tone="danger" />
        : <span className="text-xs text-muted-foreground">正常</span>
    ) },
  ]

  return (
    <div className="space-y-4">
      <PageHeader
        title="存放时长与滞销"
        description={`库龄自入库本仓起算，超 ${staleDays} 天或从未出库的库存纳入滞销。`}
        actions={
          <div className="flex items-center gap-2">
            <Button variant="outline" onClick={() => setQueryOpen(true)}>查询</Button>
            <ReportRefresh busy={agingQ.isFetching} onRefresh={() => void agingQ.refetch()} />
          </div>
        }
      />


      <ReportQueryFeedback title="存放明细" hasData={!!agingQ.data} isError={agingQ.isError} isFetching={agingQ.isFetching} error={agingQ.error} onRetry={() => void agingQ.refetch()} />
      {buckets.length > 0 && <SummaryStrip items={buckets.map(bucket => ({
        label: `存放 ${bucket.bucket} 天`,
        tone: bucket.bucket === '90+' ? 'text-warning-ink' : undefined,
        value: <>
          {money(bucket.totalValue)}
          <span className="block text-xs font-normal leading-5 text-muted-foreground tabular-nums">{bucket.skuCount} SKU · {fmtQty(bucket.totalQty)} 件</span>
        </>,
      }))} />}

      {chips.length > 0 && <QueryChips chips={chips} onClearAll={clearAll} />}
      <KeepAliveSection active={!agingQ.isError || !!agingQ.data}>
        <DataTable columns={agingCols} data={list} loading={agingQ.isLoading} isFetching={agingQ.isFetching} rowKey="id" scrollLabel="存放明细表格" emptyText="暂无库存数据" />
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
