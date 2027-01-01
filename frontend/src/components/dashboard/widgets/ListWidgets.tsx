import { approvalSource, approvalNavigationPath, pendingApprovalRowKey, pendingApprovalProgress, pendingApprovalTime, pendingApprovalAmountLabel, pendingApprovalAmount } from '@/lib/approvalBusiness'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { Link, useNavigate } from 'react-router-dom'
import {
  AlertTriangle, Truck, ScanLine, HandCoins, Wallet, ListTodo, Users, Building2, TriangleAlert, ChevronRight, ClipboardCheck,
} from 'lucide-react'
import { WidgetShell } from '../WidgetShell'
import { canOpenWorkbenchPath } from '@/lib/workbench'
import { money, EMPTY_HINT } from '../chartTheme'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { formatDisplayDate } from '@/lib/dateTime'
import { useWorkspaceStore } from '@/store/workspaceStore'
import type { AgingParty } from '@/api/payments'
import {
  useLowStock, useIncomingPurchases, useWarehouseOps, useAging,
  useRoleWorkbench, useSaleStats, usePurchaseStats, usePdaAnomaly,
  usePendingApprovalsBrief,
} from '@/hooks/useDashboard'

// 有界卡片内的滚动交给 WidgetShell 的 scrollBody；列表本身只管排布
const scroll = 'space-y-1'

// —— 低库存预警（dashboard.view）——
export function ListLowStock() {
  const { data, isLoading, error, refetch } = useLowStock(10)
  const { can } = usePermission()
  const canReplenish = can([PERMISSIONS.PROCUREMENT_PLAN_VIEW, PERMISSIONS.REPORT_VIEW])
  const navigate = useNavigate()
  const addTab = useWorkspaceStore(s => s.addTab)
  function openReplenishment(code: string, name: string) {
    if (!canReplenish) return
    const path = `/procurement?keyword=${encodeURIComponent(code || name)}`
    if (addTab({ key: path, title: '采购计划与补货', path })) navigate(path)
  }
  return (
    <WidgetShell loading={isLoading} error={error} onRetry={() => void refetch()} title="低库存预警" icon={AlertTriangle} tone="danger" scrollBody
      action={data && data.length > 0 ? <SoftStatusLabel label={`本卡 ${data.length} 项`} tone="danger" /> : undefined}>
      {!data?.length ? <p className={EMPTY_HINT}>暂无低库存商品</p> : (
        <div className={scroll}>
          <p className="pb-2 text-xs leading-5 text-muted-foreground">
            实物库存 ≤ 10，最多展示 20 项{canReplenish ? '；点击可直接进入补货建议。' : '。'}
          </p>
          {data.map((item, index) => (
            canReplenish ? (
              <button
                key={`${item.id}-${item.warehouseName}-${index}`}
                type="button"
                onClick={() => openReplenishment(item.code, item.name)}
                className="flex w-full flex-wrap items-center justify-between gap-2 dashboard-row-action border-b border-border px-1 py-3 text-left text-sm"
              >
                <div className="min-w-0 flex-1">
                  <span className="font-medium text-foreground">{item.name}</span>
                  <span className="mt-1 block text-xs text-muted-foreground">{item.code}</span>
                </div>
                <div className="flex shrink-0 flex-col items-end gap-1">
                  <span className="text-xs text-muted-foreground">{item.warehouseName}</span>
                  <SoftStatusLabel label={`${item.quantity} ${item.unit}`} tone="danger" />
                </div>
              </button>
            ) : (
              <div
                key={`${item.id}-${item.warehouseName}-${index}`}
                className="flex w-full flex-wrap items-center justify-between gap-2 border-b border-border px-1 py-3 text-left text-sm"
              >
                <div className="min-w-0 flex-1">
                  <span className="font-medium text-foreground">{item.name}</span>
                  <span className="mt-1 block text-xs text-muted-foreground">{item.code}</span>
                </div>
                <div className="flex shrink-0 flex-col items-end gap-1">
                  <span className="text-xs text-muted-foreground">{item.warehouseName}</span>
                  <SoftStatusLabel label={`${item.quantity} ${item.unit}`} tone="danger" />
                </div>
              </div>
            )
          ))}
        </div>
      )}
    </WidgetShell>
  )
}

// —— 到货看板（dashboard.view）——
export function BoardIncoming() {
  const { data, isLoading, error, refetch } = useIncomingPurchases()
  const { can } = usePermission()
  const canPurchase = can(PERMISSIONS.PURCHASE_ORDER_VIEW)
  const navigate = useNavigate()
  const addTab = useWorkspaceStore(s => s.addTab)
  const total = data ? data.dueToday.length + data.dueThisWeek.length + data.overdue.length : 0
  const cols = ([
    { key: 'overdue' as const, label: '已过预计日期', tone: 'text-destructive-ink' },
    { key: 'dueToday' as const, label: '预计今天到货', tone: 'text-warning-ink' },
    { key: 'dueThisWeek' as const, label: '未来 7 天', tone: 'text-foreground' },
  ])
  function openPurchase(id: number, orderNo: string) {
    if (!canPurchase) return
    const path = `/purchase/${id}`
    if (addTab({ key: path, title: orderNo, path })) navigate(path)
  }
  return (
    <WidgetShell loading={isLoading} error={error} onRetry={() => void refetch()} title="到货看板" icon={Truck} tone="warning" scrollBody
      action={data && data.overdue.length > 0 ? <SoftStatusLabel label={`${data.overdue.length} 单已过预计日期`} tone="danger" /> : undefined}>
      {total === 0 ? <p className={EMPTY_HINT}>近期无待到货采购单</p> : (
        <div className="dashboard-incoming-grid grid grid-cols-1 gap-4">
          <p className="col-span-full text-xs text-muted-foreground">按预计到货日分组，包含草稿和已提交的未收清采购单。</p>
          {cols.map(col => (
            <div key={col.key}>
              <p className={`mb-2 text-xs font-medium ${col.tone}`}>{col.label}（{data?.[col.key].length ?? 0}）</p>
              {!data?.[col.key].length ? <p className="text-xs text-muted-foreground">无</p> : (
                <div className="space-y-1">
                  {data[col.key].map(po => (
                    canPurchase ? (
                      <button
                        key={po.id}
                        type="button"
                        onClick={() => openPurchase(po.id, po.orderNo)}
                        className="block w-full dashboard-row-action border-b border-border px-1 py-2.5 text-left text-xs"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere] font-medium text-primary">{po.orderNo}</span>
                          <span className="shrink-0 text-muted-foreground">{formatDisplayDate(po.expectedDate)}</span>
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center justify-between gap-1.5">
                          <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere] text-muted-foreground">{po.supplierName}</span>
                          {(po.waitingSaleCount ?? 0) > 0 && (
                            <SoftStatusLabel label={`影响 ${po.waitingSaleCount} 单销售`} tone="warning" />
                          )}
                        </div>
                      </button>
                    ) : (
                      <div
                        key={po.id}
                        className="block w-full border-b border-border px-1 py-2.5 text-left text-xs"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere] font-medium text-foreground">{po.orderNo}</span>
                          <span className="shrink-0 text-muted-foreground">{formatDisplayDate(po.expectedDate)}</span>
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center justify-between gap-1.5">
                          <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere] text-muted-foreground">{po.supplierName}</span>
                          {(po.waitingSaleCount ?? 0) > 0 && (
                            <SoftStatusLabel label={`影响 ${po.waitingSaleCount} 单销售`} tone="warning" />
                          )}
                        </div>
                      </div>
                    )
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </WidgetShell>
  )
}

// 今日作业只取一次仓库运营汇总，人员明细由运营看板展示。
export function ListPdaPerf() {
  const { data, isLoading, error, refetch } = useWarehouseOps()
  const navigate = useNavigate()
  const addTab = useWorkspaceStore(s => s.addTab)
  const rows = [
    ['已出库任务', data?.summary.shippedToday],
    ['扫码次数', data?.summary.scanCount],
    ['扫码异常', data?.summary.errorCount],
    ['当前拣货中任务', data?.summary.pickingNow],
  ] as const
  const path = '/reports/warehouse-ops'
  return (
    <WidgetShell loading={isLoading} error={error} onRetry={() => void refetch()} title="今日仓库作业" icon={ScanLine} tone="info" scrollBody
      action={<button type="button" className="text-sm text-primary hover:underline" onClick={() => {
        if (addTab({ key: path, title: '仓库运营', path })) navigate(path)
      }}>查看仓库运营</button>}>
      <div className="grid grid-cols-2 gap-3">
        {rows.map(([label, count]) => <div key={label}>
          <p className="text-xs text-muted-foreground">{label}</p>
          <strong className="text-xl tabular-nums">{count ?? '—'}</strong>
        </div>)}
      </div>
    </WidgetShell>
  )
}

// —— 催收 / 催付 Top（payment.view）——
export function PartyTable({ parties, empty }: { parties: AgingParty[]; empty: string }) {
  if (parties.length === 0) return <p className={EMPTY_HINT}>{empty}</p>
  return (
    <div className="divide-y divide-border">
      {parties.map(p => <div key={p.partyName} className="py-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <p className="min-w-0 flex-1 whitespace-normal [overflow-wrap:anywhere] text-sm font-medium" title={p.partyName}>{p.partyName}</p>
          <strong className="text-sm tabular-nums">{money(p.amount)}</strong>
        </div>
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>逾期金额 <span className={p.overdueAmount > 0 ? 'font-medium text-destructive-ink' : ''}>{money(p.overdueAmount)}</span></span>
          {p.maxOverdueDays > 0 ? <SoftStatusLabel label={`最长逾期 ${p.maxOverdueDays} 天`} tone={p.maxOverdueDays > 90 ? 'danger' : 'warning'} /> : <span>未到期</span>}
        </div>
      </div>)}
    </div>
  )
}
export function ListCollectTop() {
  const { data, isLoading, error, refetch } = useAging()
  return (
    <WidgetShell loading={isLoading} error={error} onRetry={() => void refetch()} title="催收 Top（应收敞口）" icon={HandCoins} tone="info" scrollBody>
      <PartyTable parties={data?.receivable.topParties ?? []} empty="暂无应收敞口" />
    </WidgetShell>
  )
}
export function ListPayTop() {
  const { data, isLoading, error, refetch } = useAging()
  const navigate = useNavigate()
  const addTab = useWorkspaceStore(s => s.addTab)
  const path = '/payments/payable'
  const payable = data?.payable
  return (
    <WidgetShell loading={isLoading} error={error} onRetry={() => void refetch()} title="应付跟进" icon={Wallet} tone="warning" scrollBody
      action={<button type="button" className="text-sm text-primary hover:underline" onClick={() => {
        if (addTab({ key: path, title: '供应商账款', path })) navigate(path)
      }}>查看账款</button>}>
      {payable && <div className="mb-3">
        <p className="text-xs text-muted-foreground">未清应付 · {payable.totalCount} 笔</p>
        <strong className="text-xl tabular-nums">{money(payable.total)}</strong>
        <p className="mt-2 text-xs text-muted-foreground">按账龄逾期 {payable.overdueCount} 笔 · {money(payable.overdueAmount)}</p>
        <p className="mt-1 text-xs text-muted-foreground">未填到期日的账款按创建日计算账龄。</p>
      </div>}
      {!!payable?.topParties?.length && <h3 className="border-t border-border pt-3 text-sm font-medium">主要供应商 · 按未清余额排序</h3>}
      <PartyTable parties={payable?.topParties ?? []} empty="暂无应付明细" />
    </WidgetShell>
  )
}

// —— 角色工作台（report.view）——
export function BoardWorkbench() {
  const { can } = usePermission()
  const { data, isLoading, error, refetch } = useRoleWorkbench()
  const navigate = useNavigate()
  const addTab = useWorkspaceStore(s => s.addTab)
  const cards = (data?.sections ?? []).flatMap(s => s.cards).filter(c => c.count > 0).sort((a, b) => a.priorityRank - b.priorityRank).slice(0, 6)
  function go(path: string, title: string) { addTab({ key: path, title, path }); navigate(path) }
  return (
    <WidgetShell loading={isLoading} error={error} onRetry={() => void refetch()} title="待处理与关注" className={data && !error && !isLoading && cards.length === 0 ? 'dashboard-workbench-empty' : undefined} icon={ListTodo} tone="primary" scrollBody
      action={<div className="flex items-center gap-3">
        {data && data.summary.totalAlerts > 0 && <SoftStatusLabel label="有岗位关注事项" tone="warning" />}
        {canOpenWorkbenchPath('/approvals/pending', can) && <button type="button" className="text-sm text-primary hover:underline" onClick={() => go('/approvals/pending', '待我审批')}>进入审批中心</button>}
      </div>}>
      {cards.length === 0 ? <p className="text-sm text-muted-foreground">当前没有需要跟进的仓库或销售事项。</p> : (
        <div className="grid gap-x-4 gap-y-1 grid-cols-[repeat(auto-fit,minmax(min(100%,240px),1fr))]">
          {cards.map(c => (
            <button key={c.key} type="button" onClick={() => c.count > 1 ? go('/reports/role-workbench', '待办中心') : go(c.path, c.title)}
              className="flex w-full items-center gap-3 dashboard-row-action border-b border-border px-2 py-3 text-left">
              <SoftStatusLabel label={String(c.count)} tone={c.accent === 'rose' ? 'danger' : c.accent === 'amber' ? 'warning' : c.accent === 'emerald' ? 'success' : 'info'} />
              <div className="min-w-0 flex-1">
                <p className="min-w-0 whitespace-normal [overflow-wrap:anywhere] text-sm font-medium text-foreground">{c.title}</p>
                <p className="min-w-0 whitespace-normal [overflow-wrap:anywhere] text-xs text-muted-foreground">{c.description}</p>
              </div>
              <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
            </button>
          ))}
        </div>
      )}
    </WidgetShell>
  )
}

// —— Top 客户 / 供应商（report.view）——
export function ListTopCustomer() {
  const { data, isLoading, error, refetch } = useSaleStats()
  const rows = (data?.byCustomer ?? []).slice(0, 8)
  return (
    <WidgetShell loading={isLoading} error={error} onRetry={() => void refetch()} title="Top 客户（销售额）" icon={Users} tone="success" scrollBody>
      {rows.length === 0 ? <p className={EMPTY_HINT}>该区间内暂无销售</p> : (
        <div className={scroll}>
          {rows.map((c, i) => (
            <div key={c.customerName} className="flex items-center gap-3 border-b border-border px-1 py-3 text-sm">
              <span className="w-4 text-center text-xs font-bold text-muted-foreground">{i + 1}</span>
              <p className="min-w-0 flex-1 whitespace-normal [overflow-wrap:anywhere] font-medium text-foreground" title={c.customerName}>{c.customerName}</p>
              <span className="shrink-0 text-xs text-muted-foreground">{c.orderCount} 单</span>
              <span className="shrink-0 text-right tabular-nums font-semibold text-foreground">{money(c.totalAmount)}</span>
            </div>
          ))}
        </div>
      )}
    </WidgetShell>
  )
}
export function ListTopSupplier() {
  const { data, isLoading, error, refetch } = usePurchaseStats()
  const rows = (data?.bySupplier ?? []).slice(0, 8)
  return (
    <WidgetShell loading={isLoading} error={error} onRetry={() => void refetch()} title="Top 供应商（采购额）" icon={Building2} tone="warning" scrollBody>
      {rows.length === 0 ? <p className={EMPTY_HINT}>该区间内暂无采购</p> : (
        <div className={scroll}>
          {rows.map((s, i) => (
            <div key={s.supplierName} className="flex items-center gap-3 border-b border-border px-1 py-3 text-sm">
              <span className="w-4 text-center text-xs font-bold text-muted-foreground">{i + 1}</span>
              <p className="min-w-0 flex-1 whitespace-normal [overflow-wrap:anywhere] font-medium text-foreground" title={s.supplierName}>{s.supplierName}</p>
              <span className="shrink-0 text-xs text-muted-foreground">{s.orderCount} 单</span>
              <span className="shrink-0 text-right tabular-nums font-semibold text-foreground">{money(s.totalAmount)}</span>
            </div>
          ))}
        </div>
      )}
    </WidgetShell>
  )
}

// —— 待我审批（approval.task.view）——
export function ListPendingApprovals() {
  const { can } = usePermission()
  const { data, isLoading, error, refetch } = usePendingApprovalsBrief()
  const navigate = useNavigate()
  const addTab = useWorkspaceStore(s => s.addTab)
  const list = data?.list ?? []
  const total = data?.pagination.total ?? 0
  function go(path: string, title: string) { addTab({ key: path, title, path }); navigate(path) }
  return (
    <WidgetShell loading={isLoading} error={error} onRetry={() => void refetch()} title="待我审批" icon={ClipboardCheck} tone={total ? 'warning' : 'primary'} scrollBody
      className={!isLoading && !error && !total ? 'dashboard-workbench-empty' : undefined}
      action={total > 0 ? <SoftStatusLabel label={`${total} 件待办`} tone="warning" /> : undefined}>
      {list.length === 0 ? <p className="text-sm text-muted-foreground">暂无待你审批的单据</p> : (
        <div className="space-y-1">
          {list.slice(0, 5).map(item => (
            <button
              key={pendingApprovalRowKey(item)}
              type="button"
              disabled={!approvalSource(item.bizType, item.bizId, can).path}
              title={approvalSource(item.bizType, item.bizId, can).reason || undefined}
              onClick={() => { const source = approvalSource(item.bizType, item.bizId, can); if (source.path) go(approvalNavigationPath(source.path, useWorkspaceStore.getState().tabs), source.label) }}
              className="flex w-full items-center gap-3 dashboard-row-action border-b border-border px-2 py-3 text-left disabled:cursor-not-allowed disabled:opacity-50"
            >
              <SoftStatusLabel label={approvalSource(item.bizType, item.bizId, can).label} tone="info" />
              <div className="min-w-0 flex-1">
                <p className="min-w-0 whitespace-normal [overflow-wrap:anywhere] text-sm font-medium text-foreground">{item.no || `#${item.bizId}`}</p>
                <p className="min-w-0 whitespace-normal [overflow-wrap:anywhere] text-xs text-muted-foreground">
                  {item.title || '—'} · {item.applicantName} · {pendingApprovalAmountLabel(item)} {pendingApprovalAmount(item)}
                  {approvalSource(item.bizType, item.bizId, can).reason && <span className="block">{approvalSource(item.bizType, item.bizId, can).reason}</span>}
                </p>
              </div>
              <div className="shrink-0 text-right">
                <p className="text-xs text-muted-foreground">{pendingApprovalProgress(item)}</p>
                <p className="text-xs text-muted-foreground">{pendingApprovalTime(item).label} {pendingApprovalTime(item).value ? formatDisplayDate(pendingApprovalTime(item).value) : '未记录'}</p>
              </div>
              <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
            </button>
          ))}
        </div>
      )}
      {canOpenWorkbenchPath('/approvals/pending', can) && total > 5 && (
        <Link to="/approvals/pending" className="dashboard-row-action mt-2 block w-full px-2 py-2 text-sm text-primary">
          查看全部 {total} 件待办
        </Link>
      )}
    </WidgetShell>
  )
}

// —— 异常扫码分析（scan.log.view）——
export function ListAnomaly() {  const { data, isLoading, error, refetch } = usePdaAnomaly()
  const reasons = data?.byReason ?? []
  return (
    <WidgetShell loading={isLoading} error={error} onRetry={() => void refetch()} title="异常扫码分析（近 30 天）" icon={TriangleAlert} tone="danger" scrollBody>
      <div className="grid grid-cols-3 divide-x divide-border border-b border-border pb-3">
        <div className="min-w-0 px-2 py-2">
          <p className="text-xs text-muted-foreground">扫码总数</p>
          <p className="mt-0.5 text-xl font-semibold tabular-nums text-foreground">{data?.summary.totalScans ?? '—'}</p>
        </div>
        <div className="min-w-0 px-2 py-2">
          <p className="text-xs text-muted-foreground">异常数</p>
          <p className="mt-0.5 text-xl font-semibold tabular-nums text-destructive-ink">{data?.summary.totalErrors ?? '—'}</p>
        </div>
        <div className="min-w-0 px-2 py-2">
          <p className="text-xs text-muted-foreground">异常率</p>
          <p className="mt-0.5 text-xl font-semibold tabular-nums text-warning-ink">{data?.summary.errorRate ?? '—'}</p>
        </div>
      </div>
      {reasons.length > 0 ? (
        <div className="mt-3 space-y-1">
          <p className="mb-1 text-xs font-medium text-muted-foreground">异常原因分布</p>
          {reasons.slice(0, 5).map(r => (
            <div key={r.reason} className="flex items-center justify-between rounded-lg px-2 py-1 text-sm">
              <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere] text-foreground">{r.reason}</span>
              <SoftStatusLabel label={`${r.count} 次`} tone="danger" />
            </div>
          ))}
        </div>
      ) : <p className="mt-4 text-center text-sm text-muted-foreground">近 30 天无异常扫码记录</p>}
    </WidgetShell>
  )
}
