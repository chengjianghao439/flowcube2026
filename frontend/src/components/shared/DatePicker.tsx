import * as React from 'react'
import { format, parse, isValid } from 'date-fns'
import { CalendarIcon } from 'lucide-react'
import { Calendar } from '@/components/ui/calendar'
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import { cn } from '@/lib/utils'
import { useSectionActive } from '@/components/layout/SectionVisibilityContext'
import { DatePickerResetContext } from './DatePickerResetContext'

const DATE_FMT = 'yyyy-MM-dd'
const INVALID_DATE_MESSAGE = '请输入有效日期，格式为 YYYY-MM-DD。'

function parseStrict(value?: string): Date | undefined {
  if (!value) return undefined
  const d = parse(value, DATE_FMT, new Date())
  return isValid(d) ? d : undefined
}

/** 宽容解析用户手输的文本：允许 2026-6-1 这类不补零的写法 */
function parseTyped(text: string): Date | undefined {
  const m = text.trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/)
  if (!m) return undefined
  const [, y, mo, d] = m
  const padded = `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`
  return parseStrict(padded)
}

interface DatePickerProps {
  id?: string
  /** 查询中的外层 label 可能包含日历 portal；显式名称避免混入整个月份。 */
  'aria-label'?: string
  'aria-invalid'?: boolean
  'aria-describedby'?: string
  /** 受控值，格式 yyyy-MM-dd；空字符串表示未选择 */
  value: string
  onChange: (value: string) => void
  onEnter?: (value: string) => void
  /** 可选范围下限（yyyy-MM-dd），超出禁用 */
  min?: string
  /** 可选范围上限（yyyy-MM-dd），超出禁用 */
  max?: string
  placeholder?: string
  className?: string
  disabled?: boolean
}

const WRAPPER_LAYOUT_RE = /^(?:(?:sm|md|lg|xl|2xl):)?(?:w-|min-w-|max-w-|flex(?:$|-)|basis-|grow(?:$|-)|shrink(?:$|-)|col-span-)/

function splitPickerClasses(className?: string) {
  if (!className) return { wrapper: 'w-full', input: undefined as string | undefined }
  const wrapperTokens: string[] = []
  const inputTokens: string[] = []
  for (const token of className.trim().split(/\s+/)) {
    if (!token) continue
    if (WRAPPER_LAYOUT_RE.test(token)) wrapperTokens.push(token)
    else inputTokens.push(token)
  }
  const hasWidthOrFlex = wrapperTokens.some(t => /(?:^|:)(?:w-|flex(?:$|-)|basis-)/.test(t))
  if (!hasWidthOrFlex) wrapperTokens.unshift('w-full')
  return { wrapper: wrapperTokens.join(' '), input: inputTokens.join(' ') || undefined }
}

/** 统一日期选择控件：可直接输入 yyyy-MM-dd，也可点击日历图标弹出选择——跨度大时打字比翻页快 */
export function DatePicker({ id, 'aria-label': ariaLabel, 'aria-invalid': invalid, 'aria-describedby': describedBy, value, onChange, onEnter, min, max, placeholder = 'yyyy-mm-dd', className, disabled }: DatePickerProps) {
  const { wrapper: wrapperLayoutClass, input: inputClass } = splitPickerClasses(className)
  const [open, setOpen] = React.useState(false)
  const inputRef = React.useRef<HTMLInputElement>(null)
  const menuRef = React.useRef<HTMLDivElement>(null)
  const errorId = React.useId()
  const skipFocusOpen = React.useRef(false)
  const interactedOutside = React.useRef(false)
  const active = useSectionActive()
  const current = React.useRef({ active, disabled })
  current.current = { active, disabled }
  const [text, setText] = React.useState(value)
  const [showError, setShowError] = React.useState(false)
  const resetCount = React.useContext(DatePickerResetContext)
  const selected = parseStrict(value)
  const minDate = parseStrict(min)
  const maxDate = parseStrict(max)

  // 外部 value 变化（如日历选中、重置）时同步输入框展示文本
  React.useEffect(() => {
    setText(value)
    setShowError(false)
    inputRef.current?.setCustomValidity('')
  }, [value, resetCount])

  function acceptValue(next: string) {
    setText(next)
    setShowError(false)
    inputRef.current?.setCustomValidity('')
    onChange(next)
  }

  function commitText() {
    if (text === value && !showError) return
    const trimmed = text.trim()
    const parsed = parseTyped(trimmed)
    if (trimmed && !parsed) {
      setShowError(true)
      return
    }
    acceptValue(parsed ? format(parsed, DATE_FMT) : '')
  }

  return (
    <span className={cn('fc-date-picker-wrap block max-w-full', wrapperLayoutClass)}>
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverAnchor asChild>
        <div className="fc-date-picker relative flex items-center">
          <input
            ref={inputRef}
            id={id}
            aria-label={ariaLabel}
            aria-invalid={invalid || showError || undefined}
            aria-describedby={[describedBy, showError ? errorId : undefined].filter(Boolean).join(' ') || undefined}
            type="text"
            value={text}
            placeholder={placeholder}
            disabled={disabled}
            onChange={e => {
              const next = e.currentTarget.value
              const malformed = next.trim() !== '' && !parseTyped(next)
              e.currentTarget.setCustomValidity(malformed ? INVALID_DATE_MESSAGE : '')
              setText(next)
              if (!malformed) setShowError(false)
            }}
            onBlur={commitText}
            onInvalid={() => setShowError(true)}
            onKeyDown={e => {
              if (e.key === 'Tab' && open && !e.altKey && !e.ctrlKey && !e.metaKey) {
                if (e.currentTarget.validity.customError) {
                  // 不把 Tab 留在正在退出的面板里，原文和内联提示保留在输入框旁。
                  interactedOutside.current = true
                  setShowError(true)
                  setOpen(false)
                } else if (!e.shiftKey) {
                  const first = menuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled):not([tabindex="-1"])')
                  if (first) {
                    e.preventDefault()
                    first.focus()
                  }
                }
                return
              }
              if (e.key === 'ArrowDown' && !open && !disabled) {
                e.preventDefault()
                setOpen(true)
                return
              }
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault()
                if (e.currentTarget.validity.customError) {
                  setShowError(true)
                  setOpen(false)
                  return
                }
                const parsed = parseTyped(text)
                e.currentTarget.blur()
                if (onEnter && (!text.trim() || parsed)) onEnter(parsed ? format(parsed, DATE_FMT) : '')
              }
            }}
            onFocus={e => {
              if (skipFocusOpen.current) { skipFocusOpen.current = false; return }
              if (!e.currentTarget.validity.customError) setOpen(true)
            }}
            className={cn(
              'h-9 w-full rounded-md border border-input bg-background py-2 pl-9 pr-3 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50',
              (invalid || showError) && 'border-destructive/60',
              inputClass,
            )}
          />
          {/* Input comes first so an enclosing label identifies the date,
              rather than the separate calendar icon button. */}
          <button
            type="button"
            tabIndex={-1}
            disabled={disabled}
            onClick={() => setOpen(o => !o)}
            className="absolute left-3 flex h-4 w-4 items-center justify-center text-muted-foreground/60 transition-colors hover:text-foreground disabled:pointer-events-none"
            aria-label="打开日历选择"
          >
            <CalendarIcon className="h-4 w-4" />
          </button>
        </div>
      </PopoverAnchor>
      <PopoverContent ref={menuRef} hidden={!open} aria-label="选择日期" className="fc-date-menu w-auto p-0" align="start"
        onClick={event => {
          // 选日会移除按钮。隐式 label 的默认点击若继续转给输入框，会立即重开日历。
          if (event.currentTarget.closest('label')) event.preventDefault()
        }}
        onOpenAutoFocus={event => { event.preventDefault(); interactedOutside.current = false }}
        onFocusOutside={event => { if (event.target === inputRef.current) event.preventDefault() }}
        onInteractOutside={event => { if (!event.defaultPrevented) interactedOutside.current = true }}
        onEscapeKeyDown={event => { event.preventDefault(); event.stopPropagation(); setOpen(false) }}
        onCloseAutoFocus={event => {
          if (interactedOutside.current) return
          event.preventDefault()
          const input = inputRef.current
          if (!current.current.active || current.current.disabled || !input?.isConnected || input.closest('[hidden],[inert]')) return
          if (document.activeElement !== input) { skipFocusOpen.current = true; input.focus({ preventScroll: true }) }
        }}>
        {/* 视口高度不足时只滚动日历本体，底部"清除/今天"始终可见 */}
        <div className="flex max-h-[var(--radix-popper-available-height)] flex-col">
          <div className="min-h-0 overflow-y-auto">
            <Calendar
              mode="single"
              selected={selected}
              defaultMonth={selected}
              onSelect={(d) => {
                acceptValue(d ? format(d, DATE_FMT) : '')
                setOpen(false)
              }}
              disabled={(d) => (minDate ? d < minDate : false) || (maxDate ? d > maxDate : false)}
            />
          </div>
          <div className="fc-date-footer flex shrink-0 items-center justify-between border-t px-3 py-2">
            <button
              type="button"
              className="rounded-sm text-sm text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => { acceptValue(''); setOpen(false) }}
            >
              清除
            </button>
            <button
              type="button"
              className="rounded-sm text-sm text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => { acceptValue(format(new Date(), DATE_FMT)); setOpen(false) }}
            >
              今天
            </button>
          </div>
        </div>
      </PopoverContent>
    </Popover>
    {showError && <span id={errorId} role="alert" className="mt-1 block text-xs text-destructive-ink">{INVALID_DATE_MESSAGE}</span>}
    </span>
  )
}
