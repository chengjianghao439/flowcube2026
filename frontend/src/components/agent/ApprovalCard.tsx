import { useEffect, useId, useState, type ReactNode } from 'react'
import { AlertTriangle, CheckCircle2, Clock, Download, ExternalLink, Eye, EyeOff, Loader2, Pencil, RefreshCw, ShieldCheck, XCircle } from 'lucide-react'
import { downloadProposalDraft, getProposalPurchasePricesApi } from '@/api/assistant'
import { Button } from '@/components/ui/button'
import { useAuthStore } from '@/store/authStore'
import { useCompanyStore } from '@/store/companyStore'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { TableScrollDescription } from '@/components/shared/TableScrollDescription'
import { useTableScroll } from '@/components/shared/useTableScroll'
import type { StatusTone } from '@/lib/statusTone'
import { toast } from '@/lib/toast'
import type { AgentProposal, AgentProposalPreview } from './types'
import { needsIssuePreview } from './proposalActions'

interface ApprovalCardProps {
  proposal: AgentProposal
  busy?: boolean
  compact?: boolean
  onApprove?: (proposal: AgentProposal) => void
  onReject?: (proposal: AgentProposal) => void
  original?: AgentProposal
  onRevise?: (proposal: AgentProposal) => void
  onRecover?: (proposal: AgentProposal) => void
  onNavigate?: (route: string) => void
}

const STATUS_META: Record<string, { label: string; tone: StatusTone }> = {
  pending_confirm: { label: '待你确认', tone: 'warning' },
  confirmed: { label: '已确认', tone: 'info' },
  executing: { label: '执行中…', tone: 'active' },
  verifying: { label: '回查验证中…', tone: 'active' },
  result_unknown: { label: '结果待核对', tone: 'warning' },
  unverified: { label: '已保存，待核验', tone: 'warning' },
  hidden: { label: '明细已隐藏', tone: 'draft' },
  succeeded: { label: '已保存核验', tone: 'success' },
  failed: { label: '未成功', tone: 'danger' },
  rejected: { label: '已取消', tone: 'draft' },
  expired: { label: '预览已过期', tone: 'draft' },
  escalated: { label: '已升级审批', tone: 'info' },
}

function visibleAlerts(preview: AgentProposalPreview, pending: boolean) {
  return (preview.alerts || []).flatMap(alert => {
    // 旧回执没有提醒类型。只匹配当时系统生成的整条文案，不能按关键词移除业务提醒。
    const oldUpdate = !alert.kind && alert.title === '提交前发现业务数据已变动'
      && alert.detail === '价格、可用量、余额或单据状态自上次预览后发生变化，已为您更新最新明细，请核对新版后再次确认。'
    const oldExpiry = !alert.kind && alert.title === '确认预览已过期并自动刷新'
      && alert.detail === '原预览超过有效期，已按当前最新价格/库存/余额重新试算，请再次核对后点击确认。'
    if (oldUpdate) return pending ? [{ ...alert, title: '确认预览已更新', detail: '请核对新版后再次确认。' }] : []
    if (pending) return [alert]
    if (oldExpiry || alert.kind === 'preview_refresh') return []
    // 已核实的变更保留在历史卡中，仅移除待确认时的操作指引。
    return alert.kind === 'preview_change' ? [{ ...alert, detail: '' }] : [alert]
  })
}

function PreviewTable({ children }: { children: ReactNode }) {
  const { scrollRef, scrollable } = useTableScroll()
  const hintId = useId()
  return (
    <div>
      {scrollable && <TableScrollDescription id={hintId} />}
      <div className="fc-table-edges relative min-w-0 max-w-full">
        <div
          ref={scrollRef}
          role="region"
          aria-label="确认卡明细"
          aria-describedby={scrollable ? hintId : undefined}
          tabIndex={scrollable ? 0 : undefined}
          className="overflow-x-auto rounded-lg border border-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {children}
        </div>
      </div>
    </div>
  )
}

// 进价只存在当前确认卡中。切换预览、收起或离开窗口后，下次查看重新向服务端申请。
function usePriceReview(proposal: AgentProposal) {
  const [review, setReview] = useState<{
    controller?: AbortController
    denied?: boolean
    preview?: AgentProposalPreview
    error?: string
  } | null>(null)
  const controller = review?.controller
  useEffect(() => {
    if (!controller) return
    const close = () => {
      controller.abort()
      setReview(null)
    }
    const offAuth = useAuthStore.subscribe((state, prev) => {
      if (state.sessionGeneration !== prev.sessionGeneration || state.user !== prev.user) close()
    })
    const offCompany = useCompanyStore.subscribe((state, prev) => {
      if (state.companyId !== prev.companyId) close()
    })
    window.addEventListener('blur', close)
    document.addEventListener('visibilitychange', close)
    return () => {
      controller.abort()
      offAuth()
      offCompany()
      window.removeEventListener('blur', close)
      document.removeEventListener('visibilitychange', close)
    }
  }, [controller])

  const toggle = async () => {
    if (review?.preview) return setReview(null)
    const request = new AbortController()
    setReview({ controller: request })
    try {
      const data = await getProposalPurchasePricesApi(proposal.id, proposal.revision, request.signal)
      if (request.signal.aborted) return
      if (data.id !== proposal.id || data.revision !== proposal.revision || !data.preview) {
        setReview({ controller: request, error: '采购草稿已更新，请刷新对话后重试。' })
        return
      }
      setReview({ controller: request, preview: data.preview })
    } catch (error) {
      if (request.signal.aborted) return
      const denied = error && typeof error === 'object' && 'status' in error && error.status === 403
      setReview(denied ? { denied: true } : { error: '暂时无法查看进价，请刷新对话后重试。' })
    }
  }
  return { toggle, preview: review?.preview, error: review?.error, denied: review?.denied, loading: !!controller && !review?.preview && !review?.error }
}

function previewChanges(original: AgentProposalPreview | undefined | null, next: AgentProposalPreview) {
  const changes: string[] = []
  for (const f of next.summaryFields || []) {
    const before = original?.summaryFields?.find(s => s.label === f.label)?.value
    if (before !== f.value) changes.push(f.label + ' ' + (before || '—') + ' → ' + f.value)
  }
  const previous = original?.table?.rows || []
  const rows = next.table?.rows || []
  const columns = next.table?.columns || []
  for (let i = 0; i < Math.max(rows.length, previous.length); i++) {
    const changed = columns.filter(c => c.key !== 'unitPrice' && c.key !== 'amount' && previous[i]?.[c.key] !== rows[i]?.[c.key])
    if (changed.length) changes.push('第 ' + (i + 1) + ' 行 ' + changed.map(c =>
      c.label + ' ' + (previous[i]?.[c.key] ?? '—') + ' → ' + (rows[i]?.[c.key] ?? '—')).join('，'))
  }
  return changes.join('；') || '公开字段没有变化，请核对本版内容。'
}

export default function ApprovalCard(props: ApprovalCardProps) {
  const p = props.proposal
  const key = [p.id, p.revision, p.status, p.updatedAt, p.purchasePriceReview, p.redacted].join(':')
  return <ApprovalCardContent key={key} {...props} />
}

function ApprovalCardContent({
  proposal,
  busy = false,
  compact = false,
  onApprove,
  onReject,
  onRevise,
  original,
  onRecover,
  onNavigate,
}: ApprovalCardProps) {
  const [now, setNow] = useState(() => Date.now())
  const [exporting, setExporting] = useState<'xlsx' | 'pdf' | null>(null)

  const expiresMs = proposal.expiresAt ? new Date(proposal.expiresAt).getTime() : 0
  const expired = proposal.status === 'pending_confirm' && expiresMs > 0 && now > expiresMs

  useEffect(() => {
    if (proposal.status !== 'pending_confirm' || !expiresMs || expired) return
    const wait = Math.max(500, expiresMs - Date.now() + 200)
    const timer = setTimeout(() => setNow(Date.now()), Math.min(wait, 60_000))
    return () => clearTimeout(timer)
  }, [proposal.status, expiresMs, expired, now])

  const verified = !proposal.redacted && proposal.status === 'succeeded' && proposal.verification?.verified === true
  const unverified = !proposal.redacted && proposal.status === 'succeeded' && !verified
  const legacyIssue = !proposal.redacted && needsIssuePreview(proposal)
  const status = proposal.redacted ? 'hidden' : unverified ? 'unverified' : expired ? 'expired' : proposal.status
  const badge = STATUS_META[status] || { label: proposal.status, tone: 'draft' as StatusTone }
  const review = usePriceReview(proposal)
  const denied = review.denied || proposal.purchasePriceReview === 'denied'
  const priceReview = !proposal.redacted && proposal.toolName === 'purchase.create_draft'
    && (status === 'pending_confirm' || status === 'succeeded') && proposal.purchasePriceReview
  const reviewed = priceReview === 'available' && !!review.preview
  const preview = (reviewed && review.preview) || proposal.preview || { title: proposal.toolName }
  const target = preview.replacementFor
  const matched = original && !original.redacted && original.revision === target?.revision
  const blocked = !!target && (!matched || original.status !== 'rejected')
  const alerts = proposal.redacted ? [] : visibleAlerts(preview, status === 'pending_confirm')

  const handleDownload = async (format: 'xlsx' | 'pdf') => {
    setExporting(format)
    try {
      const { blob, filename } = await downloadProposalDraft(proposal.id, format, undefined, proposal.revision)
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = filename
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 2000)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '订单导出失败，请稍后重试')
    } finally {
      setExporting(null)
    }
  }

  const verifiedRoute = proposal.verification?.route
  const verifiedNo = proposal.verification?.orderNo
    || proposal.verification?.returnNo
    || proposal.verification?.receiptNo
    || proposal.verification?.transferNo
    || proposal.verification?.checkNo
    || proposal.verification?.claimNo
    || proposal.verification?.refundNo

  return (
    <div className="mt-2.5 rounded-xl border border-border bg-card shadow-sm overflow-hidden">
      <div className="px-3.5 py-2.5 bg-muted/40 border-b border-border flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <ShieldCheck className="w-4 h-4 text-primary shrink-0" aria-hidden="true" />
          <span className="min-w-0 font-semibold text-[13px] text-foreground break-words">{legacyIssue ? '盘点任务' : preview.title}</span>
          <span className="text-xs text-muted-foreground tabular-nums shrink-0">v{proposal.revision}</span>
        </div>
        <SoftStatusLabel label={badge.label} tone={badge.tone} className="shrink-0" />
      </div>

      <div className="p-3.5 space-y-3">
        {target && status === 'pending_confirm' && <div className="rounded-lg bg-muted/50 px-3 py-2 text-xs space-y-1">
          <strong>修改版 · 对比原卡 v{target.revision}</strong>
          {matched && <p>{previewChanges(original.preview, preview)}</p>}
          {blocked && (matched && original.status === 'pending_confirm'
            ? <button type="button" className="text-primary block" disabled={busy} onClick={() => onReject?.(original)}>保留修改版，取消这张原卡</button>
            : <p>原卡已变化，请取消修改版后重新核对。</p>)}
        </div>}
        {priceReview && (
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span role="status">{denied ? '当前账号无权查看进价。'
              : review.error || (reviewed ? '仅本次查看，离开窗口后自动隐藏。' : '进价和金额已隐藏。')}</span>
            {!denied && (
              <Button type="button" variant="outline" size="sm" className="h-8 gap-1 px-2.5 text-xs"
                loading={review.loading} disabled={busy && !reviewed} aria-expanded={reviewed} onClick={review.toggle}>
                {!review.loading && (reviewed ? <EyeOff size={14} aria-hidden /> : <Eye size={14} aria-hidden />)}
                {reviewed ? '隐藏进价' : '查看进价'}
              </Button>
            )}
          </div>
        )}

        {priceReview && !reviewed && status === 'pending_confirm' && <p className="text-xs text-muted-foreground">
          仅创建草稿，价格请由采购核对。{!denied && '查看后可导出含进价单据。'}
        </p>}
        {preview.summaryFields && preview.summaryFields.length > 0 && (
          <div className={`grid gap-2 ${compact ? 'grid-cols-2' : 'grid-cols-2 sm:grid-cols-4'}`}>
            {preview.summaryFields.map((f, idx) => (
              <div key={idx} className="rounded-lg bg-muted/40 px-2.5 py-1.5 border border-border/60">
                <div className="text-xs text-muted-foreground">{f.label}</div>
                <div className={`text-xs mt-0.5 break-words ${f.emphasis ? 'font-semibold text-foreground tabular-nums' : 'text-foreground/90'}`}>
                  {f.value || '—'}
                </div>
              </div>
            ))}
          </div>
        )}

        {preview.table && preview.table.rows.length > 0 && (
          <PreviewTable>
            <table className="fc-report-table fc-table-compact min-w-full text-xs border-collapse">
              <thead>
                <tr>
                  {preview.table.columns.map(col => (
                    <th
                      key={col.key}
                      scope="col"
                      className={`px-2.5 py-1.5 font-medium whitespace-nowrap ${col.align === 'right' ? 'text-right' : 'text-left'}`}
                    >
                      {col.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-border/60">
                {preview.table.rows.map((row, idx) => (
                  <tr key={idx}>
                    {preview.table!.columns.map(col => (
                      <td
                        key={col.key}
                        className={`px-2.5 py-1.5 text-foreground/90 ${col.align === 'right' ? 'text-right tabular-nums' : 'text-left'}`}
                      >
                        {row[col.key] == null ? '—' : String(row[col.key])}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </PreviewTable>
        )}

        {alerts.length > 0 && (
          <div className="space-y-1.5">
            {alerts.map((a, idx) => (
              <div
                key={idx}
                className={`flex items-start gap-2 rounded-lg border px-2.5 py-2 text-xs ${
                  a.severity === 'warning'
                    ? 'border-warning/30 bg-warning/10 text-warning-ink'
                    : 'border-info/30 bg-info/10 text-info-ink'
                }`}
              >
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                <div>
                  <div className="font-medium">{a.title}</div>
                  {a.detail && <div className="mt-0.5 opacity-90">{a.detail}</div>}
                </div>
              </div>
            ))}
          </div>
        )}

        {legacyIssue && proposal.status === 'pending_confirm' && (
          <div role="status" className="rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning-ink">
            普通盘点确认后立即下发到本仓 PDA，无法只存草稿。请先刷新下发预览，再决定是否确认。
          </div>
        )}

        {!proposal.redacted && proposal.error?.message && proposal.status !== 'rejected' && (
          <div role="alert" className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-xs text-destructive-ink">
            <XCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
            <span>{proposal.error.message}</span>
          </div>
        )}

        {unverified && (
          <div role="status" className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning-ink">
            <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span>系统已返回成功，原单尚未核验。请稍后重新核验或到业务页面核对，不要重复提交。</span>
          </div>
        )}

        {verified && (
          <div className="flex items-center justify-between gap-2 rounded-lg border border-success/30 bg-success/10 px-3 py-2 text-xs text-success-ink">
            <span className="inline-flex items-center gap-1.5 font-medium">
              <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>已通过极序事务校验并保存{verifiedNo ? `（单号：${verifiedNo}）` : ''}</span>
            </span>
            {verifiedRoute && onNavigate && (
              <button
                type="button"
                onClick={() => onNavigate?.(verifiedRoute)}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-card border border-success/35 text-success-ink hover:bg-success/10 font-medium shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span>打开单据</span>
                <ExternalLink className="w-3 h-3" aria-hidden="true" />
              </button>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-border/60">
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            {!proposal.redacted && proposal.status === 'pending_confirm' && !expired && (
              <span className="inline-flex items-center gap-1">
                <Clock className="w-3 h-3" aria-hidden="true" />
                <span>确认前会复核业务数据与权限</span>
              </span>
            )}
            {expired && !proposal.redacted && (
              <span className="text-warning-ink font-medium">预览已过期，点击下方确认将自动按最新数据刷新版本</span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {!proposal.redacted && !denied && (!priceReview || reviewed) && proposal.exportable && (proposal.status === 'pending_confirm' || verified) && (
              <>
                <button
                  type="button"
                  disabled={exporting !== null}
                  onClick={() => handleDownload('xlsx')}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-border bg-card hover:bg-muted/50 text-xs text-foreground disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {exporting === 'xlsx' ? <Loader2 className="w-3 h-3 motion-safe:animate-spin" aria-hidden="true" /> : <Download className="w-3 h-3" aria-hidden="true" />}
                  <span>导出{priceReview ? '含进价 ' : ' '}Excel</span>
                </button>
                {!compact && (
                  <button
                    type="button"
                    disabled={exporting !== null}
                    onClick={() => handleDownload('pdf')}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-border bg-card hover:bg-muted/50 text-xs text-foreground disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {exporting === 'pdf' ? <Loader2 className="w-3 h-3 motion-safe:animate-spin" aria-hidden="true" /> : <Download className="w-3 h-3" aria-hidden="true" />}
                    <span>导出{priceReview ? '含进价 ' : ' '}PDF</span>
                  </button>
                )}
              </>
            )}

            {!proposal.redacted && onRecover && (unverified || ['confirmed', 'executing', 'verifying', 'result_unknown'].includes(proposal.status)) && (
              <button
                type="button"
                disabled={busy}
                onClick={() => onRecover?.(proposal)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-warning text-warning-foreground hover:opacity-90 text-xs font-medium disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {busy ? <Loader2 className="w-3.5 h-3.5 motion-safe:animate-spin" aria-hidden="true" /> : <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />}
                <span>{unverified ? '重新核验原单' : '核对原执行结果（不重复提交）'}</span>
              </button>
            )}

            {proposal.status === 'pending_confirm' && (
              <>
                {!proposal.redacted && onRevise && !target && !compact && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onRevise(proposal)}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-border bg-card hover:bg-muted/50 text-xs font-medium text-foreground disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <Pencil className="w-3 h-3" aria-hidden="true" />
                    <span>修改这张</span>
                  </button>
                )}
                {onReject && <button
                  type="button"
                  disabled={busy}
                  onClick={() => onReject?.(proposal)}
                  className="px-3 py-1.5 rounded-lg border border-border bg-card hover:bg-muted/50 text-xs font-medium text-foreground disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  取消
                </button>}
                {!proposal.redacted && onApprove && <button
                  type="button"
                  disabled={busy || blocked}
                  onClick={() => onApprove?.(proposal)}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-primary text-primary-foreground hover:opacity-95 text-xs font-medium disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {busy && <Loader2 className="w-3.5 h-3.5 motion-safe:animate-spin" aria-hidden="true" />}
                  <span>{legacyIssue ? '刷新下发预览' : expired ? '刷新并复核' : (preview.actionLabel || '确认执行')}</span>
                </button>}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
