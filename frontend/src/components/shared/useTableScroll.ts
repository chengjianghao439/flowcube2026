import { useEffect, useRef, useState, type RefObject } from 'react'
import { useSectionActive } from '@/components/layout/SectionVisibilityContext'

/** 表格和明细共用边缘提示。滚动时只读取位置，尺寸变化时才重新测量。 */
export function useTableScroll(pinEdges = false, viewportRef?: RefObject<HTMLDivElement>) {
  const localRef = useRef<HTMLDivElement>(null)
  const scrollRef = viewportRef ?? localRef
  const sectionActive = useSectionActive()
  const [scrollable, setScrollable] = useState(false)
  const [horizontal, setHorizontal] = useState(false)
  useEffect(() => {
    const scroll = scrollRef.current
    const table = scroll?.querySelector('table')
    if (!sectionActive || !scroll || !table) return
    // 明细页的表头要随外层纵向滚动吸顶，横向也由同一层负责。
    const detail = scroll.closest('[data-detail-table-scroll]')
    if (detail && detail !== scroll) return
    let remaining = 0
    const markEdges = () => {
      const left = scroll.scrollLeft
      scroll.toggleAttribute('data-scroll-left', remaining > 1 && left > 1)
      scroll.toggleAttribute('data-scroll-right', remaining > 1 && remaining - left > 1)
    }
    const measure = () => {
      remaining = scroll.scrollWidth - scroll.clientWidth
      const overflow = remaining > 1
      setHorizontal(overflow)
      setScrollable(overflow || (!!detail && scroll.scrollHeight > scroll.clientHeight + 1))
      if (pinEdges) {
        const cells = table.tHead?.rows[0]?.cells
        const start = cells?.[0]?.offsetWidth ?? 0
        const end = cells?.[cells.length - 1]?.offsetWidth ?? 0
        const pin = overflow && start + end <= scroll.clientWidth / 2 && scroll.clientWidth >= 640
        scroll.toggleAttribute('data-pinned-edges', pin)
        scroll.style.scrollPaddingInline = pin ? `${start}px ${end}px` : ''
      }
      markEdges()
    }
    // 浏览器可能把仅露出几像素的拖柄当作可见。键盘到达时还要能看见所属列名。
    const revealHeader = (event: FocusEvent) => {
      const target = event.target
      if (!scroll.hasAttribute('data-pinned-edges') || !(target instanceof HTMLElement) || !target.matches(':focus-visible')) return
      const cell = target.closest('th[data-column-key]')
      const cells = table.tHead?.rows[0]?.cells
      if (!cell || !cells?.length || cell.matches(':first-child, :last-child')) return
      const left = cells[0].getBoundingClientRect().right
      const right = cells[cells.length - 1].getBoundingClientRect().left
      const column = cell.getBoundingClientRect()
      const focus = column.width <= right - left ? column : target.getBoundingClientRect()
      if (focus.left < left) scroll.scrollLeft -= Math.ceil(left - focus.left)
      else if (focus.right > right) scroll.scrollLeft += Math.ceil(focus.right - right)
    }
    const jumpToEdge = (event: KeyboardEvent) => {
      if (remaining <= 1 || event.target !== scroll || event.defaultPrevented || event.isComposing
        || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
      if (event.key !== 'Home' && event.key !== 'End') return
      event.preventDefault()
      scroll.scrollLeft = event.key === 'End' ? remaining : 0
    }
    measure()
    scroll.addEventListener('keydown', jumpToEdge)
    // 键盘进入操作列时露出整组按钮，避免只露出首个按钮的一部分。
    const revealAction = (event: FocusEvent) => {
      const target = event.target
      if (remaining <= 1 || !(target instanceof HTMLElement) || !target.matches(':focus-visible')) return
      const group = target.closest<HTMLElement>('.fc-table-actions')
      if (!group || group.closest('table') !== table) return
      const bounds = scroll.getBoundingClientRect()
      const box = group.getBoundingClientRect()
      if (box.width > scroll.clientWidth) return
      if (box.right > bounds.right) scroll.scrollLeft += Math.ceil(box.right - bounds.right) + 8
      else if (box.left < bounds.left) scroll.scrollLeft -= Math.ceil(bounds.left - box.left) + 8
    }
    scroll.addEventListener('focusin', revealAction)
    if (pinEdges) scroll.addEventListener('focusin', revealHeader)
    scroll.addEventListener('scroll', markEdges, { passive: true })
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    observer?.observe(scroll)
    observer?.observe(table)
    return () => {
      scroll.removeEventListener('keydown', jumpToEdge)
      scroll.removeEventListener('focusin', revealAction)
      scroll.removeEventListener('scroll', markEdges)
      if (pinEdges) scroll.removeEventListener('focusin', revealHeader)
      observer?.disconnect()
      scroll.removeAttribute('data-scroll-left')
      scroll.removeAttribute('data-scroll-right')
      scroll.removeAttribute('data-pinned-edges')
      scroll.style.scrollPaddingInline = ''
    }
  }, [sectionActive, pinEdges, scrollRef])

  return { scrollRef, horizontal: sectionActive && horizontal, scrollable: sectionActive && scrollable }
}
