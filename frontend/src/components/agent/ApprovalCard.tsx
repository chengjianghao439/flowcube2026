import { useEffect, useState } from 'react'
import { AlertTriangle, CheckCircle2, Clock, Download, ExternalLink, Loader2, Pencil, RefreshCw, ShieldCheck, XCircle } from 'lucide-react'
import { downloadProposalDraft } from '@/api/assistant'
import { toast } from '@/lib/toast'
import type { AgentProposal } from './types'

interface ApprovalCardProps {
  proposal: AgentProposal
  busy?: boolean
  compact?: boolean
  onApprove?: (proposal: AgentProposal) => void
  onReject?: (proposal: AgentProposal) => void
  onRevise?: (proposal: AgentProposal) => void
  onRecover?: (proposal: AgentProposal) => void
  onNavigate?: (route: string) => void
}

const STATUS_BADGE: Record<string, { label: string; cls: string }> = {
  pending_confirm: { label: '待你确认', cls: 'bg-amber-100 text-amber-800 border-amber-200' },
  confirmed: { label: '已确认', cls: 'bg-blue-100 text-blue-800 border-blue-200' },
  executing: { label: '执行中…', cls: 'bg-blue-100 text-blue-800 border-blue-200' },
  verifying: { label: '回查验证中…', cls: 'bg-blue-100 text-blue-800 border-blue-200' },
  result_unknown: { label: '结果待核对', cls: 'bg-orange-100 text-orange-800 border-orange-200' },
  succeeded: { label: '已保存核验', cls: 'bg-emerald-100 text-emerald-800 border-emerald-200' },
  failed: { label: '未成功', cls: 'bg-rose-100 text-rose-800 border-rose-200' },
  rejected: { label: '已取消', cls: 'bg-slate-100 text-slate-600 border-slate-200' },
  expired: { label: '预览已过期', cls: 'bg-slate-100 text-slate-600 border-slate-200' },
  escalated: { label: '已升级审批', cls: 'bg-purple-100 text-purple-800 border-purple-200' },
}

export default function ApprovalCard({
  proposal,
  busy = false,
  compact = false,
  onApprove,
  onReject,
  onRevise,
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

  const badge = STATUS_BADGE[expired ? 'expired' : proposal.status] || { label: proposal.status, cls: 'bg-slate-100 text-slate-700 border-slate-200' }
  const preview = proposal.preview || { title: proposal.toolName }

  const handleDownload = async (format: 'xlsx' | 'pdf') => {
    setExporting(format)
    try {
      const { blob, filename } = await downloadProposalDraft(proposal.id, format)
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = filename
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 2000)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '草稿导出失败，请稍后重试')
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
    <div className="mt-2.5 rounded-xl border border-slate-200 bg-white shadow-sm overflow-hidden">
      <div className="px-3.5 py-2.5 bg-slate-50/90 border-b border-slate-200 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <ShieldCheck className="w-4 h-4 text-slate-700 shrink-0" />
          <span className="font-semibold text-[13px] text-slate-900 break-words">{preview.title}</span>
          <span className="text-[11px] text-slate-400 shrink-0">v{proposal.revision}</span>
        </div>
        <span className={`px-2 py-0.5 rounded-full border text-[11px] font-medium shrink-0 ${badge.cls}`}>
          {badge.label}
        </span>
      </div>

      <div className="p-3.5 space-y-3">
        {preview.summaryFields && preview.summaryFields.length > 0 && (
          <div className={`grid gap-2 ${compact ? 'grid-cols-2' : 'grid-cols-2 sm:grid-cols-4'}`}>
            {preview.summaryFields.map((f, idx) => (
              <div key={idx} className="rounded-lg bg-slate-50 px-2.5 py-1.5 border border-slate-100">
                <div className="text-[11px] text-slate-500">{f.label}</div>
                <div className={`text-xs mt-0.5 break-words ${f.emphasis ? 'font-semibold text-slate-900 tabular-nums' : 'text-slate-800'}`}>
                  {f.value || '—'}
                </div>
              </div>
            ))}
          </div>
        )}

        {preview.table && preview.table.rows.length > 0 && (
          <div className="overflow-x-auto rounded-lg border border-slate-200">
            <table className="min-w-full text-xs border-collapse">
              <thead className="bg-slate-50 text-slate-600">
                <tr>
                  {preview.table.columns.map(col => (
                    <th
                      key={col.key}
                      className={`px-2.5 py-1.5 font-medium border-b border-slate-200 whitespace-nowrap ${col.align === 'right' ? 'text-right' : 'text-left'}`}
                    >
                      {col.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {preview.table.rows.map((row, idx) => (
                  <tr key={idx}>
                    {preview.table!.columns.map(col => (
                      <td
                        key={col.key}
                        className={`px-2.5 py-1.5 text-slate-700 ${col.align === 'right' ? 'text-right tabular-nums' : 'text-left'}`}
                      >
                        {row[col.key] == null ? '—' : String(row[col.key])}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {preview.alerts && preview.alerts.length > 0 && (
          <div className="space-y-1.5">
            {preview.alerts.map((a, idx) => (
              <div
                key={idx}
                className={`flex items-start gap-2 rounded-lg border px-2.5 py-2 text-xs ${
                  a.severity === 'warning'
                    ? 'border-amber-200 bg-amber-50/80 text-amber-900'
                    : 'border-blue-200 bg-blue-50/60 text-blue-900'
                }`}
              >
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <div>
                  <div className="font-medium">{a.title}</div>
                  {a.detail && <div className="mt-0.5 opacity-90">{a.detail}</div>}
                </div>
              </div>
            ))}
          </div>
        )}

        {proposal.error?.message && (
          <div className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-2 text-xs text-rose-800">
            <XCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
            <span>{proposal.error.message}</span>
          </div>
        )}

        {proposal.status === 'succeeded' && (
          <div className="flex items-center justify-between gap-2 rounded-lg border border-emerald-200 bg-emerald-50/70 px-3 py-2 text-xs text-emerald-900">
            <span className="inline-flex items-center gap-1.5 font-medium">
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
              <span>已通过极序事务校验并保存{verifiedNo ? `（单号：${verifiedNo}）` : ''}</span>
            </span>
            {verifiedRoute && (
              <button
                type="button"
                onClick={() => onNavigate?.(verifiedRoute)}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-white border border-emerald-300 text-emerald-800 hover:bg-emerald-50 font-medium shrink-0"
              >
                <span>打开单据</span>
                <ExternalLink className="w-3 h-3" />
              </button>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-slate-100">
          <div className="flex items-center gap-2 text-[11px] text-slate-400">
            {proposal.status === 'pending_confirm' && !expired && (
              <span className="inline-flex items-center gap-1">
                <Clock className="w-3 h-3" />
                <span>确认前系统将自动复核最新价格与权限</span>
              </span>
            )}
            {expired && (
              <span className="text-amber-700 font-medium">预览已过期，点击下方确认将自动按最新数据刷新版本</span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {proposal.exportable && ['pending_confirm', 'succeeded'].includes(proposal.status) && (
              <>
                <button
                  type="button"
                  disabled={exporting !== null}
                  onClick={() => handleDownload('xlsx')}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs text-slate-700 disabled:opacity-50"
                >
                  {exporting === 'xlsx' ? <Loader2 className="w-3 h-3 animate-spin" /> : <Download className="w-3 h-3" />}
                  <span>导出 Excel</span>
                </button>
                {!compact && (
                  <button
                    type="button"
                    disabled={exporting !== null}
                    onClick={() => handleDownload('pdf')}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs text-slate-700 disabled:opacity-50"
                  >
                    {exporting === 'pdf' ? <Loader2 className="w-3 h-3 animate-spin" /> : <Download className="w-3 h-3" />}
                    <span>导出 PDF</span>
                  </button>
                )}
              </>
            )}

            {['executing', 'verifying', 'result_unknown'].includes(proposal.status) && (
              <button
                type="button"
                disabled={busy}
                onClick={() => onRecover?.(proposal)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-orange-600 hover:bg-orange-700 text-white text-xs font-medium disabled:opacity-50"
              >
                {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
                <span>核对原执行结果（不重复提交）</span>
              </button>
            )}

            {proposal.status === 'pending_confirm' && (
              <>
                {onRevise && !compact && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onRevise(proposal)}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-medium text-slate-700 disabled:opacity-50"
                  >
                    <Pencil className="w-3 h-3" />
                    <span>调整参数</span>
                  </button>
                )}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onReject?.(proposal)}
                  className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-medium text-slate-700 disabled:opacity-50"
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onApprove?.(proposal)}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-medium disabled:opacity-50"
                >
                  {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>{expired ? '刷新并复核' : (preview.actionLabel || '确认执行')}</span>
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
