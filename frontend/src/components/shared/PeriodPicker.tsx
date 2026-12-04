import { useMemo, useState } from 'react'
import { Calendar, ChevronLeft, ChevronRight } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { beijingPeriod } from '@/lib/dateTime'
import { cn } from '@/lib/utils'

interface PeriodPickerProps {
  value: string
  onChange: (period: string) => void
  id?: string
  placeholder?: string
  disabled?: boolean
  className?: string
  inputClassName?: string
  'aria-label'?: string
  'aria-invalid'?: boolean
  'aria-describedby'?: string
  /** 是否保留原始输入（不自动剔除非数字，用于需要展示校验错误提示的场景如总账） */
  allowRawInput?: boolean
}

const MONTHS = ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12'] as const

function parseValidPeriod(value: string): { year: number; month: number } | null {
  const m = /^(\d{4})(0[1-9]|1[0-2])$/.exec(value.trim())
  if (!m) return null
  return { year: Number(m[1]), month: Number(m[2]) }
}

function formatPeriod(year: number, month: number): string {
  return `${String(year).padStart(4, '0')}${String(month).padStart(2, '0')}`
}

function shiftPeriod(value: string, deltaMonths: number): string {
  const base = parseValidPeriod(value) ?? parseValidPeriod(beijingPeriod()) ?? { year: 2026, month: 1 }
  const total = base.year * 12 + (base.month - 1) + deltaMonths
  const nextYear = Math.max(1970, Math.min(2099, Math.floor(total / 12)))
  const nextMonth = ((total % 12) + 12) % 12 + 1
  return formatPeriod(nextYear, nextMonth)
}

/**
 * 会计/工资期间选择器（YYYYMM）：
 * 保留直接键盘输入（兼容快捷录入与既有表单校验），同时提供上/下月快速切换与年/月弹窗面板。
 */
export function PeriodPicker({
  value,
  onChange,
  id,
  placeholder = 'YYYYMM',
  disabled = false,
  className,
  inputClassName,
  'aria-label': ariaLabel,
  'aria-invalid': ariaInvalid,
  'aria-describedby': ariaDescribedBy,
  allowRawInput = false,
}: PeriodPickerProps) {
  const [open, setOpen] = useState(false)
  const parsed = useMemo(() => parseValidPeriod(value), [value])
  const currentPeriod = beijingPeriod()
  const [viewYear, setViewYear] = useState<number>(() => parsed?.year ?? Number(currentPeriod.slice(0, 4)))

  const handleOpenChange = (next: boolean) => {
    if (next) {
      const p = parseValidPeriod(value)
      setViewYear(p?.year ?? Number(beijingPeriod().slice(0, 4)))
    }
    setOpen(next)
  }

  return (
    <div className={cn('inline-flex items-center gap-1', className)}>
      <Button
        type="button"
        variant="outline"
        size="icon"
        disabled={disabled}
        aria-label="上一期间"
        title="上一期间"
        className="h-9 w-8 shrink-0"
        onClick={() => onChange(shiftPeriod(value, -1))}
      >
        <ChevronLeft aria-hidden="true" className="h-3.5 w-3.5" />
      </Button>
      <div className="relative flex items-center">
        <Input
          id={id}
          value={value}
          disabled={disabled}
          inputMode="numeric"
          placeholder={placeholder}
          aria-label={ariaLabel}
          aria-invalid={ariaInvalid}
          aria-describedby={ariaDescribedBy}
          onChange={e => {
            const next = allowRawInput
              ? e.target.value
              : e.target.value.replace(/\D/g, '').slice(0, 6)
            onChange(next)
          }}
          className={cn('h-9 w-32 pr-8 font-mono tabular-nums', inputClassName)}
        />
        <Popover open={open} onOpenChange={handleOpenChange}>
          <PopoverTrigger asChild>
            <button
              type="button"
              disabled={disabled}
              aria-label="打开期间选择面板"
              title="选择年月"
              className="absolute right-1.5 inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40"
            >
              <Calendar aria-hidden="true" className="h-3.5 w-3.5" />
            </button>
          </PopoverTrigger>
          <PopoverContent align="start" className="w-60 p-3">
            <div className="mb-2.5 flex items-center justify-between">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-7 w-7"
                aria-label="上一年"
                onClick={() => setViewYear(y => Math.max(1970, y - 1))}
              >
                <ChevronLeft aria-hidden="true" className="h-3.5 w-3.5" />
              </Button>
              <span className="text-sm font-semibold tabular-nums text-foreground">{viewYear} 年</span>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-7 w-7"
                aria-label="下一年"
                onClick={() => setViewYear(y => Math.min(2099, y + 1))}
              >
                <ChevronRight aria-hidden="true" className="h-3.5 w-3.5" />
              </Button>
            </div>
            <div className="grid grid-cols-3 gap-1.5">
              {MONTHS.map((mm, idx) => {
                const candidate = `${viewYear}${mm}`
                const isSelected = value.trim() === candidate
                const isCurrent = currentPeriod === candidate
                return (
                  <button
                    key={mm}
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() => {
                      onChange(candidate)
                      setOpen(false)
                    }}
                    className={cn(
                      'h-8 rounded-md text-xs font-medium tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      isSelected
                        ? 'bg-primary text-primary-foreground'
                        : isCurrent
                          ? 'border border-primary/40 bg-accent text-accent-foreground hover:bg-accent/80'
                          : 'text-foreground hover:bg-muted',
                    )}
                  >
                    {idx + 1} 月
                  </button>
                )
              })}
            </div>
            <div className="mt-2.5 flex justify-end border-t border-border pt-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs"
                onClick={() => {
                  const now = beijingPeriod()
                  onChange(now)
                  setOpen(false)
                }}
              >
                本月（{currentPeriod}）
              </Button>
            </div>
          </PopoverContent>
        </Popover>
      </div>
      <Button
        type="button"
        variant="outline"
        size="icon"
        disabled={disabled}
        aria-label="下一期间"
        title="下一期间"
        className="h-9 w-8 shrink-0"
        onClick={() => onChange(shiftPeriod(value, 1))}
      >
        <ChevronRight aria-hidden="true" className="h-3.5 w-3.5" />
      </Button>
    </div>
  )
}
