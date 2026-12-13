import { useEffect, useRef, type ReactNode } from 'react'
import { useSectionActive } from '@/components/layout/SectionVisibilityContext'
import { cn } from '@/lib/utils'

/** 只有内容实际溢出才占用一个 Tab 停靠点，避免逐张卡片空转。 */
export function ScrollableRegion({ label, children, className }: {
  label?: string
  children: ReactNode
  className?: string
}) {
  const body = useRef<HTMLDivElement>(null)
  const active = useSectionActive()
  useEffect(() => {
    const node = body.current
    if (!node || !active || !label) return
    const measure = () => {
      const vertical = node.clientHeight > 0 && node.scrollHeight > node.clientHeight + 1
      const horizontal = node.clientWidth > 0 && node.scrollWidth > node.clientWidth + 1
      if (vertical || horizontal) node.tabIndex = 0
      else node.removeAttribute('tabindex')
    }
    measure()
    // Recharts 会在收到尺寸变化后才更新 SVG。下一帧再读，避免记住旧图的高度。
    let frame: number | undefined
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
      if (frame !== undefined) return
      frame = requestAnimationFrame(() => {
        frame = undefined
        measure()
      })
    })
    observer?.observe(node)
    for (const child of node.children) observer?.observe(child)
    return () => {
      observer?.disconnect()
      if (frame !== undefined) cancelAnimationFrame(frame)
      node.removeAttribute('tabindex')
    }
  }, [active, label, children])

  return (
    <div
      ref={body}
      role={label ? 'region' : undefined}
      aria-label={label}
      className={cn(label && 'overflow-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring', className)}
    >
      {children}
    </div>
  )
}
