import { useNavigate } from 'react-router-dom'
import { SectionCard } from '@/components/shared/SectionCard'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { Button } from '@/components/ui/button'
import { money } from '@/lib/format'
import { formatDisplayDate } from '@/lib/dateTime'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { useWorkspaceStore } from '@/store/workspaceStore'
import { buildWorkspaceTabRegistration } from '@/router/workspaceRouteMeta'
import { resolveRouteTitle } from '@/router/routeDefinitions'
import type { SaleOrder } from '@/types/sale'

const RETURN_STATUS: Record<number, { label: string; tone: 'draft' | 'active' | 'success' | 'danger' }> = {
  1: { label: '草稿', tone: 'draft' },
  2: { label: '已确认', tone: 'active' },
  3: { label: '已执行', tone: 'success' },
  4: { label: '已取消', tone: 'danger' },
}

const REFUND_STATUS: Record<number, { label: string; tone: 'draft' | 'active' | 'success' | 'danger' }> = {
  1: { label: '草稿', tone: 'draft' },
  2: { label: '已确认', tone: 'active' },
  3: { label: '已完成', tone: 'success' },
  4: { label: '已取消', tone: 'danger' },
}

const RECEIVABLE_STATUS: Record<number, { label: string; tone: 'draft' | 'active' | 'success' }> = {
  1: { label: '未收款', tone: 'draft' },
  2: { label: '部分收款', tone: 'active' },
  3: { label: '已结清', tone: 'success' },
}

export function SaleOrderClosureCard({ order }: { order: SaleOrder }) {
  const navigate = useNavigate()
  const addTab = useWorkspaceStore(s => s.addTab)
  const { can } = usePermission()

  const ar = order.receivableSummary ?? null
  const returns = order.saleReturns ?? []
  const invoices = order.invoices ?? []
  const refunds = order.refundOrders ?? []

  if (!ar && !returns.length && !invoices.length && !refunds.length) return null

  function openTarget(pathname: string, search = '', customTitle?: string) {
    const target = buildWorkspaceTabRegistration(pathname, search)
    addTab({ ...target, title: customTitle || resolveRouteTitle(pathname) || '详情' })
    navigate(target.path)
  }

  return (
    <SectionCard title="财务与售后闭环" compact contentClassName="p-3 space-y-3">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4 text-sm">
        {/* 应收回款 */}
        <div className="rounded-md border border-border bg-muted/20 p-3 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">应收账款</span>
            {ar && (
              <SoftStatusLabel
                label={RECEIVABLE_STATUS[ar.status]?.label ?? String(ar.status)}
                tone={RECEIVABLE_STATUS[ar.status]?.tone ?? 'draft'}
              />
            )}
          </div>
          {ar ? (
            <div className="space-y-0.5 text-xs tabular-nums">
              <div className="flex justify-between"><span className="text-muted-foreground">应收总额</span><span className="font-medium">{money(ar.totalAmount)}</span></div>
              <div className="flex justify-between"><span className="text-muted-foreground">已收金额</span><span className="text-success-ink">{money(ar.paidAmount)}</span></div>
              <div className="flex justify-between"><span className="text-muted-foreground">待收余额</span><span className={ar.balance > 0 ? 'font-semibold text-warning-ink' : 'text-muted-foreground'}>{money(ar.balance)}</span></div>
              {ar.dueDate && <div className="flex justify-between"><span className="text-muted-foreground">到期日</span><span>{formatDisplayDate(ar.dueDate)}</span></div>}
              {can(PERMISSIONS.PAYMENT_VIEW) && (
                ar.settlementType === 2 ? (
                  <Button size="sm" variant="link" className="h-auto p-0 pt-1 text-xs" onClick={() => openTarget('/reports/reconciliation/receivable', '', '月结应收对账')}>
                    查看月结对账
                  </Button>
                ) : (
                  <Button size="sm" variant="link" className="h-auto p-0 pt-1 text-xs" onClick={() => openTarget('/payments/receivable', `?docNo=${encodeURIComponent(order.orderNo)}`)}>
                    查看应收账款
                  </Button>
                )
              )}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">尚未生成应收账款</p>
          )}
        </div>

        {/* 销售退货 */}
        <div className="rounded-md border border-border bg-muted/20 p-3 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">关联销售退货</span>
            <span className="text-xs tabular-nums text-muted-foreground">{returns.length} 单</span>
          </div>
          {returns.length > 0 ? (
            <div className="space-y-1">
              {returns.slice(0, 4).map(sr => {
                const st = RETURN_STATUS[sr.status] ?? { label: String(sr.status), tone: 'draft' as const }
                return (
                  <div key={sr.id} className="flex items-center justify-between gap-1 text-xs">
                    {can(PERMISSIONS.RETURN_ORDER_VIEW) ? (
                      <Button size="sm" variant="link" className="h-auto p-0 font-mono text-xs" onClick={() => openTarget(`/returns/sale/${sr.id}`, '', sr.returnNo)}>
                        {sr.returnNo}
                      </Button>
                    ) : <span className="font-mono">{sr.returnNo}</span>}
                    <div className="flex items-center gap-1 shrink-0">
                      <span className="tabular-nums">{money(sr.totalAmount)}</span>
                      <SoftStatusLabel label={st.label} tone={st.tone} />
                    </div>
                  </div>
                )
              })}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">暂无销售退货记录</p>
          )}
        </div>

        {/* 销项发票 */}
        <div className="rounded-md border border-border bg-muted/20 p-3 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">销项发票</span>
            <span className="text-xs tabular-nums text-muted-foreground">{invoices.length} 张</span>
          </div>
          {invoices.length > 0 ? (
            <div className="space-y-1 text-xs">
              {invoices.slice(0, 4).map(inv => (
                <div key={inv.id} className="flex items-center justify-between gap-1">
                  <span className="font-mono break-all">{inv.invoiceNo || `#${inv.id}`}</span>
                  <div className="flex items-center gap-1 shrink-0">
                    <span className="tabular-nums">{money(inv.amountWithTax)}</span>
                    <SoftStatusLabel label={inv.status === 2 ? '已红冲' : '已开具'} tone={inv.status === 2 ? 'danger' : 'success'} />
                  </div>
                </div>
              ))}
              {can(PERMISSIONS.INVOICE_VIEW) && (
                <Button size="sm" variant="link" className="h-auto p-0 pt-1 text-xs" onClick={() => openTarget('/accounting/invoices', `?invoiceType=2&keyword=${encodeURIComponent(order.orderNo)}`)}>
                  查看发票台账
                </Button>
              )}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">暂未登记销项发票</p>
          )}
        </div>

        {/* 客户退款单 */}
        <div className="rounded-md border border-border bg-muted/20 p-3 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">客户退款单</span>
            <span className="text-xs tabular-nums text-muted-foreground">{refunds.length} 单</span>
          </div>
          {refunds.length > 0 ? (
            <div className="space-y-1 text-xs">
              {refunds.slice(0, 4).map(rf => {
                const st = REFUND_STATUS[rf.status] ?? { label: String(rf.status), tone: 'draft' as const }
                return (
                  <div key={rf.id} className="flex items-center justify-between gap-1">
                    <span className="font-mono">{rf.refundNo}</span>
                    <div className="flex items-center gap-1 shrink-0">
                      <span className="tabular-nums">{money(rf.amount)}</span>
                      <SoftStatusLabel label={st.label} tone={st.tone} />
                    </div>
                  </div>
                )
              })}
              {can(PERMISSIONS.REFUND_ORDER_VIEW) && (
                <Button size="sm" variant="link" className="h-auto p-0 pt-1 text-xs" onClick={() => openTarget('/refunds', `?saleOrderNo=${encodeURIComponent(order.orderNo)}`)}>
                  查看客户退款单
                </Button>
              )}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">暂无退款记录</p>
          )}
        </div>
      </div>
    </SectionCard>
  )
}
