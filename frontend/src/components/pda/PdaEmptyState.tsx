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
      {/* 图标 */}
      {icon && (
        <div aria-hidden="true" className="mb-4 flex select-none items-center justify-center text-5xl text-muted-foreground">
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
}

export function PdaEmptyCard({ dashed = true, ...rest }: PdaEmptyCardProps) {
  return (
    <div
      className={`rounded-2xl border ${
        dashed ? 'border-dashed border-border bg-muted/20' : 'border-border bg-muted/10'
      }`}
    >
      <PdaEmptyState {...rest} className="min-h-[240px]" />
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
