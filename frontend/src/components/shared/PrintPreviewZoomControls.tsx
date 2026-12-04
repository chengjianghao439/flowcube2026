/**
 * 单据/标签对话框内预览缩放（不改变打印内容：缩放作用在 printRef 外层，打印仍取 ref 内 HTML）
 */
import { Button } from '@/components/ui/button'
import { ZoomIn, ZoomOut } from 'lucide-react'

const PRINT_PREVIEW_ZOOM_MIN = 0.5
const PRINT_PREVIEW_ZOOM_MAX = 2.5
const PRINT_PREVIEW_ZOOM_STEP = 0.1

function clampPrintPreviewZoom(z: number) {
  return Math.min(PRINT_PREVIEW_ZOOM_MAX, Math.max(PRINT_PREVIEW_ZOOM_MIN, Math.round(z * 100) / 100))
}

interface PrintPreviewZoomControlsProps {
  value: number
  onChange: (z: number) => void
  /** 紧凑模式：用于对话框工具条 */
  compact?: boolean
  className?: string
}

export function PrintPreviewZoomControls({
  value,
  onChange,
  compact = true,
  className = '',
}: PrintPreviewZoomControlsProps) {
  return (
    <div
      className={[
        'flex items-center gap-1 rounded-md border border-border bg-muted/30',
        compact ? 'px-1.5 py-0.5' : 'px-2 py-1',
        className,
      ].join(' ')}
    >
      <span className="px-0.5 text-xs text-muted-foreground">预览</span>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className={compact ? 'h-7 w-7 p-0' : 'h-8 w-8 p-0'}
        disabled={value <= PRINT_PREVIEW_ZOOM_MIN + 1e-6}
        onClick={() => onChange(clampPrintPreviewZoom(value - PRINT_PREVIEW_ZOOM_STEP))}
        title="缩小"
        aria-label="缩小预览"
      >
        <ZoomOut className="size-3.5" aria-hidden="true" />
      </Button>
      <span className="min-w-[2.75rem] text-center text-xs tabular-nums text-muted-foreground">
        {Math.round(value * 100)}%
      </span>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className={compact ? 'h-7 w-7 p-0' : 'h-8 w-8 p-0'}
        disabled={value >= PRINT_PREVIEW_ZOOM_MAX - 1e-6}
        onClick={() => onChange(clampPrintPreviewZoom(value + PRINT_PREVIEW_ZOOM_STEP))}
        title="放大"
        aria-label="放大预览"
      >
        <ZoomIn className="size-3.5" aria-hidden="true" />
      </Button>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className={compact ? 'h-7 px-1.5 text-xs' : 'h-8 px-2 text-xs'}
        onClick={() => onChange(1)}
        title="重置缩放至 100%"
        aria-label="重置缩放至 100%"
      >
        重置
      </Button>
    </div>
  )
}
