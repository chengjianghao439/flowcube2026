/**
 * PickerField — 「从弹窗里挑一条记录」的统一字段。
 *
 * 2026-09-19 合并自两个组件：表单用 `FinderTrigger`（做成输入框样、无清除按钮），
 * 查询弹窗用 `QueryPickerField`（做成按钮样、有清除按钮）。同一个动作两种长相，
 * 用户在销售单表头与销售查询弹窗里看到的东西不一样，会问「这里到底能不能打字」。
 *
 * 统一为：**输入框样式（点击弹出查找器）+ 已选时的清除 X**。
 * 电脑端沿共享 36px 基准，长文本完整换行并自动增高；调用方可调整最小高度。
 * 即使查询表单沿用 h-9，也不能把长选择结果压回固定高度。
 */
import type { AriaAttributes } from 'react'
import { Search, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

export function PickerField({ id, label, value, placeholder, onOpen, onClear, onDoubleClick, disabled, className, 'aria-invalid': invalid, 'aria-describedby': describedBy }: {
  id?: string
  /** 给了就渲染内置 label（查询弹窗用）；表单场景通常外部已有 Label，不传 */
  label?: string
  value: string
  placeholder: string
  onOpen?: () => void
  /** 给了才显示清除按钮 */
  onClear?: () => void
  onDoubleClick?: () => void
  disabled?: boolean
  className?: string
} & Pick<AriaAttributes, 'aria-invalid' | 'aria-describedby'>) {
  const field = (
    <div className="fc-picker-field flex min-w-0 items-center gap-1">
      <button
        id={id}
        aria-invalid={invalid}
        aria-describedby={describedBy}
        type="button"
        onClick={onOpen}
        onDoubleClick={onDoubleClick}
        disabled={disabled || !onOpen}
        className={cn(
          'fc-picker-trigger min-h-10 !h-auto w-full min-w-0 whitespace-normal [overflow-wrap:anywhere] rounded-md border border-input bg-background px-3 py-2',
          'text-left text-sm transition-colors',
          'hover:border-primary hover:bg-muted/30',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
          'disabled:cursor-not-allowed disabled:opacity-50',
          className,
        )}
      >
        <span className="fc-picker-value">{value
          ? <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere] text-foreground">{value}</span>
          : <span className="text-muted-foreground">{placeholder}</span>}</span>
        <Search aria-hidden="true" className="fc-picker-icon hidden h-3.5 w-3.5 shrink-0" />
      </button>
      {value && onClear ? (
        <Button type="button" variant="ghost" size="icon" className="shrink-0" onClick={onClear} disabled={disabled} aria-label={`清除${label ?? '选择'}`}>
          <X aria-hidden="true" className="h-4 w-4" />
        </Button>
      ) : null}
    </div>
  )
  if (!label) return field
  return (
    <label className="flex flex-col gap-1">
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      {field}
    </label>
  )
}
