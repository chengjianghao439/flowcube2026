import { X } from 'lucide-react'
import { Button } from '@/components/ui/button'

export interface QueryChip {
  key: string
  text: string
  onClear: () => void
  clearAriaLabel?: string
}

/**
 * 已生效筛选条件的小标签行。
 *
 * 查询条件全部收在右上角的「查询」弹窗里，页面上不再平铺第二套筛选控件；但条件必须在页面上
 * 看得见、可逐个移除，否则用户看着一屏筛过的数据却不知道筛了什么。无生效条件时整行不渲染
 * （面板保持干净），因此各页面可以无条件地放这一行。
 */
export function QueryChips({
  chips,
  onClearAll,
  clearLabel = '清空',
  showClearAll,
  inline = false,
}: {
  chips: QueryChip[]
  onClearAll?: () => void
  clearLabel?: string
  showClearAll?: boolean
  inline?: boolean
}) {
  const canClearAll = Boolean(onClearAll) && (showClearAll ?? chips.length > 0)
  if (!chips.length && !canClearAll) return null
  return (
    <div className={inline ? 'contents' : 'flex flex-wrap items-center gap-2'}>
      {chips.map(c => (
        <span
          key={c.key}
          className="fc-query-chip"
        >
          <span className="min-w-0 [overflow-wrap:anywhere]">{c.text}</span>
          <button
            type="button"
            onClick={c.onClear}
            className="inline-flex size-5 shrink-0 items-center justify-center rounded-[4px] hover:bg-primary/10 hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            aria-label={c.clearAriaLabel ?? `移除「${c.text}」`}
          >
            <X className="h-3 w-3" aria-hidden="true" />
          </button>
        </span>
      ))}
      {canClearAll && <Button type="button" size="sm" variant="ghost" onClick={onClearAll}>{clearLabel}</Button>}
    </div>
  )
}
