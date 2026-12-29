import { Boxes, Wallet, ShoppingCart, ClipboardList, Truck, ScanLine, HandCoins, CreditCard, Landmark, Gauge } from 'lucide-react'
import { StatTile } from '../StatTile'
import { money } from '../chartTheme'
import { creditAmount, qty } from '@/lib/format'
import { hasQuantityPrecision } from '@/lib/qtyStep'
import { formatQtyWithUnit, type UnitTotal } from '@/lib/unitSummary'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import type { DashboardSummary } from '@/types/dashboard'
import {
  useDashboardSummary, useWarehouseOps, useAging, useFinanceDashboard, useCreditWarning,
} from '@/hooks/useDashboard'

// KPI 磁贴：薄组件，各自取数后交给通用 StatTile 渲染。同源磁贴共用一个 hook（同 queryKey），
// React Query 自动去重——一行 5 个库存 KPI 只发一次 /dashboard/summary。

// —— 库存 / 单据（dashboard.view）——
function StockQuantities({ groups }: { groups: UnitTotal[] }) {
  return <Dialog>
    <DialogTrigger asChild>
      <Button type="button" variant="link" size="sm" className="h-6 p-0 text-xs">查看数量明细</Button>
    </DialogTrigger>
    <DialogContent className="fc-form-dialog max-w-sm">
      <DialogHeader description="按可见仓库汇总，不同基本单位分别列示。">
        <DialogTitle>库存数量明细</DialogTitle>
      </DialogHeader>
      <dl className="fc-form-dialog-body max-h-[55vh] divide-y overflow-y-auto">
        {groups.map(group => <div key={group.unit} className="flex items-baseline justify-between gap-4 py-2 text-sm">
          <dt className="min-w-0 [overflow-wrap:anywhere]">{group.unit}</dt>
          <dd className="font-medium tabular-nums">{qty(group.qty)}</dd>
        </div>)}
      </dl>
    </DialogContent>
  </Dialog>
}

function stockSummary(data?: DashboardSummary) {
  if (!data) return { value: '—' }
  const unitError = { value: '单位待核', hint: '请核对商品基本单位' }
  const qtyError = { value: '数量待核', hint: '请核对库存总览' }
  if (!Array.isArray(data.unitTotals)) return unitError
  const groups: UnitTotal[] = []
  const seen = new Set<string>()
  let sum = 0
  for (const row of data.unitTotals) {
    if (typeof row?.unit !== 'string' || !row.unit.trim() || seen.has(row.unit.trim())) return unitError
    if (typeof row.qty !== 'number' || row.qty <= 0 || !hasQuantityPrecision(row.qty)) return qtyError
    seen.add(row.unit.trim())
    sum += Math.round(row.qty * 100)
    groups.push({ unit: row.unit, qty: row.qty })
  }
  if (!Number.isSafeInteger(sum) || !hasQuantityPrecision(data.totalQty) || sum !== Math.round(data.totalQty * 100)
      || !Number.isSafeInteger(data.totalSkus) || data.totalSkus < groups.length || (!groups.length && data.totalSkus > 0)) return qtyError
  if (!groups.length) return { value: '0', hint: '可见仓库暂无库存' }
  const text = groups.length <= 2 ? groups.map(row => formatQtyWithUnit(row.qty, row.unit)).join(' · ') : ''
  if (text && text.length <= 14) return { value: text, hint: groups.length === 1 ? '可见仓库合计' : '按基本单位汇总' }
  return { value: groups.length === 1 ? qty(groups[0].qty) : `${groups.length} 种单位`, hint: <StockQuantities groups={groups} /> }
}

export function KpiTotalQty() {
  const { data, isLoading, error, refetch } = useDashboardSummary()
  return <StatTile label="库存数量" {...stockSummary(data)} icon={Boxes} tone="info" loading={isLoading} error={error} onRetry={() => void refetch()} />
}
export function KpiTotalValue() {
  const { data, isLoading, error, refetch } = useDashboardSummary()
  return <StatTile label="库存总价值" value={money(data?.totalValue)} hint="按不含税成本估算" icon={Wallet} tone="primary" loading={isLoading} error={error} onRetry={() => void refetch()} />
}
export function KpiPendingPurchase() {
  const { data, isLoading, error, refetch } = useDashboardSummary()
  const n = data?.pendingPurchaseOrders ?? 0
  return <StatTile label="待处理采购" value={data?.pendingPurchaseOrders ?? '—'} hint="草稿 + 已提交" icon={ShoppingCart} tone={n > 0 ? 'warning' : 'primary'} trend={n > 0 ? 'up' : undefined} loading={isLoading} error={error} onRetry={() => void refetch()} />
}
export function KpiPendingSale() {
  const { data, isLoading, error, refetch } = useDashboardSummary()
  const n = data?.pendingSaleOrders ?? 0
  return <StatTile label="待处理销售" value={data?.pendingSaleOrders ?? '—'} hint="待占库 + 部分占库 + 已占库" icon={ClipboardList} tone={n > 0 ? 'warning' : 'primary'} trend={n > 0 ? 'up' : undefined} loading={isLoading} error={error} onRetry={() => void refetch()} />
}

// —— 今日作业（report.view）——
export function KpiShippedToday() {
  const { data, isLoading, error, refetch } = useWarehouseOps()
  return <StatTile label="今日出库" value={data?.summary.shippedToday ?? '—'} hint="单已出库" icon={Truck} tone="success" loading={isLoading} error={error} onRetry={() => void refetch()} />
}
export function KpiScanToday() {
  const { data, isLoading, error, refetch } = useWarehouseOps()
  return <StatTile label="今日扫码量" value={data?.summary.scanCount ?? '—'} hint={data?.summary.pickQty == null ? '次扫描操作' : `拣货 ${data.summary.pickQty.toFixed(0)} 件`} icon={ScanLine} tone="info" loading={isLoading} error={error} onRetry={() => void refetch()} />
}

// —— 账款 / 资金（payment.view / finance.account.view）——
export function KpiReceivable() {
  const { data, isLoading, error, refetch } = useAging()
  const s = data?.receivable
  return <StatTile label="未清应收" value={s ? money(s.total) : '—'} hint={s ? `${s.totalCount} 笔未收回` : '加载应收余额'} icon={HandCoins} tone="info" loading={isLoading} error={error} onRetry={() => void refetch()} />
}
export function KpiPayable() {
  const { data, isLoading, error, refetch } = useAging()
  const s = data?.payable
  return <StatTile label="应付敞口" value={s ? money(s.total) : '—'} hint={s && s.overdueAmount > 0 ? `逾期 ${money(s.overdueAmount)}` : `${s?.totalCount ?? 0} 笔待支付`} icon={CreditCard} tone={s && s.overdueAmount > 0 ? 'warning' : 'primary'} loading={isLoading} error={error} onRetry={() => void refetch()} />
}
export function KpiAccountBalance() {
  const { data, isLoading, error, refetch } = useFinanceDashboard()
  return <StatTile label="账户余额合计" value={data ? money(data.summary.totalBalance) : '—'} hint={data ? `${data.summary.accountCount} 个启用账户` : undefined} icon={Landmark} tone="primary" loading={isLoading} error={error} onRetry={() => void refetch()} />
}

// —— 授信预警（sale.credit.view）——
export function KpiCreditWarning() {
  const { data, isLoading, error, refetch } = useCreditWarning()
  const over = data?.overCount ?? 0
  const high = data?.highRiskCount ?? 0
  const top = data?.top?.find(row => row.over) ?? data?.top?.[0]
  let hint = high > 0 ? '已用授信达到额度的 90%' : `${data?.totalCustomers ?? 0} 家客户在用信`
  if (top?.over) hint = `${top.customerName} 超出 ${creditAmount(top.overAmount ?? top.used - top.creditLimit)}`
  else if (top && top.usageRatePct != null && !over && !high) hint = `${top.customerName} ${top.usageRatePct}%`
  return <StatTile label="授信预警" value={over > 0 ? `${over} 家超限` : high > 0 ? `${high} 家接近额度` : '正常'} hint={hint} icon={Gauge} tone={over > 0 ? 'danger' : (high > 0 ? 'warning' : 'success')} loading={isLoading} error={error} onRetry={() => void refetch()} />
}
