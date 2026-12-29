import { useCallback, useEffect, useId, useMemo, type ReactNode } from 'react'
import { useTableColumns, isAction } from './useTableColumns'
import { VirtualTableBody, VIRTUAL_LIST_THRESHOLD } from './VirtualTableBody'
import { ArrowLeftToLine, ArrowRightToLine, Inbox } from 'lucide-react'
import { TableTextPreview } from './TableTextPreview'
import { TableColumnHeader } from './TableColumnHeader'
import { useSectionActive } from '@/components/layout/SectionVisibilityContext'
import type { TableColumn } from '@/types'
import { useTableScroll } from './useTableScroll'

interface DataTableProps<T extends object> {
  columns: TableColumn<T>[]
  data: T[]
  loading?: boolean
  /** 后台静默刷新中（已有数据时顶部显示细进度条，不替换行内容） */
  isFetching?: boolean
  /** 达到列表阈值时仅渲染可见行，选择和导出仍使用完整数据。 */
  virtualized?: boolean
  /** 虚拟行内有键盘操作时保留聚焦行，失焦后恢复普通可视范围。 */
  preserveFocus?: boolean
  /** 行内打开模态时暂存原聚焦行，供关闭后的原按钮回焦。 */
  retainFocusedRow?: boolean
  rowKey?: keyof T
  emptyText?: string
  /** 页面按当前查询状态提供空态说明与操作；不影响表头、加载或行数据。 */
  emptyState?: ReactNode
  /** 兼容旧用法：等价于 selectionMode="multiple" */
  selectable?: boolean
  /** 多选模式：显示 checkbox 列，受控 selectedIds/onSelectionChange */
  selectionMode?: 'multiple'
  /** 多选模式下哪些行可勾选（返回 false 的行 checkbox 禁用） */
  selectableCheck?: (row: T) => boolean
  selectedIds?: Set<number>
  /** 选中变化回调（onSelectChange 的别名，命名与 selectionMode 呼应） */
  onSelectionChange?: (ids: Set<number>) => void
  onSelectChange?: (ids: Set<number>) => void
  onRowDoubleClick?: (row: T) => void
  columnStorageKey?: string
  /** 当前排序字段（配合 col.sortable 使用），受控由调用方维护 */
  sortKey?: string
  sortDirection?: 'asc' | 'desc'
  onSortChange?: (key: string) => void
  /**
   * 默认按百分比铺满容器，兼容旧比例设置；手动调整后按像素独立记忆列宽。
   * 没有已保存宽度时使用 col.width 的默认布局。
   */
  fluid?: boolean
  /** 可聚焦的横向滚动区名称。 */
  scrollLabel?: string
  /** 仅在首列为单号、末列为操作且中间仍有空间时固定两端。 */
  pinOrderEdges?: boolean
}

const scrollCellClass = 'overflow-x-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring'

function updateScrollableCell(cell: HTMLElement, overflow: boolean) {
  if (overflow) {
    cell.tabIndex = 0
    cell.setAttribute('role', 'group')
    cell.setAttribute('aria-label', `${cell.dataset.scrollTitle || '单元格'}，可横向滚动`)
  } else if (cell.hasAttribute('tabindex')) {
    cell.removeAttribute('tabindex')
    cell.removeAttribute('role')
    cell.removeAttribute('aria-label')
  }
}

export default function DataTable<T extends object>({
  columns, data, loading = false, isFetching = false, virtualized = false, preserveFocus = false, retainFocusedRow = false,
  rowKey = 'id' as keyof T, emptyText = '暂无数据', emptyState,
  selectable = false, selectionMode, selectedIds, onSelectChange, onSelectionChange, selectableCheck,
  onRowDoubleClick,
  columnStorageKey,
  sortKey, sortDirection, onSortChange,
  fluid = false, scrollLabel, pinOrderEdges = false,
}: DataTableProps<T>) {
  const isSelectEnabled = !!(selectable || selectionMode)
  const { orderedColumns, usesPercent, getColumnWidth, getPercentColumnWidth, percentMinWidth, colgroupRef, tableRef, tableWidth, setDraggingKey, draggingKey, moveColumn, startResize, fitColumn, resizeCleanupRef, measureWidths, savePixelWidths } = useTableColumns({ columns, fluid, columnStorageKey, isSelectEnabled, fitData: virtualized ? data : undefined })
  const sectionActive = useSectionActive()
  const scrollHintId = useId()
  // 全站表格统一取消首尾列固定，横向滚动时整表随容器自然滑动。
  void pinOrderEdges
  const { scrollRef, scrollable } = useTableScroll(false)
  const titles = !scrollLabel && scrollable
    ? orderedColumns.map(column => column.title.trim()).filter(Boolean).slice(0, 2).join('、')
    : ''
  const scrollName = scrollLabel || (scrollable ? `${titles || '表格'}，可横向滚动` : undefined)

  const hasScrollableCells = orderedColumns.some(col => col.noWrap || isAction(String(col.key), col.title))
  useEffect(() => {
    const table = tableRef.current
    if (!table || !hasScrollableCells || !sectionActive) return
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(entries => {
      const updates: [HTMLElement, boolean][] = entries.map(({ target }) => {
        const el = target as HTMLElement
        const width = el.clientWidth
        return [el, width > 0 && el.scrollWidth > width]
      })
      for (const [el, overflow] of updates) updateScrollableCell(el, overflow)
    })
    let measured = new Set<HTMLElement>()
    const measureCells = () => {
      const cells = new Set(table.querySelectorAll<HTMLElement>(':scope > tbody > tr > td > [data-table-cell-scroll]'))
      for (const cell of measured) {
        if (cells.has(cell)) continue
        resize?.unobserve(cell)
        updateScrollableCell(cell, false)
      }
      // 读写分离：先批量读取 scrollWidth/clientWidth，再统一写 tabindex，避免每格强制回流
      const nextStates: [HTMLElement, boolean][] = []
      for (const cell of cells) {
        if (!measured.has(cell)) resize?.observe(cell)
        const width = cell.clientWidth
        nextStates.push([cell, width > 0 && cell.scrollWidth > width])
      }
      for (const [cell, overflow] of nextStates) updateScrollableCell(cell, overflow)
      measured = cells
    }
    measureCells()
    // MutationObserver 自身已将同微任务内的 DOM 变更合批为一次回调，配合读写分离避免重排风暴。
    const content = new MutationObserver(measureCells)
    content.observe(table, {
      subtree: true, childList: true, characterData: true, attributeFilter: ['data-table-cell-scroll', 'data-scroll-title'],
    })
    return () => {
      content.disconnect()
      resize?.disconnect()
      for (const cell of measured) updateScrollableCell(cell, false)
    }
  }, [hasScrollableCells, sectionActive, tableRef])

  const enabledIds = useMemo(() => !isSelectEnabled ? [] : data.filter(row => !selectableCheck || selectableCheck(row))
    .map(row => Number((row as Record<string, unknown>)[String(rowKey)])), [data, isSelectEnabled, rowKey, selectableCheck])
  const allSelected = enabledIds.length > 0 && enabledIds.every(id => selectedIds?.has(id))
  const someSelected = !allSelected && enabledIds.some(id => selectedIds?.has(id))

  const handleSelectChange = (next: Set<number>) => {
    if (onSelectionChange) onSelectionChange(next)
    else onSelectChange?.(next)
  }

  const toggleAll = () => {
    if (!onSelectChange && !onSelectionChange) return
    if (allSelected) {
      const next = new Set(selectedIds)
      enabledIds.forEach(id => next.delete(id))
      handleSelectChange(next)
    } else {
      const next = new Set(selectedIds)
      enabledIds.forEach(id => next.add(id))
      handleSelectChange(next)
    }
  }

  const toggleRow = (id: number) => {
    if (!onSelectChange && !onSelectionChange) return
    const next = new Set(selectedIds)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    handleSelectChange(next)
  }

  const colCount = orderedColumns.length + (isSelectEnabled ? 1 : 0)

  const renderRow = (row: T, rowIndex: number) => {
    const rowId = Number((row as Record<string, unknown>)[String(rowKey)])
    const isSelected = selectedIds?.has(rowId) ?? false
    const rowSelectable = selectableCheck ? selectableCheck(row) : true
    return (
      <tr
        key={String(row[rowKey])}
        data-selected={isSelected || undefined}
        onDoubleClick={onRowDoubleClick ? () => onRowDoubleClick(row) : undefined}
        className={`group min-h-12 border-b border-border/70 last:border-0 transition-colors ${
          isSelected ? 'bg-primary/[0.07]' : 'hover:bg-muted/30'
        } ${onRowDoubleClick ? 'cursor-pointer' : ''}`}
      >
        {isSelectEnabled && (
          <td className="px-4">
            <input
              type="checkbox"
              aria-label={`选择第 ${rowIndex + 1} 行`}
              checked={isSelected}
              disabled={!rowSelectable}
              onChange={() => toggleRow(rowId)}
              className="h-4 w-4 cursor-pointer rounded"
              title={rowSelectable ? undefined : '该行不可勾选'}
            />
          </td>
        )}
        {orderedColumns.map((col) => {
          const rawValue = (row as Record<string, unknown>)[String(col.key)]
          const textValue = String(rawValue ?? '')
          const titleValue = (typeof rawValue === 'string' || typeof rawValue === 'number') ? textValue : undefined
          const actionColumn = isAction(String(col.key), col.title)
          const alignClass = col.align === 'right' ? 'text-right' : col.align === 'center' ? 'text-center' : ''
          return (
          <td
            key={String(col.key)}
            data-column-key={String(col.key)}
            onDoubleClick={actionColumn ? e => e.stopPropagation() : undefined}
            className="overflow-hidden px-4 py-2.5 text-foreground align-middle"
          >
            {actionColumn
              // 极窄操作列在格内滚动，保留所有按钮的可达性，避免越界覆盖相邻列。
              ? <div data-table-cell-scroll data-scroll-title={col.title} className={`min-w-0 ${scrollCellClass} ${alignClass}`}>{col.render ? (col.render(rawValue, row) as ReactNode) : textValue}</div>
              : (
                <div data-table-cell-scroll={col.noWrap || undefined} data-scroll-title={col.noWrap ? col.title : undefined} className={`min-w-0 ${col.noWrap ? `${scrollCellClass} whitespace-nowrap tabular-nums` : 'whitespace-normal [overflow-wrap:anywhere]'} ${alignClass}`} title={titleValue}>
                  {col.expandableText && typeof rawValue === 'string' && rawValue.trim().length > 0 ? (
                    <TableTextPreview title={col.title} value={textValue}>{col.render ? (col.render(rawValue, row) as ReactNode) : textValue}</TableTextPreview>
                  ) : col.render ? (col.render(rawValue, row) as ReactNode) : textValue}
                </div>
              )}
          </td>
          )
        })}
      </tr>
    )
  }

  function revealColumn(last: boolean) {
    const viewport = scrollRef.current
    if (viewport) viewport.scrollLeft = last ? Math.max(0, viewport.scrollWidth - viewport.clientWidth) : 0
  }
  const renderVirtual = virtualized && !loading && data.length >= VIRTUAL_LIST_THRESHOLD
  const getRowKey = useCallback((row: T) => String(row[rowKey]), [rowKey])
  return (
    <div className="desktop-table relative min-w-0 max-w-full rounded-lg border border-border bg-card overflow-hidden">
      {isFetching && !loading && (
        <div className="pointer-events-none absolute inset-x-0 top-0 z-20 h-0.5 bg-primary/80 motion-safe:animate-pulse" aria-hidden="true" />
      )}
      {scrollable && (
        <div className="flex flex-wrap items-center justify-end gap-1 border-b bg-muted/20 px-2 py-0.5 text-xs text-muted-foreground">
          <span id={scrollHintId} className="mr-auto">
            可横向滚动<span className="sr-only">查看其余列。聚焦表格后也可按左右方向键，Home 和 End 跳到首末列。</span>
          </span>
          <button type="button" aria-label="查看首列" title="查看首列（聚焦表格后按 Home）"
            className="inline-flex min-h-7 items-center gap-1 rounded-md px-2 hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            onClick={() => revealColumn(false)}>
            <ArrowLeftToLine aria-hidden="true" className="size-3.5" />首列
          </button>
          <button type="button" aria-label="查看末列" title="查看末列（聚焦表格后按 End）"
            className="inline-flex min-h-7 items-center gap-1 rounded-md px-2 hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            onClick={() => revealColumn(true)}>
            末列<ArrowRightToLine aria-hidden="true" className="size-3.5" />
          </button>
        </div>
      )}
      <div ref={scrollRef} className="overflow-x-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring" data-table-scroll
        style={{ containerType: 'inline-size' }}
        role={scrollName ? 'region' : undefined} aria-label={scrollName}
        tabIndex={scrollable ? 0 : undefined}
        aria-describedby={scrollable ? scrollHintId : undefined}>
        <table aria-rowcount={renderVirtual ? data.length + 1 : undefined} ref={tableRef} aria-busy={loading} className="table-fixed text-sm" style={usesPercent ? { width: '100%', minWidth: percentMinWidth } : { width: tableWidth, minWidth: '100%' }}>
          <colgroup ref={colgroupRef}>
            {isSelectEnabled && <col style={{ width: 56 }} />}
            {orderedColumns.map(col => (
              <col key={String(col.key)} style={{ width: usesPercent ? getPercentColumnWidth(col) : getColumnWidth(col) }} />
            ))}
          </colgroup>
          <thead>
            <tr className="data-table-header-surface border-b border-border">
              {isSelectEnabled && (
                <th scope="col" className="w-10 px-4 py-2.5">
                  <input
                    type="checkbox"
                    aria-label="选择当前结果中所有可选行"
                    checked={allSelected}
                    ref={el => { if (el) el.indeterminate = someSelected }}
                    onChange={toggleAll}
                    className="h-4 w-4 cursor-pointer rounded"
                  />
                </th>
              )}
              {orderedColumns.map((col, colIndex) => (
                <TableColumnHeader
                  key={String(col.key)}
                  column={col}
                  layout={{ startResize, fitColumn, measureWidths, savePixelWidths }}
                  resizable={colIndex < orderedColumns.length - 1}
                  aria-sort={sortKey === String(col.key) ? (sortDirection === 'asc' ? 'ascending' : 'descending') : undefined}
                  draggable
                  onDragStart={event => { if (resizeCleanupRef.current) event.preventDefault(); else setDraggingKey(String(col.key)) }}
                  onDragOver={(e) => {
                    if (draggingKey && draggingKey !== String(col.key)) e.preventDefault()
                  }}
                  onDrop={(e) => {
                    e.preventDefault()
                    moveColumn(String(col.key))
                  }}
                  onDragEnd={() => setDraggingKey(null)}
                  className="cursor-move select-none"
                >
                    {col.sortable && onSortChange ? (
                      <button
                        type="button"
                        aria-label={`按${col.title}排序`}
                        onClick={() => onSortChange(String(col.key))}
                        className={`mr-2 min-h-6 min-w-0 flex-1 rounded whitespace-normal [overflow-wrap:anywhere] transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                          col.align === 'right' ? 'text-right' : col.align === 'center' ? 'text-center' : 'text-left'
                        } ${sortKey === String(col.key) ? 'text-primary' : ''}`}
                        title={col.title}
                      >
                        {col.title} {sortKey === String(col.key) ? (sortDirection === 'asc' ? '↑' : '↓') : ''}
                      </button>
                    ) : undefined}
                </TableColumnHeader>
              ))}
            </tr>
          </thead>
          {renderVirtual ? <VirtualTableBody data={data} columns={colCount} getRowKey={getRowKey} renderRow={renderRow} preserveFocus={preserveFocus} retainFocusedRow={retainFocusedRow} /> : <tbody>
            {loading ? (
              // Skeleton rows
              Array.from({ length: 5 }).map((_, i) => (
                <tr key={i} className="border-b border-border last:border-0">
                  {isSelectEnabled && <td className="min-h-12 px-4 py-2.5" />}
                  {orderedColumns.map((col) => (
                    <td key={String(col.key)} className="min-h-12 px-4 py-2.5">
                      <div className="h-3.5 w-3/4 motion-safe:animate-pulse rounded bg-muted" />
                    </td>
                  ))}
                </tr>
              ))
            ) : data.length === 0 ? (
              <tr>
                <td colSpan={colCount}>
                  <div className={`sticky left-0 max-w-full px-4 text-center ${emptyState ? '' : 'py-16'}`} style={{ width: '100cqw' }}>
                    {emptyState ?? <div className="fc-table-empty flex flex-col items-center gap-2 text-muted-foreground">
                      <Inbox className="h-8 w-8 opacity-40" />
                      <span className="text-sm">{emptyText}</span>
                    </div>}
                  </div>
                </td>
              </tr>
            ) : (
              data.map(renderRow)
            )}
          </tbody>}
        </table>
      </div>

    </div>
  )
}
