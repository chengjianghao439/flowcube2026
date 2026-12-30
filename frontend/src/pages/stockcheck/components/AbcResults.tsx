import { useId, useState, type ReactNode } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { recomputeAbcApi } from '@/api/stockcheck'
import DataTable from '@/components/shared/DataTable'
import { FilterCard } from '@/components/shared/FilterCard'
import { KeywordQueryChips, KeywordQueryDialog } from '@/components/shared/KeywordQueryDialog'
import ListSummary from '@/components/shared/ListSummary'
import { OrderFieldError } from '@/components/shared/OrderFieldError'
import { OrderStatusFilter } from '@/components/shared/OrderStatusFilter'
import { ProductIdentitySummary } from '@/components/shared/ProductIdentitySummary'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { formatDisplayDateTime } from '@/lib/dateTime'
import { money, qty } from '@/lib/format'
import { toast } from '@/lib/toast'
import type { TableColumn } from '@/types'
import type { AbcClassRow } from '@/types/stockcheck'
import { ABC_TONE, metricLabel, sameBasis, type useAbcResults } from '../abc.model'

const OPTIONS = [{ value: '', label: '全部' }, ...['A', 'B', 'C'].map(value => ({ value, label: value + ' 类' }))]

function RecomputeDialog({ warehouseId, warehouseName, query }: {
  warehouseId: number; warehouseName?: string; query: ReturnType<typeof useAbcResults>['query']
}) {
  const qc = useQueryClient()
  const id = useId()
  const [open, setOpen] = useState(false)
  const [metricType, setMetricType] = useState('sold_value')
  const [days, setDays] = useState('90')
  const bySales = metricType === 'sold_value'
  const invalid = bySales && (!/^[1-9]\d*$/.test(days) || Number(days) > 4294967295)
  function openForm() {
    const saved = query.data?.rows[0]
    setMetricType(saved?.metricType === 'stock_value' ? 'stock_value' : 'sold_value')
    setDays(saved?.metricType === 'sold_value' && saved.windowDays > 0 ? String(saved.windowDays) : '90')
    setOpen(true)
  }
  const compute = useMutation({
    mutationFn: (params: Parameters<typeof recomputeAbcApi>[0]) =>
      recomputeAbcApi(params, { skipGlobalError: true, automaticReplay: false }),
    onSuccess: (result, submitted) => {
      toast.success(`已重算 ${result.classified} 个商品的分档`)
      setOpen(false)
      void qc.invalidateQueries({ queryKey: ['abc-classes', submitted.warehouseId] })
      void qc.invalidateQueries({ queryKey: ['cycle-coverage'] })
    },
    onError: (error) => toast.error(error.message || '重算失败'),
  })
  return <>
    <Button size="sm" className="ml-auto" disabled={!warehouseId || !query.isSuccess || query.isFetching || compute.isPending} onClick={openForm}>重算本仓分档</Button>
    <Dialog open={open} onOpenChange={value => { if (!compute.isPending) setOpen(value) }}>
      <DialogContent className="fc-form-dialog sm:max-w-md">
        <DialogHeader description={`将替换「${warehouseName || '当前仓库'}」的全部分档结果，当前筛选不影响重算范围。`}>
          <DialogTitle>重算本仓分档</DialogTitle>
        </DialogHeader>
        <form id={id} className="fc-form-dialog-body desktop-entry-controls space-y-4" onSubmit={event => {
          event.preventDefault()
          if (!invalid && warehouseId > 0 && !compute.isPending) {
            compute.mutate({ warehouseId, metricType, ...(bySales && { windowDays: Number(days) }) })
          }
        }}>
          <div className="space-y-1">
            <Label htmlFor={id + '-metric'}>分档统计口径</Label>
            <Select value={metricType} onValueChange={setMetricType} disabled={compute.isPending}>
              <SelectTrigger id={id + '-metric'} className="h-9 w-full"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="sold_value">按出库消耗金额</SelectItem>
                <SelectItem value="stock_value">按库存占用金额</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {bySales && <div className="space-y-1">
            <Label htmlFor={id + '-days'}>统计天数</Label>
            <Input id={id + '-days'} inputMode="numeric" value={days} disabled={compute.isPending}
              aria-invalid={invalid} aria-describedby={invalid ? id + '-error' : undefined}
              onChange={event => setDays(event.target.value)} className="h-9 tabular-nums" />
            <OrderFieldError id={id + '-error'}>{invalid && '统计天数必须是有效的正整数'}</OrderFieldError>
          </div>}
        </form>
        <DialogFooter>
          <Button variant="outline" disabled={compute.isPending} onClick={() => setOpen(false)}>取消</Button>
          <Button type="submit" form={id} disabled={invalid || compute.isPending}>{compute.isPending ? '重算中…' : '确认重算'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>
}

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
      {canManage && <RecomputeDialog query={query} key={warehouseId} warehouseId={warehouseId} warehouseName={warehouseName} />}
    </FilterCard>
    <KeywordQueryDialog open={open} dialogId={id} title="查询商品" label="商品关键词" initial={keyword}
      placeholder="商品编码、名称、供应商型号、型号或颜色" onClose={() => setOpen(false)} onApply={value => setKeyword(value.trim())} />
    {warehouseId > 0 ? <ResultTable query={query} />
      : !failed && <p role="status" className="px-1 pt-2 text-sm text-muted-foreground">{loading ? '正在加载仓库选项…' : '先选择仓库'}</p>}
  </div>
}
