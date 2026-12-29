/**
 * PdaCard — PDA 通用卡片容器
 *
 * 替代各页面重复的 `rounded-2xl border border-border bg-card p-4` 结构。
 */
import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'

interface PdaCardProps {
  children: ReactNode
  className?: string
  /** 激活状态：蓝色边框高亮（如「装箱中」「当前步骤」） */
  active?: boolean
  /** 完成状态：绿色浅背景（如已核验、已完成） */
  done?: boolean
  /** 点击回调（作为可交互卡片时使用） */
  onClick?: () => void
  /** 内边距，默认 p-4 */
  padding?: 'sm' | 'md' | 'lg'
}

const PADDING = { sm: 'p-3', md: 'p-4', lg: 'p-5' }

export default function PdaCard({
  children,
  className,
  active = false,
  done = false,
  onClick,
  padding = 'md',
}: PdaCardProps) {
  const base = 'rounded-2xl border text-card-foreground transition-all motion-reduce:transition-none'
  const state = active
    ? 'border-primary bg-primary/5'
    : done
      ? 'border-success/30 bg-success/5'
      : 'border-border bg-card'
  const interact = onClick
    ? 'w-full text-left cursor-pointer motion-safe:active:scale-[0.98] hover:shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'
    : ''

  const Tag = onClick ? 'button' : 'div'

  return (
    <Tag
      className={cn(base, state, interact, PADDING[padding], className)}
      onClick={onClick}
      // 仅按钮需要 type 属性
      {...(onClick ? { type: 'button' as const } : {})}
    >
      {children}
    </Tag>
  )
}

/** 单据顶部的仓库与状态摘要，短信息行比正文任务卡更紧凑。 */
export function PdaDocumentSummary({ children, stacked = false }: { children: ReactNode; stacked?: boolean }) {
  return (
    <div className={cn(
      'rounded-(--radius-group) border border-border bg-card px-3.5 py-2.5 text-xs',
      stacked ? 'space-y-1' : 'flex flex-wrap items-center justify-between gap-2',
    )}>
      {children}
    </div>
  )
}
