/**
 * PdaSegmentedControl — PDA 统一分段切换控件
 *
 * 统一用于各 PDA 页面的模式/视图切换（如库存查询、拣货视图、塑料盒作业模式），
 * 保持 44px 最小触控高度、清晰选中态与完整 aria-pressed 无障碍语义。
 */
export interface PdaSegmentedOption<T extends string> {
  value: T
  label: string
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
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className={`grid gap-1 rounded-xl bg-muted p-1 ${className}`.trim()}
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
            className={`min-h-11 rounded-lg px-2.5 py-2 text-xs font-medium transition-colors motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 ${
              active
                ? 'bg-card font-semibold text-primary shadow-sm'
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
