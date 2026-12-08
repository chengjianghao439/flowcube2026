/**
 * PdaEmptyState — PDA 空状态组件
 *
 * 规格：居中布局 · min-h-[60vh] · icon + title + description + 可选按钮
 */
import type { ReactNode } from 'react'
import { Button } from '@/components/ui/button'

// ─── 主空态组件 ────────────────────────────────────────────────────────────────

interface PdaEmptyStateProps {
  /** 标题文字 */
  title: string
  /** 副文字说明 */
  description?: string
  /** 图标节点（lucide 图标组件或字符串，默认空则无图标） */
  icon?: ReactNode
  /** 操作按钮文案 */
  actionText?: string
  /** 操作按钮回调 */
  onAction?: () => void
  /** 外层额外 className */
  className?: string
}

export default function PdaEmptyState({
  title,
  description,
  icon,
  actionText,
  onAction,
  className = '',
}: PdaEmptyStateProps) {
  return (
    <div
      className={`flex min-h-[60vh] flex-col items-center justify-center px-6 text-center ${className}`}
    >
      {/* 图标（统一圆底徽章风格，与工作台与系统设置视觉语言一致） */}
      {icon && (
        <div
          aria-hidden="true"
          className="mb-4 flex h-16 w-16 select-none items-center justify-center rounded-2xl bg-muted/60 text-muted-foreground [&>svg]:h-8 [&>svg]:w-8"
        >
          {icon}
        </div>
      )}

      {/* 标题 */}
      <p className="text-base font-semibold text-foreground">{title}</p>

      {/* 副文字 */}
      {description && (
        <p className="mt-1.5 text-sm text-muted-foreground max-w-xs">{description}</p>
      )}

      {/* 操作按钮 */}
      {actionText && onAction && (
        <Button
          type="button"
          size="lg"
          variant="outline"
          className="px-3 mt-6 min-h-11 w-full max-w-[200px]"
          onClick={onAction}
        >
          {actionText}
        </Button>
      )}
    </div>
  )
}

// ─── 带虚线边框的卡片版（列表区域占位用）────────────────────────────────────

interface PdaEmptyCardProps extends Omit<PdaEmptyStateProps, 'className'> {
  dashed?: boolean
  compact?: boolean
}

export function PdaEmptyCard({ dashed = true, compact = false, ...rest }: PdaEmptyCardProps) {
  return (
    <div
      className={`rounded-2xl border ${
        dashed ? 'border-dashed border-border bg-muted/20' : 'border-border bg-muted/10'
      }`}
    >
      <PdaEmptyState {...rest} className={compact ? 'min-h-[140px] py-6' : 'min-h-[240px] py-8'} />
    </div>
  )
}

/** 查询失败须与「确实没有任务」区分，保留当前页重试入口。 */
export function PdaQueryError({ onRetry }: { onRetry: () => void }) {
  return <PdaEmptyCard dashed={false} title="加载失败" description="任务暂时无法读取，请检查网络后重试" actionText="重试" onAction={onRetry} />
}

// ─── 加载 Spinner ─────────────────────────────────────────────────────────────

interface PdaLoadingProps {
  /** spinner 尺寸 px，默认 28 */
  size?: number
  className?: string
}

export function PdaLoading({ size = 28, className = '' }: PdaLoadingProps) {
  return (
    <div role="status" aria-label="正在加载" className={`flex items-center justify-center ${className}`}>
      <div
        aria-hidden="true"
        className="motion-safe:animate-spin rounded-full border-2 border-primary border-t-transparent"
        style={{ width: size, height: size }}
      />
    </div>
  )
}

/** 列表卡片骨架屏：与 PdaCard 尺寸和圆角对齐，减少切页加载跳动感 */
export function PdaListSkeleton({ count = 3, className = '' }: { count?: number; className?: string }) {
  return (
    <div role="status" aria-label="正在加载列表" className={`space-y-3 ${className}`}>
      {Array.from({ length: count }).map((_, idx) => (
        <div
          key={idx}
          aria-hidden="true"
          className="rounded-2xl border border-border bg-card p-4 motion-safe:animate-pulse"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1 space-y-2">
              <div className="h-4 w-36 rounded-md bg-muted" />
              <div className="h-3.5 w-24 rounded-md bg-muted/80" />
            </div>
            <div className="h-5 w-14 shrink-0 rounded-md bg-muted" />
          </div>
          <div className="mt-3 space-y-1.5">
            <div className="h-3 w-48 rounded-md bg-muted/70" />
            <div className="h-1.5 w-full rounded-full bg-muted/80" />
          </div>
          <div className="mt-3 h-11 w-full rounded-xl bg-muted/70" />
        </div>
      ))}
    </div>
  )
}
