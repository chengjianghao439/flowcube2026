import { ReportRefresh } from '@/components/shared/ReportRefresh'
/**
 * 仓库运营看板
 * 路由：/reports/warehouse-ops
 *
 * 一屏看清仓库全貌：今日核心指标、人员效率、流程瓶颈、每小时趋势、最新错误
 */
import { useNavigate } from 'react-router-dom'
import { Layers, BarChart3, AlertTriangle, Truck, PackageOpen, Undo2 } from 'lucide-react'
import { getWarehouseOpsApi } from '@/api/reports'
import PageHeader from '@/components/shared/PageHeader'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { ReportPanel } from '@/components/shared/ReportPanel'
import { StatTile } from '@/components/dashboard/StatTile'
import { Button } from '@/components/ui/button'
import { useWorkspaceStore } from '@/store/workspaceStore'
import { usePollingReport } from '@/hooks/usePollingReport'
import { formatDisplayDateTime } from '@/lib/dateTime'
import { WT_STATUS } from '@/generated/status'
import type { OpsOperator, FlowBottleneck, WarehouseOpsMetric } from '@/api/reports'
import { CompactColumnChart } from '@/components/shared/CompactColumnChart'
import { ReportMeter } from '@/components/shared/ReportMeter'
import { CHART_TONES } from '@/components/dashboard/chartTheme'

// ── 流程瓶颈条 ─────────────────────────────────────────────────────────────
const FLOW_COLOR: Record<number, string> = {
  [WT_STATUS.PENDING]: 'hsl(var(--muted-foreground))',
  [WT_STATUS.PICKING]: CHART_TONES.primary,
  [WT_STATUS.SORTING]: CHART_TONES.warning,
  [WT_STATUS.CHECKING]: 'hsl(var(--blue-60))',
  [WT_STATUS.PACKING]: 'hsl(var(--blue-80))',
  [WT_STATUS.SHIPPING]: CHART_TONES.info,
}

function FlowBar({ items }: { items: FlowBottleneck[] }) {
  const max = Math.max(...items.map(i => i.count), 1)
  return (
    <div className="space-y-2">
      {items.map(item => (
        <div key={item.status} className="flex items-center gap-3">
          <p className="w-16 shrink-0 text-helper">{item.label}</p>
          <ReportMeter value={item.count} max={max} label={item.label} valueText={`${item.count} 个任务`} color={FLOW_COLOR[item.status]} />
          <p className="w-10 text-right text-sm font-bold tabular-nums text-foreground">{item.count}</p>
        </div>
      ))}
    </div>
  )
}

const metricLabels: Record<WarehouseOpsMetric, string> = {
  shippedToday: '今日出库',
  pickingNow: '拣货中任务',
  inboundToday: '今日入库',
  scanCount: '今日扫码',
  pickQty: '拣货数量',
  errorCount: '扫码错误',
  undoCount: '撤销次数',
  errorRate: '扫码错误率',
  operators: '人员效率',
  operatorErrors: '人员扫码错误',
  flowBottleneck: '流程瓶颈',
  hourlyTrend: '作业趋势',
  recentErrors: '最新异常',
}

function UnavailablePanel() {
  return <p className="py-6 text-center text-sm text-muted-foreground">暂不可用</p>
}

// ── 主组件 ──────────────────────────────────────────────────────────────────
export default function WarehouseOpsPage() {
  const navigate = useNavigate()
  const addTab = useWorkspaceStore(s => s.addTab)
  const warehouseOpsQ = usePollingReport({
    queryKey: ['warehouse-ops'],
    queryFn:  () => getWarehouseOpsApi(),
    intervalMs: 60_000,   // 每分钟自动刷新
  })

  const { data, isLoading, isError, isFetching, error, dataUpdatedAt, refetch } = warehouseOpsQ

  const summary = data?.summary
  const unavailable = (data?.unavailableMetrics ?? []).map(metric => metricLabels[metric]).join('、')
  const errorCount = summary?.errorCount ?? 0
  const undoCount = summary?.undoCount ?? 0
  const updatedTime = dataUpdatedAt
    ? formatDisplayDateTime(new Date(dataUpdatedAt))
    : '—'

  function openPath(path: string, title: string) {
    addTab({ key: path, title, path })
    navigate(path)
  }

  return (
    <div className="space-y-4">
      {/* 标题栏 */}
      <PageHeader
        title="仓库运营看板"
        description="查看仓库任务、扫码量与作业趋势。"
        actions={(
          <div className="flex flex-wrap gap-2">
            <span className="desktop-page-meta tabular-nums">实时数据 · 每分钟自动刷新 · 更新于 {updatedTime}</span>
            <Button variant="outline" onClick={() => openPath('/reports/wave-performance', '批次效率')}>
              查看批次效率
            </Button>
            <Button variant="outline" onClick={() => openPath('/reports/pda-anomaly', 'PDA 异常分析')}>
              查看异常分析
            </Button>
            <ReportRefresh busy={isFetching} onRefresh={() => void refetch()} />
          </div>
        )}
      />

      {isError && !data && (
        <QueryErrorState
          error={error}
          onRetry={() => void refetch()}
          title="仓库运营看板加载失败"
          description="当前仓库运营数据暂时无法加载，请点击重试或稍后再试"
          compact
        />
      )}

      {isLoading && <div role="status" aria-label="加载中" className="flex h-40 items-center justify-center"><div className="h-8 w-8 motion-safe:animate-spin rounded-full border-2 border-primary border-t-transparent" /></div>}

      {data && (
        <div
          role={isError ? 'alert' : 'status'}
          className={isError ? 'flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/30 bg-warning/5 px-3 py-2 text-sm text-warning-ink' : unavailable ? 'text-sm text-muted-foreground' : 'sr-only'}
        >
          <span>
            {isError ? '刷新失败，显示上次取得的数据。' : null}
            {unavailable ? `暂不可用：${unavailable}。页面会自动刷新。` : null}
          </span>
          {isError && (
            <Button size="sm" variant="outline" disabled={isFetching} onClick={() => void refetch()}>
              {isFetching ? '重试中…' : '重试'}
            </Button>
          )}
        </div>
      )}

      {!isLoading && data && (<>

        {/* 今日核心指标 */}
        <div className="fc-ops-metrics grid grid-cols-1 gap-3 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-6">
          <StatTile icon={Truck} label="今日出库单数" value={summary?.shippedToday ?? '暂不可用'} hint="已完成出库" tone="success" />
          <StatTile icon={Layers} label="拣货中任务" value={summary?.pickingNow ?? '暂不可用'} hint="进行中" />
          <StatTile icon={PackageOpen} label="今日入库单数" value={summary?.inboundToday ?? '暂不可用'} hint="已全部上架完成" />
          <StatTile icon={BarChart3} label="今日扫码" value={summary?.scanCount ?? '暂不可用'} hint={summary?.pickQty == null ? undefined : `拣货 ${summary.pickQty} 件`} />
          <StatTile icon={AlertTriangle} label="扫码错误" value={summary?.errorCount ?? '暂不可用'} hint={summary?.errorRate == null ? undefined : `错误率 ${summary.errorRate}`} tone={errorCount > 0 ? 'danger' : 'primary'} accent={errorCount > 0} />
          <StatTile icon={Undo2} label="撤销次数" value={summary?.undoCount ?? '暂不可用'} hint="今日" tone={undoCount > 5 ? 'warning' : 'primary'} accent={undoCount > 5} />
        </div>

        {!unavailable && [data.flowBottleneck, data.hourlyTrend, data.operators, data.recentErrors].every(rows => rows?.length === 0) ? (
          <p role="status" className="rounded-lg border bg-card px-4 py-4 text-sm text-muted-foreground">今日暂无仓库作业明细和异常记录。</p>
        ) : (
          <div className="grid grid-cols-1 items-start xl:grid-cols-[1.2fr_1fr] gap-4">
            {data.flowBottleneck?.length !== 0 && (<ReportPanel
              title="流程瓶颈分析"
              description="各步骤任务堆积量"
              helper="查看待拣货、拣货、分拣、复核、打包和待出库任务的积压"
            >
              {data.flowBottleneck ? <FlowBar items={data.flowBottleneck} /> : <UnavailablePanel />}
            </ReportPanel>)}

            {data.hourlyTrend?.length !== 0 && (<ReportPanel
              title="今日作业趋势"
              description="每小时扫码量"
              helper="查看今日各时段繁忙程度"
            >
              {data.hourlyTrend
                ? <CompactColumnChart rows={data.hourlyTrend.map(row => ({ label: row.hour, value: row.count }))} label="扫码次数" />
                : <UnavailablePanel />}
            </ReportPanel>)}

            {data.operators?.length !== 0 && (<ReportPanel
              title="今日人员效率"
              description="按人员展示扫码、错误和效率"
              helper="查看每个操作员的拣货表现"
            >
              {data.operators ? <div className="space-y-3">
                {data.operators.map((op: OpsOperator) => (
                  <div key={op.operatorId} className="flex items-center gap-3">
                    <div className="h-8 w-8 rounded-[8px] bg-accent flex items-center justify-center text-sm font-bold text-accent-foreground shrink-0">
                      {op.operatorName.slice(0, 1)}
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center justify-between">
                        <p className="text-sm font-medium text-foreground min-w-0 whitespace-normal [overflow-wrap:anywhere]">{op.operatorName}</p>
                        <p className="text-helper shrink-0 tabular-nums">{op.pickQty} 件</p>
                      </div>
                      <div className="flex items-center gap-2 mt-0.5 tabular-nums">
                        <span className="text-xs text-muted-foreground">扫码 {op.scanCount}</span>
                        {op.errorCount != null && op.errorCount > 0 && (
                          <span className="text-xs text-destructive-ink">错误 {op.errorCount}（{op.errorRate}）</span>
                        )}
                        {op.efficiency && (
                          <span className="text-xs text-foreground">{op.efficiency} 件/分</span>
                        )}
                      </div>
                    </div>
                  </div>
                ))}
              </div> : <UnavailablePanel />}
            </ReportPanel>)}

            {data.recentErrors?.length !== 0 && (<ReportPanel
              title="最新异常记录"
              description="最近 10 条异常日志（今日）"
              helper="关注扫码错误、撤销和条码问题；按日期/原因/条码的完整分析在「PDA 异常分析」"
            >
              {data.recentErrors ? <div className="space-y-2">
                {data.recentErrors.slice(0, 6).map(e => (
                  <div key={e.id} className="flex items-start gap-2 rounded-lg bg-destructive/5 border border-destructive/30 px-3 py-2">
                    <AlertTriangle className="size-4 text-destructive-ink shrink-0 mt-0.5" />
                    <div className="min-w-0">
                      <p className="text-xs font-medium text-destructive-ink min-w-0 whitespace-normal [overflow-wrap:anywhere]">{e.reason}</p>
                      <p className="text-xs tabular-nums text-destructive-ink">{e.operatorName} · {e.barcode} · {formatDisplayDateTime(e.createdAt)}</p>
                    </div>
                  </div>
                ))}
              </div> : <UnavailablePanel />}
            </ReportPanel>)}
          </div>
        )}
      </>)}
    </div>
  )
}
