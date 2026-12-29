import { useLayoutEffect, useState, type RefObject } from 'react'
import { ArrowLeftToLine, ArrowRightToLine } from 'lucide-react'

const buttonClass = 'inline-flex min-h-7 items-center gap-1 rounded-md px-2 enabled:hover:bg-muted enabled:hover:text-foreground disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring'

/** 横向溢出时才挂载。边界状态只更新工具栏，不重绘整张明细表。 */
export function TableColumnControls({ scrollRef, hintId }: { scrollRef: RefObject<HTMLDivElement>; hintId: string }) {
  const [left, setLeft] = useState(false)
  const [right, setRight] = useState(false)
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const sync = () => {
      setLeft(el.hasAttribute('data-scroll-left'))
      setRight(el.hasAttribute('data-scroll-right'))
    }
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(el, { attributeFilter: ['data-scroll-left', 'data-scroll-right'] })
    return () => observer.disconnect()
  }, [scrollRef])

  function reveal(last: boolean) {
    const el = scrollRef.current
    if (!el) return
    el.scrollLeft = last ? Math.max(0, el.scrollWidth - el.clientWidth) : 0
    setLeft(last)
    setRight(!last)
  }

  return <div className="flex flex-wrap items-center justify-end gap-1 border-b bg-muted/20 px-2 py-0.5 text-xs text-muted-foreground">
    <span id={hintId} className="mr-auto">
      可横向滚动<span className="sr-only">查看其余列。聚焦表格后也可按左右方向键，Home 和 End 跳到首末列。</span>
    </span>
    <button type="button" aria-label="查看首列" title="查看首列（聚焦表格后按 Home）" className={buttonClass} disabled={!left} onClick={() => reveal(false)}>
      <ArrowLeftToLine aria-hidden="true" className="size-3.5" />首列
    </button>
    <button type="button" aria-label="查看末列" title="查看末列（聚焦表格后按 End）" className={buttonClass} disabled={!right} onClick={() => reveal(true)}>
      末列<ArrowRightToLine aria-hidden="true" className="size-3.5" />
    </button>
  </div>
}
