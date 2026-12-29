import { ReportRefresh } from '@/components/shared/ReportRefresh'
import { ContentTabs } from '@/components/shared/ContentTabs'
import { usePermission } from '@/hooks/usePermission'
import { canOpenWorkbenchPath } from '@/lib/workbench'
import { buildWorkspaceTabRegistrationFromPath } from '@/router/workspaceRouteMeta'
import KeepAliveSection from '@/components/shared/KeepAliveSection'
import { money } from '@/lib/format'
import { useActiveWorkspaceTab } from '@/hooks/useActiveWorkspaceTab'
import { ProductIdentitySummary } from '@/components/shared/ProductIdentitySummary'
import { useMemo, useReducer, useRef, useState } from 'react'
import { useReportQuery } from './reportAccess'
import { useNavigate } from 'react-router-dom'
import PageHeader from '@/components/shared/PageHeader'
import DataTable from '@/components/shared/DataTable'
import { DateRangeQueryBar } from '@/components/shared/DateRangeQueryBar'
import { Button } from '@/components/ui/button'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { getMonthDateRange, getRelativeDateRange, isReversedDateRange } from '@/lib/dateRange'
import { useWorkspaceStore } from '@/store/workspaceStore'
import { ReportQueryFeedback } from './ReportQueryFeedback'
import { costBasisNote } from './costBasisNote'
import { formatDisplayDateTime } from '@/lib/dateTime'
import { getProfitAnalysisApi, type ProfitSaleOrderRow, type ProfitProductRow, type ProfitStockValueRow, type ProfitSlowMovingRow } from '@/api/reports'
import { downloadExport } from '@/lib/exportDownload'
import { toast } from '@/lib/toast'
import type { TableColumn } from '@/types'

type ProfitTab = 'sale' | 'product' | 'stock' | 'slow'

function SummaryCard({ label, value, hint, negative, onClick }: { label: string; value: number | string; hint: string; negative?: boolean; onClick?: () => void }) {
  const content = <>
    <p className="text-xs text-muted-foreground">{label}</p>
    <p className={`mt-1 break-words text-xl font-bold tabular-nums ${negative ? 'text-destructive-ink' : 'text-foreground'}`}>{value}</p>
    <p className={`mt-1 text-xs leading-5 ${onClick ? 'text-primary underline-offset-4 group-hover:underline' : 'text-muted-foreground'}`}>{hint}</p>
  </>
  const className = 'card-base min-w-0 px-3 py-2 text-left'
  return onClick
    ? <button type="button" aria-label="查看滞销库存明细" className={`${className} group transition-colors hover:border-primary/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring`} onClick={onClick}>{content}</button>
    : <div className={className}>{content}</div>
}

export default function ProfitAnalysisPage() {
  const { can } = usePermission()
  const canOpen = (path: string) => canOpenWorkbenchPath(path, can)
  const active = useActiveWorkspaceTab()
  const navigate = useNavigate()
  const addTab = useWorkspaceStore(s => s.addTab)
  const [tab, setTab] = useState<ProfitTab>('sale')
  const recent30d = getRelativeDateRange(30)
  const recent90d = getRelativeDateRange(90)
  const monthRange = getMonthDateRange()
  const [startDate, setStartDate] = useState(recent30d.startDate)
  const [endDate, setEndDate] = useState(recent30d.endDate)
  const [applied, setApplied] = useState({ startDate: recent30d.startDate, endDate: recent30d.endDate })

  const rangeForm = useRef<HTMLFormElement>(null)
  const invalidYear = [startDate, endDate].some(date => date && (date < '1000-01-01' || date > '9999-12-31'))
  const [dateReset, resetDates] = useReducer((version: number) => version + 1, 0)
  const appliedRange = applied.startDate && applied.endDate
    ? `${applied.startDate} 至 ${applied.endDate}`
    : applied.startDate ? `自 ${applied.startDate} 起` : applied.endDate ? `截至 ${applied.endDate}` : '不限'

  const profitQ = useReportQuery({
    queryKey: ['profit-analysis', applied],
    enabled: active,
    queryFn: () => getProfitAnalysisApi({
      startDate: applied.startDate || undefined,
      endDate: applied.endDate || undefined,
    }),
  })

  const { data, isLoading, isFetching, isError, error, refetch } = profitQ
  const summary = data?.summary
  // 成本口径提示（2026-09-27 P2）：这里的毛利是**经营估算口径**（出库快照优先，缺快照时用当前进价估算，
  // 完全无成本的行记 0），**与凭证侧的快照记账口径（成本未知即记 0）不是一回事**；
  // 有估算/缺失时必须说明，否则用户会把估算毛利当成精确利润。
  const costBasisHint = (() => {
    if (!summary) return '经营估算口径（出库时记录的成本优先）'
    const parts = ['经营估算口径（出库时记录的成本优先）']
    if (Number(summary.missingCostLineCount) > 0) {
      parts.push(`${summary.missingCostLineCount} 行无成本数据按 0 计，毛利可能偏高`)
    }
    if (Number(summary.estimatedCostAmount) > 0) {
      parts.push(`原出库成本中 ${money(summary.estimatedCostAmount)} 按当前进价估算，销售成本已另扣退货成本`)
    }
    return parts.join('；')
  })()
  const stockRows = useMemo(() => (data?.stockValue ?? []).map(row => ({ ...row, rowId: `${row.id}-${row.warehouseId}` })), [data?.stockValue])

  function openPath(path: string, title: string) {
    if (canOpen(path) && addTab({ ...buildWorkspaceTabRegistrationFromPath(path), title })) navigate(path)
  }

  function applyPreset({ startDate, endDate }: { startDate: string; endDate: string }) {
    setStartDate(startDate)
    setEndDate(endDate)
    setApplied({ startDate, endDate })
    resetDates()
  }

  async function exportRanking() {
    const canDownload = profitQ.captureAccess()
    if (!canDownload()) return
    try {
      await downloadExport('/export/profit-analysis', {
        ...(applied.startDate ? { startDate: applied.startDate } : {}),
        ...(applied.endDate ? { endDate: applied.endDate } : {}),
      }, canDownload)
    } catch (error) {
      if (!canDownload()) return
      profitQ.clearDenied(error)
      toast.error((error as Error).message)
    }
  }

  const presetItems = [
    { label: '近 30 天', ...recent30d },
    { label: '近 90 天', ...recent90d },
    { label: '本月', ...monthRange },
  ]

  /** 成本单元格：金额 + 来源小字（来源是行级提示，不能只靠汇总） */
  function costCell(v: unknown, row: unknown) {
    const note = costBasisNote(row as Parameters<typeof costBasisNote>[0])
    return (
      <div className="space-y-0.5">
        <div className="tabular-nums text-muted-foreground">{money(Number(v))}</div>
        <div className={`text-xs leading-4 ${note.warn ? 'text-warning-ink' : 'text-muted-foreground'}`}>{note.text}</div>
      </div>
    )
  }

  const saleColumns: TableColumn<ProfitSaleOrderRow>[] = [
    { key: 'orderNo', title: '销售单号', width: 160, render: v => <span className="text-doc-code">{String(v)}</span> },
    { key: 'customerName', title: '客户' },
    { key: 'warehouseName', title: '仓库', width: 120 },
    { key: 'totalAmount', title: '销售额', width: 110, align: 'right', render: v => <span className="font-medium tabular-nums">{money(Number(v))}</span> },
    { key: 'costAmount', title: '成本', width: 150, align: 'right', render: costCell },
    { key: 'grossProfit', title: '毛利', width: 110, align: 'right', render: v => <span className={`font-semibold tabular-nums ${Number(v) < 0 ? 'text-destructive-ink' : 'text-success-ink'}`}>{money(Number(v))}</span> },
    { key: 'marginRate', title: '毛利率', width: 100, align: 'right', render: v => <SoftStatusLabel label={`${Number(v).toFixed(1)}%`} tone="draft" /> },
    { key: 'path', title: '操作', width: 120, render: (v, row) => canOpen(String(v)) && <Button size="sm" variant="outline" onClick={() => openPath(String(v), row.orderNo)}>打开原单</Button> },
  ]

  const productColumns: TableColumn<ProfitProductRow>[] = [
    { key: 'productId', title: '商品', width: 248, render: (_, row) => <ProductIdentitySummary product={row} /> },
    { key: 'unit', title: '单位', width: 70 },
    { key: 'totalQty', title: '销售量', width: 90, align: 'right', render: v => <span className="tabular-nums">{Number(v).toFixed(2)}</span> },
    { key: 'revenueAmount', title: '销售额', width: 110, align: 'right', render: v => <span className="tabular-nums">{money(Number(v))}</span> },
    { key: 'costAmount', title: '成本', width: 150, align: 'right', render: costCell },
    { key: 'grossProfit', title: '毛利', width: 110, align: 'right', render: v => <span className={`font-semibold tabular-nums ${Number(v) < 0 ? 'text-destructive-ink' : 'text-success-ink'}`}>{money(Number(v))}</span> },
    { key: 'marginRate', title: '毛利率', width: 100, align: 'right', render: v => <SoftStatusLabel label={`${Number(v).toFixed(1)}%`} tone="draft" /> },
    { key: 'path', title: '操作', width: 120, render: (v, row) => canOpen(String(v)) && <Button size="sm" variant="outline" onClick={() => openPath(String(v), row.name)}>商品详情</Button> },
  ]

  const stockColumns: TableColumn<ProfitStockValueRow>[] = [
    { key: 'productId', title: '商品', width: 248, render: (_, row) => <ProductIdentitySummary product={row} /> },
    { key: 'warehouseName', title: '仓库', width: 120 },
    { key: 'unit', title: '单位', width: 70 },
    { key: 'totalQty', title: '库存数量', width: 100, align: 'right', render: v => <span className="font-medium tabular-nums">{Number(v).toFixed(2)}</span> },
    { key: 'totalValue', title: '库存金额', width: 120, align: 'right', render: v => <span className="font-semibold tabular-nums">{money(Number(v))}</span> },
    { key: 'path', title: '操作', width: 120, render: (v, row) => canOpen(String(v)) && <Button size="sm" variant="outline" onClick={() => openPath(String(v), `${row.name}·库存`)}>定位库存</Button> },
  ]

  const slowColumns: TableColumn<ProfitSlowMovingRow>[] = [
    { key: 'productId', title: '商品', width: 248, render: (_, row) => <ProductIdentitySummary product={row} /> },
    { key: 'unit', title: '单位', width: 70 },
    { key: 'currentQty', title: '库存数量', width: 110, align: 'right', render: v => <span className="tabular-nums">{String(v)}</span> },
    { key: 'stockValue', title: '库存金额', width: 120, align: 'right', render: v => <span className="tabular-nums">{money(Number(v))}</span> },
    { key: 'lastOutboundAt', title: '最后出库', width: 160, render: v => v ? <span className="tabular-nums">{formatDisplayDateTime(String(v))}</span> : '无出库记录' },
    { key: 'path', title: '操作', width: 120, render: (v, row) => canOpen(String(v)) && <Button size="sm" variant="outline" onClick={() => openPath(String(v), `${row.name}·库存`)}>定位库存</Button> },
  ]

  return (
    <div className="space-y-4">
      <PageHeader
        title="利润 / 库存分析"
        description="毛利按销售开单日期统计，库存为当前值。"
        actions={(
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" disabled={profitQ.revoked} onClick={() => void exportRanking()}>
              导出排行榜
            </Button>
            {canOpen('/sale') && <Button variant="outline" onClick={() => openPath('/sale', '销售订单')}>查看销售订单</Button>}
            {canOpen('/inventory/overview') && <Button variant="outline" onClick={() => openPath('/inventory/overview', '库存总览')}>查看库存总览</Button>}
            <ReportRefresh busy={isFetching} disabled={profitQ.revoked} onRefresh={() => void refetch()} />
          </div>
        )}
      />


      <div className="grid gap-3 sm:grid-cols-2 md:grid-cols-4">
        <SummaryCard label="销售毛利" value={money(summary?.grossProfit)} hint={`不含税销售净额 ${money(summary?.saleAmount)}（已扣退货与直接关联的有效销项税）`} negative={(summary?.grossProfit ?? 0) < 0} />
        <SummaryCard label="销售成本" value={money(summary?.costAmount)} hint={costBasisHint} />
        <SummaryCard label="库存金额" value={money(summary?.stockValue)} hint="当前可见仓库的库存估值" />
        <SummaryCard label="滞销库存" value={summary ? `${summary.slowMovingCount} 种商品` : '—'} hint={`金额 ${money(summary?.slowMovingValue)} · 查看同口径明细`} onClick={() => setTab('slow')} />
      </div>

      <form ref={rangeForm} className="space-y-2" onInvalid={event => event.preventDefault()}
        onSubmit={event => {
          event.preventDefault()
          if (!invalidYear && !isReversedDateRange(startDate, endDate)) setApplied({ startDate, endDate })
        }}>
        <DateRangeQueryBar
          key={dateReset}
          label="销售开单日期"
          startDate={startDate}
          endDate={endDate}
          appliedRange={applied}
          onStartDateChange={setStartDate}
          onEndDateChange={setEndDate}
          onApply={() => rangeForm.current?.requestSubmit()}
          onReset={() => applyPreset(recent30d)}
          presets={presetItems}
          onPresetSelect={applyPreset}
        />
        {invalidYear && <p role="alert" className="text-sm text-destructive-ink">销售开单日期的年份应为 1000 至 9999。</p>}
        <p role="status" className="text-xs text-muted-foreground tabular-nums">已应用的销售开单日期（含导出）：{appliedRange}</p>
      </form>

      <ReportQueryFeedback title="利润 / 库存分析" hasData={!!data} isError={isError} isFetching={isFetching} error={error} onRetry={() => void refetch()} />

      <ContentTabs value={tab} onValueChange={setTab} label="利润与库存分析" tabs={[
        { value: 'sale', label: '销售毛利', content: <KeepAliveSection active={!isError || !!data}>
          <p className="mb-3 text-xs text-muted-foreground">按毛利展示前 20 单；上方汇总覆盖全部符合条件的销售单。</p>
          <DataTable
            columns={saleColumns}
            data={data?.saleOrders ?? []}
            loading={isLoading}
            isFetching={isFetching}
            emptyText="暂无销售毛利数据"
            onRowDoubleClick={canOpen('/sale') ? row => openPath(row.path, row.orderNo) : undefined}
          />
        </KeepAliveSection> },
        { value: 'product', label: '商品毛利', content: <KeepAliveSection active={!isError || !!data}>
          <p className="mb-3 text-xs text-muted-foreground">按毛利展示前 20 种商品，销售额已分摊整单折扣。</p>
          <DataTable
            columns={productColumns}
            data={data?.products ?? []}
            loading={isLoading}
            isFetching={isFetching}
            emptyText="暂无商品毛利数据"
            onRowDoubleClick={canOpen('/products') ? row => openPath(row.path, row.name) : undefined}
          />
        </KeepAliveSection> },
        { value: 'stock', label: '库存金额', content: <KeepAliveSection active={!isError || !!data}>
          <p className="mb-3 text-xs text-muted-foreground">按库存金额展示前 30 条商品与仓库组合；汇总覆盖全部库存。按不含税移动均价优先估值（缺均价时回退标准进价，无成本记 0，不以售价估算）。</p>
          <DataTable
            columns={stockColumns}
            data={stockRows}
            rowKey="rowId"
            loading={isLoading}
            isFetching={isFetching}
            emptyText="暂无库存金额数据"
            onRowDoubleClick={canOpen('/inventory/overview') ? row => openPath(row.path, row.name) : undefined}
          />
        </KeepAliveSection> },
        { value: 'slow', label: '滞销库存', content: <KeepAliveSection active={!isError || !!data}>
          <p className="mb-3 text-xs leading-5 text-muted-foreground">在授权仓库合并计算：仍有库存，且最近 90 天无出库（含无出库记录）。按金额展示前 30 种商品，上方数量与金额覆盖全部符合条件的商品。</p>
          <DataTable
            columns={slowColumns}
            data={data?.slowMoving ?? []}
            loading={isLoading}
            isFetching={isFetching}
            emptyText="暂无符合条件的滞销库存"
            onRowDoubleClick={canOpen('/inventory/overview') ? row => openPath(row.path, `${row.name}·库存`) : undefined}
          />
          {canOpen('/reports/inventory-aging') && <Button className="mt-3" variant="outline" onClick={() => openPath('/reports/inventory-aging', '存放时长与滞销')}>按仓库查看存放时长与滞销</Button>}
        </KeepAliveSection> },
      ]} />

    </div>
  )
}
