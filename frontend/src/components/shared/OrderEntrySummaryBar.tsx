import type { ReactNode } from 'react'
import { SectionCard } from '@/components/shared/SectionCard'

interface OrderEntrySummaryBarProps {
  /** 汇总区域可读名称，默认「金额汇总」 */
  ariaLabel?: string
  /** 明细总行数 */
  rowCount: number
  /** 左侧补充提示（如「金额仅含有效明细」「含待确认换算」） */
  note?: ReactNode
  /** 右侧主汇总标签（如「采购金额」「退货金额」「合计数量」） */
  totalLabel?: string
  /** 右侧主汇总值 */
  totalValue?: ReactNode
  /** 右侧主汇总前的附加控件（如折扣金额） */
  extraRight?: ReactNode
  /** 嵌入明细 SectionCard 的 footer 插槽中，不再单独包外层卡片 */
  embedded?: boolean
}

/** 单据新建/编辑页底部通用汇总条，默认嵌入明细卡片底部；左下角仅展示明细行数。 */
export function OrderEntrySummaryBar({
  ariaLabel = '金额汇总',
  rowCount,
  note,
  totalLabel,
  totalValue,
  extraRight,
  embedded = false,
}: OrderEntrySummaryBarProps) {
  const content = (
    <div role="group" aria-label={ariaLabel} className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2.5 text-sm">
      <div className="flex min-h-8 flex-wrap items-center gap-x-4 gap-y-1.5">
        <p className="flex items-baseline gap-1.5">
          <span className="text-xs text-muted-foreground">明细</span>
          <span className="font-medium tabular-nums text-foreground">{rowCount} 行</span>
        </p>
        {note && (
          <>
            <span aria-hidden="true" className="h-3.5 w-px bg-border/80" />
            <div className="flex flex-wrap items-center gap-2">{note}</div>
          </>
        )}
      </div>
      {(extraRight || totalLabel) && (
        <div className="ml-auto flex flex-wrap items-center justify-end gap-x-5 gap-y-2">
          {extraRight}
          {extraRight && totalLabel && <span aria-hidden="true" className="hidden h-4 w-px bg-border/80 sm:inline-block" />}
          {totalLabel && (
            <p className="flex items-baseline gap-2.5">
              <span className="text-xs font-medium text-muted-foreground">{totalLabel}</span>
              <strong className="text-xl font-semibold tracking-tight tabular-nums text-foreground">{totalValue}</strong>
            </p>
          )}
        </div>
      )}
    </div>
  )

  if (embedded) return content
  return <SectionCard compact contentClassName="px-4 py-3">{content}</SectionCard>
}
