import { useQuery } from '@tanstack/react-query'
import { AlertTriangle, CheckCircle2, ChevronRight, ClipboardList, Warehouse } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import { getInboundProgress, getOutboundProgress, getRecentChecks } from '@/api/dashboardOperations'
import { getNotificationsApi } from '@/api/notifications'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { useActiveWorkspaceTab } from '@/hooks/useActiveWorkspaceTab'
import { usePermission } from '@/hooks/usePermission'
import { normalizeNotifications } from '@/lib/notifications'
import { PERMISSIONS as P } from '@/lib/permission-codes'
import { canOpenWorkbenchPath } from '@/lib/workbench'
import { useWorkspaceStore } from '@/store/workspaceStore'
import { INBOUND_STATUS_LABEL } from '@/types/inbound-tasks'
import { WidgetShell } from '../WidgetShell'

function useOpen() {
  const navigate = useNavigate()
  const addTab = useWorkspaceStore(s => s.addTab)
  return (path: string, title: string) => {
    if (addTab({ key: path, path, title })) navigate(path)
  }
}

function useRefresh() {
  const active = useActiveWorkspaceTab()
  return { enabled: active, refetchInterval: active ? 60_000 : false } as const
}

const stages = [
  ['picking', '拣货中'], ['sorting', '待分拣'], ['checking', '待复核'],
  ['packing', '待打包'], ['shipping', '待出库'],
] as const

function InboundProgress() {
  const open = useOpen()
  const { data, error, refetch } = useQuery({
    queryKey: ['inbound-tasks', 'dashboard-progress'], queryFn: ({ signal }) => getInboundProgress(signal), ...useRefresh(),
  })
  return <section>
    <h3 className="mb-1 text-xs font-medium text-muted-foreground">收货订单 · 待收货含草稿</h3>
    {error ? <QueryErrorState compact error={error} onRetry={() => void refetch()} /> :
      <div className="dashboard-inbound grid grid-cols-[repeat(auto-fit,minmax(min(100%,96px),1fr))] gap-1">
        {data?.map(({ status, count }) =>
          <button type="button" key={status} className="dashboard-row-action flex flex-col gap-1 px-1 py-1 text-left"
            onClick={() => open('/inbound-tasks?status=' + status + '&range=all', '收货订单')}>
            <span className="flex items-center gap-1 text-sm">{INBOUND_STATUS_LABEL[status]}<ChevronRight className="size-3 text-muted-foreground" aria-hidden /></span>
            <strong className="text-xl tabular-nums text-primary">{count}</strong>
          </button>) ?? <span className="py-2 text-sm text-muted-foreground">正在加载收货进度…</span>}
      </div>}
  </section>
}

function OutboundProgress() {
  const { data, error, refetch } = useQuery({
    queryKey: ['warehouse-tasks', 'dashboard-progress'], queryFn: ({ signal }) => getOutboundProgress(signal), ...useRefresh(),
  })
  const peak = Math.max(1, ...stages.map(([key]) => data?.[key] ?? 0))
  return <section>
    <h3 className="mb-2 text-xs font-medium text-muted-foreground">出库任务量{data && data.urgent > 0 && <span className="ml-3 text-warning-ink">加急 {data.urgent} 单</span>}</h3>
    {error ? <QueryErrorState compact error={error} onRetry={() => void refetch()} /> :
      <div className="dashboard-outbound grid grid-cols-[repeat(auto-fit,minmax(min(100%,56px),1fr))] gap-1">
        {stages.map(([key, label]) => <div className="px-1 py-1" key={key}>
          <div className="text-sm">{label}</div>
          <strong className="mt-1 block text-xl tabular-nums">{data?.[key] ?? '—'}</strong>
          {data && <div aria-hidden className="mt-2 h-1 rounded bg-muted">
            <div className="h-full rounded bg-primary" style={{ width: `${(data[key] ?? 0) / peak * 100}%` }} />
          </div>}
        </div>)}
      </div>}
  </section>
}

export function BoardWarehouse() {
  const { can } = usePermission()
  const open = useOpen()
  return <WidgetShell title="仓库进度" icon={Warehouse} scrollBody
    action={can(P.PICKING_WAVE_VIEW) && <button type="button" className="text-sm text-primary hover:underline" onClick={() => open('/picking-waves', '批次拣货')}>查看批次</button>}>
    <div className="space-y-4">
      {can(P.INBOUND_ORDER_VIEW) && <InboundProgress />}
      {can(P.WAREHOUSE_TASK_VIEW) && <OutboundProgress />}
    </div>
  </WidgetShell>
}

export function BoardChecks() {
  const open = useOpen()
  const { data, error, isLoading, refetch } = useQuery({
    queryKey: ['stockcheck', 'dashboard-recent'], queryFn: ({ signal }) => getRecentChecks(signal), ...useRefresh(),
  })
  return <WidgetShell title="库存盘点" icon={ClipboardList} loading={isLoading} error={error} onRetry={() => void refetch()} scrollBody
    action={<button type="button" className="text-sm text-primary hover:underline" onClick={() => open('/stockcheck', '库存盘点')}>查看全部</button>}>
    {data?.list.length ? data.list.slice(0, 5).map(row =>
      <button type="button" key={row.id} onClick={() => open('/stockcheck?openId=' + row.id, '库存盘点')}
        className="dashboard-row-action flex w-full items-center gap-3 border-b border-border px-2 py-2 text-left">
        <span className="min-w-0 flex-1 break-words text-sm font-medium text-primary">{row.checkNo}
          <span className="block text-xs font-normal text-muted-foreground">{row.warehouseName}</span>
        </span>
        <span className="text-sm">{row.statusName}</span><ChevronRight className="size-4 text-muted-foreground" aria-hidden />
      </button>) : <p className="dashboard-clear">暂无盘点单</p>}
  </WidgetShell>
}

const operationCodes = new Set([
  'PRINT_FAILED', 'INBOUND_PRINT_FAILED', 'INBOUND_PUTAWAY_TIMEOUT', 'OUTBOUND_PRINT_FAILED',
  'LOGISTICS_PRINT_FAILED', 'WAVE_STALE_PICKING', 'WAVE_STALE_SORTING', 'PENDING_PICK_SHORTAGES',
  'ARRIVAL_READY_SALES', 'PENDING_TRANSFER', 'STALE_STOCK',
])

export function BoardAlerts() {
  const { can } = usePermission()
  const open = useOpen()
  const refresh = useRefresh()
  const { data, error, isLoading, refetch } = useQuery({
    queryKey: ['notifications'], queryFn: getNotificationsApi, ...refresh, enabled: refresh.enabled && can(P.DASHBOARD_VIEW),
  })
  const alerts = normalizeNotifications(can(P.DASHBOARD_VIEW) ? data?.items ?? [] : []).filter(item =>
    operationCodes.has(item.code ?? '') && canOpenWorkbenchPath(item.path, can))
  return <WidgetShell title="作业提醒" icon={AlertTriangle} tone={alerts.length ? 'warning' : 'info'} className={alerts.length ? undefined : 'dashboard-workbench-empty'}
    loading={isLoading} error={error} onRetry={() => void refetch()} scrollBody>
    {alerts.length ? alerts.map(item =>
      <button type="button" key={item.dedupeKey} onClick={() => open(item.path, '作业提醒')}
        data-severity={item.type} className="dashboard-alert dashboard-row-action flex w-full items-center gap-3 border-b border-border px-2 py-3 text-left text-sm">
        <span className="min-w-0 flex-1 break-words">{item.text}</span>
        <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      </button>) : <p className="dashboard-clear"><CheckCircle2 aria-hidden />暂无新的作业提醒</p>}
  </WidgetShell>
}
