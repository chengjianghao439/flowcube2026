import type { ReactNode } from 'react'

const tones = {
  info: 'bg-primary/10 text-info-ink',
  warning: 'bg-warning/15 text-warning-ink',
  success: 'bg-success/15 text-success-ink',
  muted: 'bg-muted text-muted-foreground',
}

/** 随作业标题展示数量或核对进度。单位、状态判定和实际数量由页面提供。 */
export function PdaQuantityBadge({ tone, children }: { tone: keyof typeof tones; children: ReactNode }) {
  return (
    <span className={`rounded-label px-2 py-0.5 text-xs font-semibold tabular-nums ${tones[tone]}`}>
      {children}
    </span>
  )
}
