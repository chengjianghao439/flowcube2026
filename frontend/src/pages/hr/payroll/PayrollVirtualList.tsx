import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactElement } from 'react'
import { defaultRangeExtractor, useVirtualizer, type Range, type VirtualItem } from '@tanstack/react-virtual'
import { useSectionActive } from '@/components/layout/SectionVisibilityContext'
import { ReportTable } from '@/components/shared/ReportTable'
import { VirtualTableBody, VIRTUAL_LIST_THRESHOLD, VIRTUAL_TABLE_THRESHOLD } from '@/components/shared/VirtualTableBody'
import type { HrPayrollLine } from '@/api/hr'

type Row = { id: number }
const rowKey = (row: Row) => row.id
const controls = (row: HTMLElement) => row.tabIndex === 0 ? [row]
  : [...row.querySelectorAll<HTMLElement>('input:not(:disabled),button:not(:disabled)')]

/** Tab 跨越虚拟空隙时按原顺序找下一行；首尾让浏览器继续正常移动焦点。 */
function usePayrollNavigation(data: Row[], scrollToIndex: (index: number) => void) {
  const active = useSectionActive()
  const frame = useRef<number | null>(null)
  const cancel = useCallback(() => {
    if (frame.current !== null) cancelAnimationFrame(frame.current)
    frame.current = null
  }, [])
  useLayoutEffect(() => cancel, [active, data, cancel])

  return (event: KeyboardEvent<HTMLElement>) => {
    cancel()
    if (!active || event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
    const { key, target, currentTarget: root } = event
    if (!(target instanceof HTMLElement) || event.altKey || event.metaKey) return
    const row = target.closest<HTMLElement>('[data-index]')
    if (!row || !root.contains(row)) return
    const index = Number(row.dataset.index)
    if (data[index]?.id !== Number(row.dataset.payrollRow)) return
    const rowControls = controls(row)
    const column = rowControls.indexOf(target)
    if (column < 0) return

    let next = index, nextColumn = column
    if (key === 'Tab' && !event.ctrlKey) {
      if (event.shiftKey ? column !== 0 : column !== rowControls.length - 1) return
      next += event.shiftKey ? -1 : 1
      nextColumn = event.shiftKey ? -1 : 0
    } else {
      // 数字输入沿用原生光标、增减和选区操作。Ctrl+Home/End 可跨到全表首尾。
      const editing = target instanceof HTMLInputElement
      if (event.shiftKey || (editing && !event.ctrlKey)) return
      if (key === 'Home') next = 0
      else if (key === 'End') next = data.length - 1
      else if (event.ctrlKey || editing) return
      else if (key === 'ArrowUp') next--
      else if (key === 'ArrowDown') next++
      else if (key === 'ArrowRight') nextColumn++
      else if (key === 'ArrowLeft') nextColumn--
      else return
      if (nextColumn < 0 || nextColumn >= rowControls.length) return
    }
    if (next < 0 || next >= data.length) return
    event.preventDefault()
    const id = data[next].id
    if (next !== index) scrollToIndex(next)
    let tries = 0
    const focus = () => {
      frame.current = null
      if (!root.isConnected || root.closest('[hidden],[inert]') || document.activeElement !== target) return
      const destination = root.querySelector<HTMLElement>(`[data-index="${next}"][data-payroll-row="${id}"]`)
      if (!destination) {
        if (++tries < 20) frame.current = requestAnimationFrame(focus)
        return
      }
      const options = controls(destination)
      const control = options.at(nextColumn) ?? options[0]
      if (!control) return
      control.focus()
      const reveal = () => control.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      reveal()
      // 远端行挂载及旧焦点行解除固定后，行高校正可能再次移走光标。
      if (Math.abs(next - index) > 1) {
        frame.current = requestAnimationFrame(() => {
          frame.current = null
          if (document.activeElement === control && !root.closest('[hidden],[inert]')) reveal()
        })
      }
    }
    focus()
  }
}

interface ListProps<T extends Row> {
  label: string
  data: T[]
  className: string
  readOnly?: boolean
  retainFocusedRow?: boolean
  children: (row: T) => ReactElement
}

export function PayrollVirtualList<T extends Row>(props: ListProps<T>) {
  if (props.data.length < VIRTUAL_LIST_THRESHOLD) return <div className={props.className}>{props.data.map(props.children)}</div>
  return <WindowedList {...props} />
}

function WindowedList<T extends Row>({ label, data, readOnly, retainFocusedRow, children }: ListProps<T>) {
  const root = useRef<HTMLDivElement>(null)
  const active = useSectionActive()
  const [focused, setFocused] = useState<number | null>(null)
  const pinned = focused == null ? -1 : data.findIndex(row => row.id === focused)
  const rangeExtractor = useCallback((range: Range) => {
    const indexes = defaultRangeExtractor(range)
    return pinned < 0 || indexes.includes(pinned) ? indexes : [...indexes, pinned].sort((a, b) => a - b)
  }, [pinned])
  // 两张侧表各自滚动。隐藏时保留测量值和窗口，避免被工作区的滚动位置覆盖。
  const last = useRef<{ items: VirtualItem[]; height: number; offset: number }>({ items: [], height: 0, offset: 0 })
  const itemKey = useCallback((index: number) => data[index].id, [data])
  const virtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    count: data.length,
    // 首尾定位后 ref 测量会校正滚动位置，此时 React 仍在提交新挂载的行。
    useFlushSync: false,
    getScrollElement: () => active ? root.current : null,
    getItemKey: itemKey,
    estimateSize: () => 56,
    measureElement: node => node.getBoundingClientRect().height,
    overscan: 6,
    rangeExtractor,
    initialOffset: () => last.current.offset,
  })
  const items = active ? virtualizer.getVirtualItems() : last.current.items
  const height = active ? virtualizer.getTotalSize() : last.current.height
  useLayoutEffect(() => {
    if (active) last.current = { items, height, offset: root.current?.scrollTop ?? 0 }
  }, [active, items, height])
  const onKeyDown = usePayrollNavigation(data, index => virtualizer.scrollToIndex(index, { align: 'auto' }))

  return <div ref={root} role="list" aria-label={label} className="max-h-72 overflow-y-auto"
    onKeyDown={onKeyDown}
    onFocusCapture={event => {
      const row = event.target.closest<HTMLElement>('[data-payroll-row]')
      if (active && row) {
        setFocused(Number(row.dataset.payrollRow))
        // 弹窗关闭会用 preventScroll 回焦，原行可能仍在窗口之外。
        virtualizer.scrollToIndex(Number(row.dataset.index), { align: 'auto' })
      }
    }}
    onBlurCapture={event => {
      if (!retainFocusedRow && (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget))) setFocused(null)
    }}>
    <div role="presentation" className="relative" style={{ height }}>
      {items.map(item => {
        const row = data[item.index]
        return row && <div role="listitem" key={item.key} data-index={item.index} data-payroll-row={row.id}
          aria-posinset={item.index + 1} aria-setsize={data.length} tabIndex={readOnly ? 0 : undefined}
          ref={virtualizer.measureElement}
          className="absolute inset-x-0 top-0 border-b border-border/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          style={{ transform: `translateY(${item.start}px)` }}>
          {children(row)}
        </div>
      })}
    </div>
  </div>
}

export function PayrollLineTable({ data, head, editable, children }: {
  data: HrPayrollLine[]
  head: ReactElement
  editable: boolean
  children: (line: HrPayrollLine, focusable: boolean) => ReactElement
}) {
  const virtual = data.length >= VIRTUAL_TABLE_THRESHOLD
  const renderRow = (line: HrPayrollLine) => children(line, virtual && !editable)
  const scroll = useRef<((index: number) => void) | null>(null)
  const composing = useRef<EventTarget | null>(null)
  const active = useSectionActive()
  useLayoutEffect(() => {
    if (!active) composing.current = null
  }, [active])
  const register = useCallback((move: typeof scroll.current) => { scroll.current = move }, [])
  const onKeyDown = usePayrollNavigation(data, index => scroll.current?.(index))
  return <ReportTable className="fc-table-compact w-full" aria-label="工资明细" aria-rowcount={data.length + 1}
    onCompositionStartCapture={event => { composing.current = event.target }}
    onCompositionEndCapture={() => { composing.current = null }}
    onBlurCapture={() => { composing.current = null }}
    onKeyDown={virtual ? event => { if (event.target !== composing.current) onKeyDown(event) } : undefined}>
    {head}
    {virtual
      ? <VirtualTableBody data={data} columns={editable ? 6 : 5} getRowKey={rowKey} renderRow={renderRow} preserveFocus onScrollToIndexReady={register} />
      : <tbody>{data.map(renderRow)}</tbody>}
  </ReportTable>
}
