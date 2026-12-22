import { ResizableTable } from '@/components/shared/ResizableTable'
import { useCallback, useRef } from 'react'
import { Inbox } from 'lucide-react'
import { moveFinderFocus } from '@/lib/finderNavigation'
import type { FinderColumn } from '@/types/finder'
import { VirtualTableBody, VIRTUAL_TABLE_THRESHOLD } from '@/components/shared/VirtualTableBody'
import { cn } from '@/lib/utils'

/** Opt-in presentation for the sale customer picker; selection remains in CustomerFinder. */
export function FinderDataTable<T extends Record<string, unknown>>({ columns, data, selected, onSelect, onConfirm, getRowKey, isLoading, emptyText = '没有匹配的客户' }: {
  columns: FinderColumn<T>[]; data: T[]; selected: T | null; onSelect: (row: T) => void
  onConfirm: (row: T) => void; getRowKey: (row: T) => number; isLoading: boolean; emptyText?: string
}) {
  const scrollToIndex = useRef<((index: number) => void) | null>(null)
  const registerScroll = useCallback((scroll: ((index: number) => void) | null) => { scrollToIndex.current = scroll }, [])
  const renderRow = (row: T, index: number) => {
    const isSelected = selected ? getRowKey(selected) === getRowKey(row) : false
    return <tr key={getRowKey(row)} role="row" data-finder-key={getRowKey(row)} aria-selected={isSelected} tabIndex={0}
      onClick={() => onSelect(row)} onDoubleClick={() => onConfirm(row)}
      onKeyDown={event => {
        if (isLoading) return
        if (event.key === ' ') { event.preventDefault(); onSelect(row) }
        if (event.key === 'Enter') { event.preventDefault(); onConfirm(row) }
        moveFinderFocus(event, data, index, getRowKey, scrollToIndex.current)
      }} className={cn('cursor-pointer border-b border-border/50 text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring', isSelected ? 'bg-primary/[0.08]' : 'hover:bg-muted/40')}>
      {columns.map((column, colIndex) => <td role="gridcell" key={column.key} className={cn('break-words px-4 py-2.5 leading-5', column.align === 'right' && 'text-right', column.align === 'center' && 'text-center', colIndex === 0 && isSelected && 'shadow-[inset_3px_0_0_hsl(var(--primary))]')}>
        {column.render ? column.render(row[column.key], row) : row[column.key] != null && row[column.key] !== '' ? String(row[column.key]) : '—'}
      </td>)}
    </tr>
  }
  return <ResizableTable columns={columns.map(column => ({ key: column.key, title: column.title, align: column.align, width: typeof column.width === 'number' ? column.width : typeof column.width === 'string' && /^\d+(?:\.\d+)?px$/.test(column.width) ? Number.parseFloat(column.width) : 160 }))}
    columnStorageKey={`finder:${columns.map(column => `${column.key}:${column.title}`).join('|')}`} minWidth={540} stickyHeader role="grid" aria-label="查询结果" aria-readonly="true" aria-busy={isLoading} aria-rowcount={data.length + 1}>
    {data.length >= VIRTUAL_TABLE_THRESHOLD ? <VirtualTableBody data={data} columns={columns.length} getRowKey={getRowKey} renderRow={renderRow} onScrollToIndexReady={registerScroll} /> : <tbody>{data.map(renderRow)}</tbody>}
    {!data.length && <tbody><tr><td colSpan={columns.length} className="px-4 py-14 text-center text-sm text-muted-foreground">
      {isLoading ? '正在查询…' : (
        <>
          <Inbox aria-hidden="true" className="mx-auto mb-2 h-7 w-7 opacity-30" />
          <p>{emptyText}</p>
        </>
      )}
    </td></tr></tbody>}
  </ResizableTable>
}
