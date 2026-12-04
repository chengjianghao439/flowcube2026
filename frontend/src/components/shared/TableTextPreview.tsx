import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ChevronDown } from 'lucide-react'
import { useSectionActive } from '@/components/layout/SectionVisibilityContext'

// 共享单例观察器与全局事件派发：避免 200+ 表格单元格各自挂载独立 ResizeObserver / window.resize / fonts 监听
const sharedResizeCallbacks = new Map<Element, (width: number) => void>()
let sharedResizeObserver: ResizeObserver | null = null
let sharedResizeObserverCtor: typeof ResizeObserver | null = null
const globalRefreshListeners = new Set<() => void>()
let globalEventsBound = false
let globalRefreshFrame = 0

function notifyGlobalRefresh() {
  if (globalRefreshFrame) return
  globalRefreshFrame = window.requestAnimationFrame(() => {
    globalRefreshFrame = 0
    globalRefreshListeners.forEach(fn => fn())
  })
}

function getSharedResizeObserver(): ResizeObserver | null {
  if (typeof ResizeObserver === 'undefined') return null
  if (!sharedResizeObserver || sharedResizeObserverCtor !== ResizeObserver) {
    sharedResizeObserver?.disconnect()
    sharedResizeObserverCtor = ResizeObserver
    sharedResizeObserver = new ResizeObserver(entries => {
      if (Array.isArray(entries) && entries.length > 0) {
        for (const entry of entries) {
          sharedResizeCallbacks.get(entry.target)?.(entry.contentRect?.width ?? 0)
        }
      } else {
        sharedResizeCallbacks.forEach(fn => fn(0))
      }
    })
  }
  return sharedResizeObserver
}

function subscribeGlobalRefresh(fn: () => void) {
  globalRefreshListeners.add(fn)
  if (!globalEventsBound && typeof window !== 'undefined') {
    window.addEventListener('resize', notifyGlobalRefresh)
    document.fonts?.addEventListener('loadingdone', notifyGlobalRefresh)
    globalEventsBound = true
  }
  return () => {
    globalRefreshListeners.delete(fn)
    if (globalRefreshListeners.size === 0 && globalEventsBound && typeof window !== 'undefined') {
      window.removeEventListener('resize', notifyGlobalRefresh)
      document.fonts?.removeEventListener('loadingdone', notifyGlobalRefresh)
      globalEventsBound = false
      if (globalRefreshFrame) { window.cancelAnimationFrame(globalRefreshFrame); globalRefreshFrame = 0 }
    }
  }
}

/** 只有实际被两行预览截断的辅助文字才提供展开操作。 */
export function TableTextPreview({ title, value, children, previewLines = 2 }: { title: string; value: string; children: ReactNode; previewLines?: 1 | 2 }) {
  const wrapperRef = useRef<HTMLDivElement>(null)
  const textRef = useRef<HTMLSpanElement>(null)
  const [overflow, setOverflow] = useState(false)
  const active = useSectionActive()

  useLayoutEffect(() => {
    const wrapper = wrapperRef.current
    if (!active || !wrapper) return
    let disposed = false, frame = 0, measuredWidth = 0
    const measure = () => {
      if (disposed || !textRef.current || wrapper.clientWidth === 0) return
      measuredWidth = wrapper.clientWidth
      // 独立测量完整列宽下的两行预览，避免箭头占宽或展开高度反过来改变判定。
      const probe = textRef.current.cloneNode(true) as HTMLSpanElement
      probe.setAttribute('data-table-text-measure', '')
      const preview = document.createElement('div')
      preview.className = 'table-text-preview'
      preview.setAttribute('aria-hidden', 'true')
      Object.assign(preview.style, { position: 'absolute', visibility: 'hidden', pointerEvents: 'none', left: '0', top: '0', width: '100%' })
      preview.append(probe)
      wrapper.append(preview)
      try {
        const next = probe.scrollHeight > probe.clientHeight + 1
        setOverflow(previous => previous === next ? previous : next)
      } finally {
        preview.remove()
      }
    }
    const schedule = () => {
      if (!frame) frame = window.requestAnimationFrame(() => { frame = 0; measure() })
    }
    measure()
    const observer = getSharedResizeObserver()
    if (observer) {
      sharedResizeCallbacks.set(wrapper, (width) => {
        const nextWidth = width || wrapper.clientWidth
        if (nextWidth > 0 && Math.abs(nextWidth - measuredWidth) > 0.5) schedule()
      })
      observer.observe(wrapper)
    }
    const unsubscribeGlobal = subscribeGlobalRefresh(schedule)
    document.fonts?.ready.then(() => { if (!disposed) schedule() })
    return () => {
      disposed = true
      if (observer) {
        sharedResizeCallbacks.delete(wrapper)
        if (typeof observer.unobserve === 'function') observer.unobserve(wrapper)
        if (sharedResizeCallbacks.size === 0 && sharedResizeObserver === observer) {
          observer.disconnect()
          sharedResizeObserver = null
          sharedResizeObserverCtor = null
        }
      }
      unsubscribeGlobal()
      if (frame) window.cancelAnimationFrame(frame)
    }
  }, [active, children, previewLines])

  return <div ref={wrapperRef} data-table-text className="relative min-w-0">
    {overflow ? <details className="table-text-preview group/text" onDoubleClick={event => event.stopPropagation()}>
      <summary className="flex cursor-pointer items-start gap-1 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" title={value}>
        <span ref={textRef} style={{ WebkitLineClamp: previewLines }} className="table-text-value min-w-0 flex-1">{children}</span>
        <ChevronDown aria-hidden="true" className="mt-1 h-3 w-3 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none group-open/text:rotate-180" />
        <span className="sr-only">展开或收起{title}</span>
      </summary>
    </details> : <span ref={textRef} style={{ WebkitLineClamp: previewLines }} className="table-text-value block min-w-0">{children}</span>}
  </div>
}
