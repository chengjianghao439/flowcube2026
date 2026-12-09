/**
 * PdaFlash — 操作反馈视觉组件
 *
 * 配合 usePdaFeedback 使用：
 *   const { flash, ok, err } = usePdaFeedback()
 *   <PdaFlash flash={flash} />
 */
import { useLayoutEffect, useRef, useState } from 'react'
import type { FlashState } from '@/hooks/usePdaFeedback'
import { CheckCircle2, XCircle, TriangleAlert } from 'lucide-react'

interface Props {
  flash: FlashState | null
  className?: string
  /** 放入 PdaBottomBar 等内部容器时传 true，关闭顶部吸顶定位与外侧留白 */
  inline?: boolean
}

const STYLE: Record<string, string> = {
  ok:   'bg-card text-success-ink border-success/40 [background-image:linear-gradient(hsl(var(--success)/0.12),hsl(var(--success)/0.12))]',
  err:  'bg-card text-destructive-ink border-destructive/40 [background-image:linear-gradient(hsl(var(--destructive)/0.12),hsl(var(--destructive)/0.12))]',
  warn: 'bg-card text-warning-ink border-warning/40 [background-image:linear-gradient(hsl(var(--warning)/0.12),hsl(var(--warning)/0.12))]',
}

function FlashIcon({ type }: { type: string }) {
  if (type === 'ok')   return <CheckCircle2 aria-hidden="true" className="h-4 w-4 shrink-0" />
  if (type === 'err')  return <XCircle aria-hidden="true" className="h-4 w-4 shrink-0" />
  return <TriangleAlert aria-hidden="true" className="h-4 w-4 shrink-0" />
}

const DEFAULT_TOP = 'calc(56px + var(--pda-padding-top, 0px))'

export default function PdaFlash({ flash, className = '', inline = false }: Props) {
  const elRef = useRef<HTMLDivElement>(null)
  const [topOffset, setTopOffset] = useState(DEFAULT_TOP)

  useLayoutEffect(() => {
    if (inline || !flash) return
    const prev = elRef.current?.previousElementSibling
    if (!prev || prev.tagName !== 'HEADER') {
      setTopOffset(DEFAULT_TOP)
      return
    }
    const update = () => {
      const h = prev.getBoundingClientRect().height
      if (h > 0) {
        setTopOffset(`${Math.ceil(h) + 6}px`)
      } else if (prev.hasAttribute('data-has-progress')) {
        setTopOffset('calc(92px + var(--pda-padding-top, 0px))')
      } else {
        setTopOffset(DEFAULT_TOP)
      }
    }
    update()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update)
    observer.observe(prev)
    return () => observer.disconnect()
  }, [flash, inline])

  if (!flash) return null
  return (
    <div
      ref={elRef}
      role={flash.type === 'err' ? 'alert' : 'status'}
      aria-atomic="true"
      style={inline ? undefined : { top: topOffset }}
      className={inline
        ? `flex items-center gap-2 rounded-xl border px-3.5 py-2.5 text-sm font-semibold shadow-sm pda-flash-enter ${STYLE[flash.type]} ${className}`
        : `sticky z-30 mx-auto mt-2 w-[calc(100%-2rem)] max-w-md flex items-center gap-2 rounded-xl border px-4 py-2.5 text-sm font-semibold shadow-sm pda-flash-enter ${STYLE[flash.type]} ${className}`
      }
    >
      <FlashIcon type={flash.type} />
      <span className="min-w-0 flex-1 break-words">{flash.msg}</span>
    </div>
  )
}
