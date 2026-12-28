/**
 * PdaHeader — PDA 页面顶部导航栏
 *
 * 规格：min-height 56px · bg-white · border-bottom · sticky top
 * 布局：[ ← 返回 ]  [ 页面标题 / 副标题 ]  [ right? ]
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ChevronLeft, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { qty } from '@/lib/format'

interface ProgressProps {
  current: number
  total: number
  label?: string
}

interface PdaHeaderProps {
  /** 页面标题 */
  title: string
  /** 副标题（显示在标题下方） */
  subtitle?: string
  /** 返回按钮文本，默认「← 返回」 */
  backLabel?: string
  /** 点击返回回调；不传则左侧留空 */
  onBack?: () => void
  /** 右侧插槽（按钮、徽章等） */
  right?: ReactNode
  /** 可选进度条（显示在标题行下方） */
  progress?: ProgressProps
}

export default function PdaHeader({
  title,
  subtitle,
  backLabel = '← 返回',
  onBack,
  right,
  progress,
}: PdaHeaderProps) {
  const pct = progress
    ? Math.min(100, progress.total > 0 ? Math.round((progress.current / progress.total) * 100) : 0)
    : 0
  const hasArrowPrefix = /^←\s*/.test(backLabel)
  const displayBackText = backLabel.replace(/^←\s*/, '')

  return (
    <header
      data-has-progress={progress ? 'true' : undefined}
      className="sticky top-0 z-20 border-b border-border bg-card text-card-foreground"
      style={{ paddingTop: 'var(--pda-padding-top, 0px)' }}
    >
      <div className="max-w-md mx-auto px-4 max-[359px]:px-2 py-2 flex items-center" style={{ minHeight: 56 }}>

        {/* 左：返回按钮（使用矢量 ChevronLeft 图标，视觉对齐更佳并保留原可读名称） */}
        <div className="min-w-[4.5rem] max-[359px]:min-w-14 shrink-0">
          {onBack && (
            <button
              type="button"
              onClick={onBack}
              aria-label={backLabel}
              className="-ml-1.5 flex min-h-11 min-w-11 items-center gap-0.5 rounded-lg pl-1 pr-2 text-sm font-medium text-muted-foreground hover:text-foreground active:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring transition-colors motion-reduce:transition-none whitespace-nowrap"
            >
              <ChevronLeft className="h-4 w-4 shrink-0" aria-hidden="true" />
              {hasArrowPrefix && <span className="sr-only">← </span>}
              <span>{displayBackText}</span>
            </button>
          )}
        </div>

        {/* 中：标题 + 副标题 */}
        <div className="flex-1 text-center text-balance min-w-0 px-1">
          <h1 className="font-semibold text-foreground text-sm leading-tight min-w-0 whitespace-normal [overflow-wrap:anywhere]">{title}</h1>
          {subtitle && (
            <p className="text-xs text-muted-foreground mt-0.5 min-w-0 whitespace-normal [overflow-wrap:anywhere]">{subtitle}</p>
          )}
        </div>

        {/* 右：插槽（限幅防 360px 窄屏挤压居中标题） */}
        <div className="min-w-[4.5rem] max-[359px]:min-w-14 max-w-[7.5rem] shrink-0 flex justify-end">
          {right}
        </div>

      </div>

      {/* 进度条（可选，显示在主行下方） */}
      {progress && (
        <div className="max-w-md mx-auto px-4 pb-2">
          <div className="flex justify-between text-xs text-muted-foreground mb-1">
            <span>{progress.label ?? '进度'}</span>
            <span className="tabular-nums">{qty(progress.current)}/{qty(progress.total)} ({pct}%)</span>
          </div>
          <div
            role="progressbar"
            aria-valuenow={pct}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label={progress.label ?? '进度'}
            className="h-1.5 rounded-full bg-muted"
          >
            <div
              className={`h-1.5 rounded-full transition-all motion-reduce:transition-none ${
                pct >= 100 ? 'bg-success' : 'bg-primary'
              }`}
              style={{ width: `${pct}%` }}
            />
          </div>
        </div>
      )}
    </header>
  )
}

/** 刷新按钮快捷帮助器（常用 right 插槽，支持受控 loading 或点击瞬时旋转反馈） */
export function PdaRefreshButton({
  onRefresh,
  loading = false,
}: {
  onRefresh: () => void | Promise<unknown>
  loading?: boolean
}) {
  const [bursting, setBursting] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (timerRef.current) clearTimeout(timerRef.current)
    }
  }, [])

  const spinning = loading || bursting

  const handleClick = () => {
    if (timerRef.current) clearTimeout(timerRef.current)
    setBursting(true)
    const result = onRefresh()
    if (result && typeof (result as Promise<unknown>).finally === 'function') {
      void (result as Promise<unknown>).finally(() => {
        if (!mountedRef.current) return
        timerRef.current = setTimeout(() => {
          if (mountedRef.current) setBursting(false)
        }, 180)
      })
    } else {
      timerRef.current = setTimeout(() => {
        if (mountedRef.current) setBursting(false)
      }, 360)
    }
  }

  return (
    <Button
      type="button"
      variant="outline"
      size="lg"
      aria-busy={spinning}
      className="min-h-11 min-w-11 gap-1.5 px-2.5"
      onClick={handleClick}
    >
      <RefreshCw
        aria-hidden="true"
        className={`h-3.5 w-3.5 shrink-0 ${spinning ? 'motion-safe:animate-spin' : ''}`}
      />
      <span>刷新</span>
    </Button>
  )
}
