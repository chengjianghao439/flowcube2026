import type { ReactNode } from 'react'
import type { WarehouseHandoff, WarehouseConfirmation } from '@/api/warehouse-tasks'
import { formatDisplayDateTime } from '@/lib/dateTime'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'

const time = (value: string | null | undefined) => (value ? formatDisplayDateTime(value) : '未记录')

export default function PdaHandoffSummary({ handoff, confirmations = [], children }: {
  handoff?: WarehouseHandoff
  confirmations?: WarehouseConfirmation[]
  children?: ReactNode
}) {
  const phase = handoff?.phase || 'unknown'
  const reason = handoff?.reason?.trim()
  return (
    <section
      aria-label="仓库交接"
      className="rounded-2xl border border-border bg-card px-3.5 py-3 text-sm space-y-2"
    >
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs font-medium text-muted-foreground">
          申请人：<span className="text-foreground">{handoff?.requestedBy?.name || '未记录'}</span>
        </p>
        <SoftStatusLabel
          label={{ pending: '待仓库确认', completed: '已完成', unknown: '阶段未记录' }[phase]}
          tone={phase === 'pending' ? 'warning' : phase === 'completed' ? 'success' : 'draft'}
          className="shrink-0"
        />
      </div>
      {reason ? (
        <p className="rounded-xl bg-muted/40 px-2.5 py-2 text-xs leading-5 text-foreground whitespace-pre-wrap break-words">
          <span className="text-muted-foreground">原因：</span>{reason}
        </p>
      ) : (
        <p className="text-xs text-muted-foreground">原因：未记录</p>
      )}
      <details data-handoff-confirmations className="border-t border-border/60 pt-1">
        <summary className="min-h-11 cursor-pointer rounded-md py-2.5 text-xs font-medium text-muted-foreground hover:text-foreground tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          交接与确认记录{confirmations.length ? `（${confirmations.length}）` : ''}
        </summary>
        <div className="space-y-2.5 pb-1 text-xs text-muted-foreground">
          <p className="tabular-nums">
            申请时间：{time(handoff?.requestedAt)} · 完成时间：{time(handoff?.completedAt)}
          </p>
          {children}
          {confirmations.length ? (
            <ul className="space-y-2">
              {confirmations.map(c => (
                <li key={c.id} className="rounded-xl border border-border/60 bg-muted/20 px-2.5 py-2 space-y-0.5">
                  <p className="whitespace-normal [overflow-wrap:anywhere] text-foreground tabular-nums">
                    {c.kind === 'package_void' ? '拆箱' : '归还'} ·{' '}
                    <span className="font-mono font-semibold">{c.barcode || '条码未记录'}</span>
                    {c.qty == null ? '' : ` · ${c.qty.toFixed(2)}`}
                  </p>
                  <p className="tabular-nums">
                    确认人：{c.confirmedBy?.name || '未记录'} · {time(c.confirmedAt)}
                  </p>
                </li>
              ))}
            </ul>
          ) : (
            <p>暂无已记录的确认事实</p>
          )}
        </div>
      </details>
    </section>
  )
}
