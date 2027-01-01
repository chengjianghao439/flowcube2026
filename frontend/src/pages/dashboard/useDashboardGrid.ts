import { useLayoutEffect, useRef } from 'react'

const ROW_PX = 2
const GAP_PX = 14

/** 用实际外框高度换算网格行数。只改占位，不给卡片设高度，也不改变 DOM 和键盘顺序。 */
export function useDashboardGrid(itemsKey: string) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const grid = ref.current
    if (!grid || typeof ResizeObserver === 'undefined') return
    grid.style.setProperty('--dashboard-row', ROW_PX + 'px')
    const observer = new ResizeObserver(entries => {
      for (const entry of entries) {
        const item = entry.target as HTMLElement
        const height = entry.borderBoxSize?.[0]?.blockSize ?? item.getBoundingClientRect().height
        if (height <= 0) continue // 隐藏的工作区恢复时会重新测量
        const span = Math.ceil((height + GAP_PX) / ROW_PX)
        item.style.setProperty('--dashboard-span', String(span))
      }
      grid.dataset.measured = 'true'
    })
    for (const item of grid.children) observer.observe(item, { box: 'border-box' })
    return () => {
      observer.disconnect()
      delete grid.dataset.measured
      grid.style.removeProperty('--dashboard-row')
    }
  }, [itemsKey])
  return ref
}
