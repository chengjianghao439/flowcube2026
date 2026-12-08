import { useEffect, useState, type ReactNode } from 'react'
import { Capacitor } from '@capacitor/core'

/**
 * 工业 PDA 逻辑基准尺寸：物理可显示区域 6 cm × 12 cm（严格 1:2 比例），
 * 对应 720×1440 @ 2x DPR = 360px × 720px 逻辑视口。
 */
export const PDA_BASELINE_WIDTH = 360
export const PDA_BASELINE_HEIGHT = 720
const DESKTOP_PREVIEW_BREAKPOINT = 640
const DESKTOP_PREVIEW_PADDING = 32

function readDesktopPreviewMetrics() {
  if (typeof window === 'undefined' || Capacitor.isNativePlatform()) {
    return { active: false, scale: 1 }
  }
  const vw = window.innerWidth
  const vh = window.innerHeight
  if (vw < DESKTOP_PREVIEW_BREAKPOINT) {
    return { active: false, scale: 1 }
  }
  const availW = Math.max(240, vw - DESKTOP_PREVIEW_PADDING)
  const availH = Math.max(480, vh - DESKTOP_PREVIEW_PADDING)
  const scale = Math.min(1, availW / PDA_BASELINE_WIDTH, availH / PDA_BASELINE_HEIGHT)
  return { active: true, scale }
}

/**
 * 桌面端预览画框：
 * - 真机 / 手机（<640px 或原生 Capacitor）：零包裹效果，占满 100% 屏幕；
 * - 桌面浏览器（>=640px）：内部锁定 360×720（严格 1:2，对齐实测 6cm×12cm 屏），
 *   窗口较矮时整体等比缩放，既不压扁 1:2 比例也不破坏内部 360px 布局。
 */
export default function PdaViewportFrame({ children }: { children: ReactNode }) {
  const [metrics, setMetrics] = useState(readDesktopPreviewMetrics)

  useEffect(() => {
    if (typeof window === 'undefined' || Capacitor.isNativePlatform()) return
    const update = () => setMetrics(readDesktopPreviewMetrics())
    update()
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [])

  if (!metrics.active) {
    return <>{children}</>
  }

  const scaledW = Math.round(PDA_BASELINE_WIDTH * metrics.scale)
  const scaledH = Math.round(PDA_BASELINE_HEIGHT * metrics.scale)

  return (
    <div className="pda-min-h-viewport flex items-center justify-center bg-muted/40 p-4">
      <div
        className="relative shrink-0"
        style={{ width: scaledW, height: scaledH }}
      >
        <div
          className="pda-desktop-frame overflow-hidden rounded-[28px] border border-border bg-background shadow-xl"
          style={{
            width: PDA_BASELINE_WIDTH,
            height: PDA_BASELINE_HEIGHT,
            transform: metrics.scale < 1 ? `scale(${metrics.scale})` : undefined,
            transformOrigin: 'top left',
          }}
        >
          {children}
        </div>
      </div>
    </div>
  )
}
