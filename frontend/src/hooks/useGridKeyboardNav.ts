import { useCallback, type KeyboardEvent } from 'react'

/**
 * 表格明细键盘快录导航 Hook：
 * - 在同一列的输入框中按 Enter / ArrowDown 跳至下一行同列输入框并全选；
 * - 按 ArrowUp 跳至上一行同列输入框并全选；
 * - 调用方只需给单元格输入框标上 `data-grid-row={rowIndex}` 与 `data-grid-col="qty"`（或任意列名），
 *   并在表格容器（`<table>` 或 `<tbody>`）挂上 `onKeyDown={handleGridKeyDown}`。
 */
export function useGridKeyboardNav(options?: { enter?: boolean }) {
  const allowEnter = options?.enter ?? true
  return useCallback((event: KeyboardEvent<HTMLElement>) => {
    const target = event.target
    if (!(target instanceof HTMLInputElement)) return
    if (event.nativeEvent.isComposing) return
    const keys = allowEnter ? ['Enter', 'ArrowDown', 'ArrowUp'] : ['ArrowDown', 'ArrowUp']
    if (!keys.includes(event.key)) return

    const rowAttr = target.dataset.gridRow
    const colAttr = target.dataset.gridCol
    if (rowAttr === undefined || !colAttr) return

    const rowIndex = Number(rowAttr)
    if (!Number.isInteger(rowIndex)) return
    const step = event.key === 'ArrowUp' ? -1 : 1
    const nextRow = rowIndex + step
    if (nextRow < 0) return

    const selector = `input[data-grid-row="${nextRow}"][data-grid-col="${CSS.escape ? CSS.escape(colAttr) : colAttr}"]:not(:disabled)`
    const nextInput = event.currentTarget.querySelector<HTMLInputElement>(selector)
    if (!nextInput) return

    event.preventDefault()
    nextInput.focus()
    nextInput.select()
  }, [allowEnter])
}
