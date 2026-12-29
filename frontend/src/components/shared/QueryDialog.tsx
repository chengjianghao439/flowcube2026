import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { AppDialog } from './AppDialog'
import { DatePickerResetContext } from './DatePickerResetContext'
import { Button } from '@/components/ui/button'

interface QueryDialogProps {
  open: boolean
  dialogId: string
  title: ReactNode
  description?: ReactNode
  width?: number
  children: ReactNode
  onClose: () => void
  onReset: () => void
  onApply: () => void
  applyDisabled?: boolean
  resetLabel?: string
  onOpenAutoFocus?: (event: Event) => void
  onCloseAutoFocus?: (event: Event) => void
}

/** 查询只管理外壳：字段、草稿、默认口径和应用时机由原调用方负责。 */
export function QueryDialog({ open, dialogId, title, description, width = 520, children, onClose, onReset, onApply,
  applyDisabled = false, resetLabel = '重置', onOpenAutoFocus, onCloseAutoFocus }: QueryDialogProps) {
  const bodyRef = useRef<HTMLDivElement>(null)
  const [dateReset, setDateReset] = useState(0)
  function reset() {
    onReset()
    setDateReset(n => n + 1)
  }
  function datesValid() {
    // 日期的非法原文不会覆盖父组件里上一次合法的值，应用条件前必须核对实际输入。
    const field = bodyRef.current?.querySelector<HTMLInputElement>('.fc-date-picker input:invalid')
    if (!field) return true
    field.checkValidity()
    field.focus()
    return false
  }
  function firstCondition() {
    // 日期控件聚焦会自动展开日历；优先进入文本条件，其次进入安全的选择入口。
    const available = (field: HTMLElement) => !field.matches(':disabled,[readonly],[aria-disabled="true"]')
      && !field.closest('.fc-date-picker,[hidden],[inert],[aria-hidden="true"]')
    const input = Array.from(bodyRef.current?.querySelectorAll<HTMLInputElement>('input:not([type]),input[type="text"],input[type="search"]') ?? [])
      .find(available)
    const target = input ?? Array.from(bodyRef.current?.querySelectorAll<HTMLElement>('button,[role="combobox"]') ?? []).find(available)
    return { input, target }
  }
  function focusCondition(event: Event) {
    onOpenAutoFocus?.(event)
    if (event.defaultPrevented) return
    const { input, target } = firstCondition()
    if (!target) return
    event.preventDefault()
    target.focus()
    input?.select()
  }
  useLayoutEffect(() => {
    if (!dateReset) return
    const { input, target } = firstCondition()
    target?.focus()
    input?.select()
  }, [dateReset])
  return (
    <AppDialog open={open} dialogId={dialogId} title={title} defaultWidth={width}
      resizable={false} sizeToContent captureFocusOnOpen descriptionInHeader
      description={description}
      onOpenChange={next => { if (!next) onClose() }}
      onOpenAutoFocus={focusCondition} onCloseAutoFocus={onCloseAutoFocus}
      footer={<div className="fc-query-dialog-actions flex flex-wrap items-center justify-between gap-2">
        <Button variant="ghost" onClick={reset}>{resetLabel}</Button>
        <div className="flex items-center gap-2">
          <Button variant="outline" onClick={onClose}>取消</Button>
          <Button onClick={() => { if (datesValid()) onApply() }} disabled={applyDisabled}>查询</Button>
        </div>
      </div>}
    >
      <div ref={bodyRef} className="fc-query-dialog-content min-w-0"
        onKeyDownCapture={event => {
          if (event.key !== 'Enter' || !(event.target instanceof HTMLInputElement)) return
          // 保留输入法原生选字，并阻止下层字段把这次回车当作查询。
          if (event.nativeEvent.isComposing || event.keyCode === 229 || event.repeat) {
            event.stopPropagation()
            return
          }
          // 无效输入框自身的回车由 DatePicker 收起日历并展示原因。
          if (!event.target.matches('.fc-date-picker input:invalid') && !datesValid()) {
            event.preventDefault()
            event.stopPropagation()
          }
        }}
      >
        <DatePickerResetContext.Provider value={dateReset}>{children}</DatePickerResetContext.Provider>
      </div>
    </AppDialog>
  )
}
