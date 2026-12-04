/**
 * AppToast — 全局提示条系统
 *
 * 挂载方式：在 AppLayout 中渲染 <AppToast /> 一次即可。
 * 在任意模块中调用：
 *   import { toast } from '@/lib/toast'
 *   toast.success('操作成功')
 *   toast.error('库存不足')
 *   toast.warning('请先选择客户')
 *
 * 特性：
 *   - 桌面提示堆叠在工作区顶端，最多同时显示 5 条
 *   - success 默认 3s、error 默认 4s（可覆盖，见 resolveToastDurationMs）
 *   - 使用自建定时关闭，避免 Radix 在 pointermove / 窗口失焦 时暂停计时导致不自动消失
 *   - 底部倒计时条与关闭时长同步
 */

import { useState, useCallback, useEffect, memo, useRef } from 'react'
import * as Toast from '@radix-ui/react-toast'
import { CheckCircle2, XCircle, AlertTriangle, X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { _registerToastFn, type ToastType } from '@/lib/toast'

// ─── 类型 ─────────────────────────────────────────────────────────────────────

interface ToastItem {
  id:       string
  type:     ToastType
  message:  string
  duration: number
  open:     boolean
}

// ─── 样式映射 ──────────────────────────────────────────────────────────────────

const STYLES: Record<ToastType, {
  wrap:    string
  icon:    string
  message: string
  close:   string
  bar:     string
  Icon:    React.ComponentType<{ className?: string }>
}> = {
  success: {
    wrap:    'border-success/35 bg-card [background-image:linear-gradient(hsl(var(--success)/0.08),hsl(var(--success)/0.08))]',
    icon:    'text-success-ink',
    message: 'text-success-ink',
    close:   'text-success-ink/75 hover:text-success-ink hover:bg-success/10',
    bar:     'bg-success/70',
    Icon:    CheckCircle2,
  },
  error: {
    wrap:    'border-destructive/35 bg-card [background-image:linear-gradient(hsl(var(--destructive)/0.08),hsl(var(--destructive)/0.08))]',
    icon:    'text-destructive-ink',
    message: 'text-destructive-ink',
    close:   'text-destructive-ink/75 hover:text-destructive-ink hover:bg-destructive/10',
    bar:     'bg-destructive/70',
    Icon:    XCircle,
  },
  warning: {
    wrap:    'border-warning/35 bg-card [background-image:linear-gradient(hsl(var(--warning)/0.08),hsl(var(--warning)/0.08))]',
    icon:    'text-warning-ink',
    message: 'text-warning-ink',
    close:   'text-warning-ink/75 hover:text-warning-ink hover:bg-warning/10',
    bar:     'bg-warning/70',
    Icon:    AlertTriangle,
  },
}

const MAX_TOASTS = 5

// ─── 单条：自建定时关闭 + 倒计时条（Radix duration 设为 Infinity，避免暂停逻辑不恢复） ───

const ToastInstance = memo(function ToastInstance({
  t,
  placement,
  onRequestClose,
}: {
  t: ToastItem
  placement: 'desktop' | 'pda'
  onRequestClose: (id: string) => void
}) {
  const s = STYLES[t.type]
  const timerRef = useRef<number>()

  useEffect(() => {
    timerRef.current = window.setTimeout(() => {
      timerRef.current = undefined
      onRequestClose(t.id)
    }, t.duration)
    return () => {
      if (timerRef.current) window.clearTimeout(timerRef.current)
    }
  }, [t.id, t.duration, onRequestClose])

  function handleOpenChange(open: boolean) {
    if (!open) {
      if (timerRef.current) {
        window.clearTimeout(timerRef.current)
        timerRef.current = undefined
      }
      onRequestClose(t.id)
    }
  }

  return (
    <Toast.Root
      open={t.open}
      onOpenChange={handleOpenChange}
      duration={Infinity}
      className={cn(
        'fc-toast relative flex w-[320px] flex-col overflow-hidden rounded-lg border shadow-md',
        s.wrap,
      )}
    >
      <div className="flex items-start gap-3 p-4 pb-3">
        <s.Icon className={cn('mt-0.5 h-4 w-4 shrink-0', s.icon)} aria-hidden />
        <Toast.Description
          className={cn('flex-1 text-sm leading-relaxed', s.message)}
        >
          {t.message}
        </Toast.Description>
        <Toast.Close asChild>
          <button
            type="button"
            aria-label="关闭提示"
            className={cn(
              'ml-auto flex shrink-0 items-center justify-center rounded-[6px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              placement === 'pda' ? '-mr-2 -my-2 min-h-11 min-w-11' : '-mr-1 -mt-0.5 h-6 w-6',
              s.close,
            )}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </Toast.Close>
      </div>

      <div
        className="pointer-events-none h-0.5 w-full shrink-0 overflow-hidden bg-foreground/10"
        aria-hidden
      >
        <div
          className={cn('fc-toast-progress h-full w-full origin-left', s.bar)}
          style={{
            animation: `fc-toast-countdown ${t.duration}ms linear forwards`,
          }}
        />
      </div>
    </Toast.Root>
  )
})

// ─── 组件 ──────────────────────────────────────────────────────────────────────

export function AppToast({ placement = 'desktop' }: { placement?: 'desktop' | 'pda' }) {
  const [toasts, setToasts] = useState<ToastItem[]>([])

  const addToast = useCallback((type: ToastType, message: string, duration = 3000) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`
    setToasts(prev => {
      // 同一句话（同类型）在 5 秒内重复触发时不再叠加：未绑定设备 / 网络断开这类
      // 场景会被多个并发请求各弹一条完全相同的红条，堆在右上角挡视野
      //（2026-09-17 验收 ISSUE-006）。
      const now = Date.now()
      const dup = prev.find(t =>
        t.type === type
        && t.message === message
        && t.open
        && now - Number(t.id.split('-')[0]) < 5000,
      )
      if (dup) {
        // 保留原条目、只把它挪到末尾并按需延长停留时间，避免 key 变化导致重新挂载
        const rest = prev.filter(t => t.id !== dup.id)
        return [...rest, { ...dup, duration: Math.max(dup.duration, duration) }]
      }
      const next = [...prev, { id, type, message, duration, open: true }]
      if (placement === 'pda') return next.slice(-1)
      return next.length > MAX_TOASTS ? next.slice(next.length - MAX_TOASTS) : next
    })
  }, [placement])

  useEffect(() => {
    _registerToastFn(addToast)
  }, [addToast])

  const handleRemove = useCallback((id: string) => {
    setToasts(prev => prev.map(t => (t.id === id ? { ...t, open: false } : t)))
    setTimeout(() => setToasts(prev => prev.filter(t => t.id !== id)), 250)
  }, [])

  return (
    <Toast.Provider swipeDirection="right" duration={Infinity}>
      {toasts.map(t => (
        <ToastInstance key={t.id} t={t} placement={placement} onRequestClose={handleRemove} />
      ))}

      <Toast.Viewport className={cn(
        'flex flex-col gap-2 outline-none',
        placement === 'pda'
          ? 'fixed top-[calc(1rem+env(safe-area-inset-top,0px))] left-1/2 z-50 w-[calc(100vw-2rem)] max-w-[320px] -translate-x-1/2 [&_.fc-toast]:w-full'
          : 'desktop-toast-viewport absolute top-2 right-4 z-[var(--desktop-layer-toast,35)] max-w-[calc(100vw-2rem)] [&_.fc-toast]:max-w-full',
      )} />
    </Toast.Provider>
  )
}
