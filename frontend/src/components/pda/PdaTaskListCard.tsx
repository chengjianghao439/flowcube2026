import type { ReactNode } from 'react'
import { formatDisplayDateTime } from '@/lib/dateTime'

export interface PdaTaskListCardProgress {
  summary: string
  trailing?: string
  trailingTone?: 'primary' | 'warning' | 'success' | 'muted'
  pct?: number | null
  barTone?: 'primary' | 'success'
}

export interface PdaTaskListCardProps {
  /** 顶部单号左侧可选前缀徽章（如分拣格号） */
  prefixBadge?: ReactNode
  /** 主单号（等宽加粗） */
  code: string
  /** 紧跟单号的状态 / 类型 / 加急标签 */
  badges?: ReactNode
  /** 右上角点击指引（如「去上架 →」「去盘点 →」） */
  actionLabel?: string
  /** 业务主体（客户名 / 供应商名 / 调拨路线） */
  title?: string | null
  /** 次要元信息（仓库 · 关联单号 / 经办人） */
  meta?: string | null
  /** 额外补充说明或异常提示 */
  extraMeta?: ReactNode
  /** ERP 单据备注（存在时展示「备注：…」） */
  remark?: string | null
  /** 进度摘要与进度条 */
  progress?: PdaTaskListCardProgress | null
  /** 自定义中部内容（如空盘点单提示条） */
  notice?: ReactNode
  /** 底部左侧补充（如「3 种商品」） */
  footerLeft?: ReactNode
  footerReference?: string | null
  /** 底部右侧时间（内部统一格式化，不加多余前缀） */
  time?: string | null
  /** 底部可选次要操作（如收货中「边收边上架 →」） */
  secondaryAction?: {
    label: string
    onClick: () => void
    disabled?: boolean
  }
  onClick?: () => void
  disabled?: boolean
}

const TRAILING_TONE_CLASS: Record<NonNullable<PdaTaskListCardProgress['trailingTone']>, string> = {
  primary: 'text-primary',
  warning: 'text-warning-ink',
  success: 'text-success-ink',
  muted: 'text-muted-foreground',
}

/**
 * PDA 统一任务列表卡片（收货 / 上架 / 拣货 / 复核 / 打包 / 调拨 / 退货 / 盘点 / 退回 / 改单共用）。
 *
 * 视觉层级：
 *   1. 顶行：单号 + 状态/类型标签（左），点击指引「去XX →」（右上角）
 *   2. 主体：业务对象 + 仓库/关联单号 + ERP 备注（有则显示）
 *   3. 进度：关键数量摘要 + 高亮剩余/状态 + 进度条
 *   4. 底行：左侧补充信息 + 右侧时间戳
 */
export default function PdaTaskListCard({
  prefixBadge,
  code,
  badges,
  actionLabel,
  title,
  meta,
  extraMeta,
  remark,
  progress,
  notice,
  footerLeft,
  footerReference,
  time,
  secondaryAction,
  onClick,
  disabled = false,
}: PdaTaskListCardProps) {
  const trimmedRemark = remark?.trim() || ''
  const timeText = time ? formatDisplayDateTime(time) : ''
  const hasFooter = Boolean(footerLeft || footerReference || timeText)
  const trailingClass = TRAILING_TONE_CLASS[progress?.trailingTone ?? 'primary']

  const body = (
    <div className="space-y-2.5 text-left">
      <div className="flex items-start justify-between gap-2.5">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            {prefixBadge}
            <span className="font-mono text-sm font-semibold text-foreground [overflow-wrap:anywhere]">{code}</span>
            {badges}
          </div>
          {title && (
            <p className="text-sm font-semibold text-foreground [overflow-wrap:anywhere]">{title}</p>
          )}
        </div>
        {actionLabel && (
          <span className="shrink-0 pt-0.5 text-xs font-semibold text-primary">
            {actionLabel}
          </span>
        )}
      </div>

      {(meta || extraMeta || trimmedRemark) && (
        <div className="space-y-1 text-xs">
          {meta && (
            <p className="text-muted-foreground [overflow-wrap:anywhere]">{meta}</p>
          )}
          {extraMeta}
          {trimmedRemark && (
            <p className="text-muted-foreground [overflow-wrap:anywhere]">备注：{trimmedRemark}</p>
          )}
        </div>
      )}

      {notice}

      {progress && (
        <div className="space-y-1 tabular-nums">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="text-muted-foreground">{progress.summary}</span>
            {progress.trailing && (
              <span className={`shrink-0 font-semibold ${trailingClass}`}>{progress.trailing}</span>
            )}
          </div>
          {progress.pct != null && (
            <div className="h-1.5 rounded-full bg-muted">
              <div
                className={`h-1.5 rounded-full transition-all motion-reduce:transition-none ${
                  (progress.barTone ?? (progress.pct >= 100 ? 'success' : 'primary')) === 'success'
                    ? 'bg-success'
                    : 'bg-primary'
                }`}
                style={{ width: `${Math.min(100, Math.max(0, progress.pct))}%` }}
              />
            </div>
          )}
        </div>
      )}

      {hasFooter && (
        <div className="flex items-center justify-between gap-2 pt-0.5 text-xs text-muted-foreground tabular-nums">
          <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 [overflow-wrap:anywhere]">
            {footerLeft && <span>{footerLeft}</span>}
            {footerReference && <span className="max-w-full font-mono">{footerReference}</span>}
          </span>
          {timeText && <span className="shrink-0">{timeText}</span>}
        </div>
      )}
    </div>
  )

  if (!onClick) {
    return (
      <div className="rounded-2xl border border-border bg-card p-3.5">
        {body}
      </div>
    )
  }

  if (secondaryAction) {
    return (
      <div className="overflow-hidden rounded-2xl border border-border bg-card transition-all motion-reduce:transition-none hover:border-primary/40">
        <button
          type="button"
          disabled={disabled}
          onClick={onClick}
          className="block w-full p-3.5 text-left transition-colors motion-reduce:transition-none active:bg-muted/30 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {body}
        </button>
        <div className="border-t border-border/60 bg-muted/25 px-3.5 py-1.5">
          <button
            type="button"
            disabled={secondaryAction.disabled || disabled}
            onClick={secondaryAction.onClick}
            className="flex min-h-11 w-full items-center justify-center text-xs font-semibold text-primary transition-opacity hover:opacity-80 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {secondaryAction.label}
          </button>
        </div>
      </div>
    )
  }

  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className="block w-full rounded-2xl border border-border bg-card p-3.5 text-left transition-all motion-reduce:transition-none hover:border-primary/40 motion-safe:active:scale-[0.99] disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {body}
    </button>
  )
}
