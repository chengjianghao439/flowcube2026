/**
 * PdaSegmentedControl — PDA 统一分段切换控件
 *
 * 统一用于各 PDA 页面的模式/视图切换（如库存查询、拣货视图、散件盒作业模式），
 * 保持 44px 最小触控高度、清晰选中态与完整 aria-pressed 无障碍语义。
 */
import type { ReactNode } from 'react'

export interface PdaSegmentedOption<T extends string> {
  value: T
  label: ReactNode
  disabled?: boolean
}

interface PdaSegmentedControlProps<T extends string> {
  value: T
  onChange: (next: T) => void
  options: ReadonlyArray<PdaSegmentedOption<T>>
  disabled?: boolean
  ariaLabel?: string
  className?: string
}

export default function PdaSegmentedControl<T extends string>({
  value,
  onChange,
  options,
  disabled = false,
  ariaLabel,
  className = '',
}: PdaSegmentedControlProps<T>) {
  const padClass = options.length >= 4 ? 'px-1.5' : 'px-2.5'
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className={`grid gap-1 rounded-(--radius-group) bg-muted/70 p-1 ${className}`.trim()}
      style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}
    >
      {options.map(opt => {
        const active = value === opt.value
        const itemDisabled = disabled || opt.disabled
        return (
          <button
            key={opt.value}
            type="button"
            disabled={itemDisabled}
            aria-pressed={active}
            onClick={() => onChange(opt.value)}
            className={`min-h-11 rounded-md ${padClass} py-2 text-sm font-semibold transition-all motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 ${
              active
                ? 'bg-card text-primary shadow-xs'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            {opt.label}
          </button>
        )
      })}
    </div>
  )
}
