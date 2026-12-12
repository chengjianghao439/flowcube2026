/**
 * PdaFlash — 操作反馈视觉组件
 *
 * 配合 usePdaFeedback 使用：
 *   const { flash, ok, err } = usePdaFeedback()
 *   <PdaFlash flash={flash} />
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { subscribePdaLocalFlash, type FlashState } from '@/hooks/usePdaFeedback'
import { _registerToastFn, _unregisterToastFn, type ToastType } from '@/lib/toast'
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

const TOAST_TO_FLASH_TYPE: Record<ToastType, FlashState['type']> = {
  success: 'ok',
  error:   'err',
  warning: 'warn',
}

/**
 * PdaGlobalFlash — PDA 全局提示宿主（收拢所有 toast.* 调用到唯一的 PdaFlash 视觉横幅）
 *
 * 挂载在 PdaLayout 的 <main> 内：
 *  - 视觉与页面级 PdaFlash 完全一致，不再渲染桌面版 AppToast（无 .fc-toast / 倒计时条 / 独立浮层）；
 *  - 同一时刻最多显示 1 条，5 秒内同类型同文案去重并顺延时长；
 *  - 任一页面触发 usePdaFeedback() 本地 PdaFlash 时自动让位清除，避免双横幅重叠。
 */
export function PdaGlobalFlash() {
  const [flash, setFlash] = useState<FlashState | null>(null)
  const timerRef = useRef<number | null>(null)
  const lastRef = useRef<{ type: FlashState['type']; msg: string; at: number } | null>(null)

  const dismiss = useCallback(() => {
    if (timerRef.current != null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    lastRef.current = null
    setFlash(null)
  }, [])

  const showToast = useCallback((type: ToastType, message: string, duration = 3000) => {
    const mappedType = TOAST_TO_FLASH_TYPE[type]
    const now = Date.now()
    const isDup = lastRef.current
      && lastRef.current.type === mappedType
      && lastRef.current.msg === message
      && now - lastRef.current.at < 5000

    if (timerRef.current != null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    lastRef.current = { type: mappedType, msg: message, at: now }
    if (!isDup) {
      setFlash({ type: mappedType, msg: message })
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      lastRef.current = null
      setFlash(null)
    }, duration)
  }, [])

  useEffect(() => {
    _registerToastFn(showToast)
    const unsubscribe = subscribePdaLocalFlash(dismiss)
    return () => {
      unsubscribe()
      _unregisterToastFn(showToast)
      if (timerRef.current != null) {
        window.clearTimeout(timerRef.current)
        timerRef.current = null
      }
    }
  }, [dismiss, showToast])

  if (!flash) return null
  return (
    <div
      data-pda-global-flash="true"
      className="pointer-events-none sticky z-40 h-0 w-full overflow-visible"
      style={{ top: DEFAULT_TOP }}
    >
      <div className="pointer-events-auto mx-auto w-[calc(100%-2rem)] max-w-md pt-2">
        <PdaFlash flash={flash} inline />
      </div>
    </div>
  )
}
