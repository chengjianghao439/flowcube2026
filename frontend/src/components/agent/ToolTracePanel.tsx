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
    <div className="mb-2 rounded-lg border border-slate-200/80 bg-slate-50/70 text-xs overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen(v => !v)}
        className="w-full px-2.5 py-1.5 flex items-center justify-between gap-2 text-slate-600 hover:bg-slate-100/70 transition-colors"
      >
        <span className="inline-flex items-center gap-1.5 min-w-0">
          {running
            ? <Loader2 className="w-3.5 h-3.5 text-blue-600 animate-spin shrink-0" />
            : <Sparkles className="w-3.5 h-3.5 text-slate-500 shrink-0" />}
          <span className="break-words font-medium text-slate-700">{summaryLabel}</span>
        </span>
        <span className="inline-flex items-center gap-1 text-[11px] text-slate-400 shrink-0">
          {traces.length > 0 && <span>{traces.length} 步</span>}
          {open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
        </span>
      </button>

      {open && (
        <div className="px-2.5 pb-2.5 pt-1 border-t border-slate-200/70 space-y-1.5">
          {reasoning && reasoning.trim() && (
            <div className="text-[11px] text-slate-500 whitespace-pre-wrap leading-relaxed bg-white/80 rounded p-2 border border-slate-100 max-h-40 overflow-y-auto">
              {reasoning.trim()}
            </div>
          )}
          {traces.map((t, idx) => (
            <div key={`${t.toolCallId}-${idx}`} className="flex items-center justify-between gap-2 text-[11px] py-0.5">
              <span className="inline-flex items-center gap-1.5 min-w-0">
                {t.status === 'running' && <Loader2 className="w-3 h-3 text-blue-600 animate-spin shrink-0" />}
                {t.status === 'ok' && <CheckCircle2 className="w-3 h-3 text-emerald-600 shrink-0" />}
                {t.status === 'denied' && <ShieldAlert className="w-3 h-3 text-amber-600 shrink-0" />}
                {t.status === 'error' && <XCircle className="w-3 h-3 text-rose-600 shrink-0" />}
                <span className="text-slate-700 break-words">{t.label || t.toolName}</span>
                {t.error && <span className="text-rose-600 break-words">· {t.error}</span>}
              </span>
              {t.status !== 'running' && (
                <span className="inline-flex items-center gap-1 text-slate-400 tabular-nums shrink-0">
                  {t.cached && <span className="px-1 py-0.2 rounded bg-slate-200/80 text-slate-600 text-[10px]">复用结果</span>}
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
