import { useState } from 'react'
import { CheckCircle2, ChevronDown, ChevronRight, Loader2, ShieldAlert, Sparkles, XCircle } from 'lucide-react'
import type { AgentToolTrace } from './types'

interface ToolTracePanelProps {
  traces?: AgentToolTrace[]
  reasoning?: string | null
  stepStatus?: string | null
  defaultOpen?: boolean
}

export default function ToolTracePanel({
  traces = [],
  reasoning = null,
  stepStatus = null,
  defaultOpen = false,
}: ToolTracePanelProps) {
  const [open, setOpen] = useState(defaultOpen)
  const hasContent = traces.length > 0 || Boolean(reasoning?.trim()) || Boolean(stepStatus)
  if (!hasContent) return null

  const running = traces.some(t => t.status === 'running') || Boolean(stepStatus)
  const summaryLabel = stepStatus
    || (traces.length > 0 ? `已调用 ${traces.length} 次业务工具核查` : '查看推理过程')

  return (
    <div className="mb-2 rounded-lg border border-border bg-muted/35 text-xs overflow-hidden">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(v => !v)}
        className="w-full px-2.5 py-1.5 flex items-center justify-between gap-2 text-muted-foreground hover:bg-muted/60 hover:text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span className="inline-flex items-center gap-1.5 min-w-0">
          {running
            ? <Loader2 className="w-3.5 h-3.5 text-primary motion-safe:animate-spin shrink-0" aria-hidden="true" />
            : <Sparkles className="w-3.5 h-3.5 text-muted-foreground shrink-0" aria-hidden="true" />}
          <span className="break-words font-medium text-foreground">{summaryLabel}</span>
        </span>
        <span className="inline-flex items-center gap-1 text-xs text-muted-foreground shrink-0">
          {traces.length > 0 && <span className="tabular-nums">{traces.length} 步</span>}
          {open ? <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" /> : <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />}
        </span>
      </button>

      {open && (
        <div className="px-2.5 pb-2.5 pt-1.5 border-t border-border/70 space-y-1.5">
          {reasoning && reasoning.trim() && (
            <div className="text-xs text-muted-foreground whitespace-pre-wrap leading-relaxed bg-card rounded p-2 border border-border/60 max-h-40 overflow-y-auto">
              {reasoning.trim()}
            </div>
          )}
          {traces.map((t, idx) => (
            <div key={`${t.toolCallId}-${idx}`} className="flex items-center justify-between gap-2 text-xs py-0.5">
              <span className="inline-flex items-center gap-1.5 min-w-0">
                {t.status === 'running' && <Loader2 className="w-3 h-3 text-primary motion-safe:animate-spin shrink-0" aria-hidden="true" />}
                {t.status === 'ok' && <CheckCircle2 className="w-3 h-3 text-success-ink shrink-0" aria-hidden="true" />}
                {t.status === 'denied' && <ShieldAlert className="w-3 h-3 text-warning-ink shrink-0" aria-hidden="true" />}
                {t.status === 'error' && <XCircle className="w-3 h-3 text-destructive-ink shrink-0" aria-hidden="true" />}
                <span className="text-foreground/90 break-words">{t.label || t.toolName}</span>
                {t.error && <span className="text-destructive-ink break-words">· {t.error}</span>}
              </span>
              {t.status !== 'running' && (
                <span className="inline-flex items-center gap-1 text-muted-foreground tabular-nums shrink-0">
                  {t.cached && <span className="px-1.5 py-0.5 rounded bg-muted text-muted-foreground text-xs">复用结果</span>}
                  {t.durationMs != null && <span>{t.durationMs}ms</span>}
                </span>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
