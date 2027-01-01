/**
 * AppDialog — 全系统统一弹窗基础组件
 *
 * 特性：
 * - 右下角拖拽 resize（可关闭）
 * - 尺寸持久化至 localStorage（key: flowcube-dialog-size-{dialogId}）
 * - 结构固定：Header(固定) / Body(flex-1 overflow-hidden) / Footer(固定)
 * - 不使用 shadcn DialogContent，直接使用 Radix Dialog.Content 原语，获得完整样式控制
 * - 位置：打开时居中计算，resize 期间左上角保持锚定
 *
 * 默认尺寸：
 *   width:     900px   minWidth:  600px
 *   height:    600px   minHeight: 400px
 *   maxWidth:  95vw（初次打开、恢复尺寸、窗口变化和拖拽均限制）
 *   maxHeight: 90vh（视口不足时优先保证关闭及底部操作可见）
 *
 * 按钮层级约定（在 footer 中）：
 *   destructive → outline → default（从左到右，primary 在最右）
 *
 * 使用示例：
 * ```tsx
 * <AppDialog
 *   open={open}
 *   onOpenChange={setOpen}
 *   dialogId="my-feature"
 *   title="功能标题"
 *   footer={
 *     <>
 *       <Button variant="outline" onClick={() => setOpen(false)}>取消</Button>
 *       <Button onClick={handleConfirm}>确认</Button>
 *     </>
 *   }
 * >
 *   内容区域
 * </AppDialog>
 * ```
 */

import { useLayoutEffect, useState } from 'react'
import * as DialogPrimitive from '@radix-ui/react-dialog'
import { X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Dialog, DialogPortal, DialogOverlay } from '@/components/ui/dialog'
import { useResizableDialog } from '@/hooks/useResizableDialog'
import { useDialogFocusReturn } from '@/hooks/useDialogFocusReturn'

// ─── Props ────────────────────────────────────────────────────────────────────

export interface AppDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void

  /**
   * 弹窗唯一标识，用于 localStorage 持久化 key。
   * 同类弹窗共用同一个 dialogId 即可共享尺寸记忆。
   */
  dialogId: string

  /** 顶部标题（Header 区域） */
  title: React.ReactNode

  /** 正文；默认由调用方控制滚动，sizeToContent模式由共用正文滚动。 */
  children?: React.ReactNode

  /** Footer 区域内容（固定在底部，通常放操作按钮） */
  footer?: React.ReactNode

  /** 初始/默认宽度（px），默认 900 */
  defaultWidth?: number

  /** 初始/默认高度（px），默认 600 */
  defaultHeight?: number

  /** 最小宽度（px），默认 600 */
  minWidth?: number

  /** 最小高度（px），默认 400 */
  minHeight?: number

  /**
   * 是否启用右下角拖拽 resize 与尺寸持久化，默认 true。
   * 小型确认框等场景可设为 false。
   */
  resizable?: boolean

  /** 使用桌面业务表单的固定头尾和滚动正文。 */
  formDialog?: boolean
  /** 仅录入表单启用，确认、删除和支付等弹窗保留安全焦点。 */
  focusFirstField?: boolean

  /** 少量字段的固定弹窗按内容收紧；可调整尺寸的窗口保留原尺寸与记忆。 */
  sizeToContent?: boolean
  /** 确认类正文说明，沿Radix Description关联给弹窗。 */
  description?: React.ReactNode
  /** 电脑端显式启用标题下唯一说明；默认正文位置保持兼容。 */
  descriptionInHeader?: boolean

  /**
   * Radix 打开时自动聚焦的拦截钩子（透传给 Dialog.Content）。
   * 登记/核销类大弹窗用它拒绝默认聚焦，避免首个可编辑字段是日期时自动展开日历遮挡明细。
   * 不传时保持 Radix 默认行为。
   */
  /** 查找选择器显式启用：在门户内的搜索框取得焦点前记下触发控件。 */
  captureFocusOnOpen?: boolean
  onOpenAutoFocus?: (event: Event) => void
  onCloseAutoFocus?: (event: Event) => void
}

// ─── Resize Handle ────────────────────────────────────────────────────────────

function ResizeHandle({ onMouseDown }: { onMouseDown: (e: React.MouseEvent) => void }) {
  return (
    <div
      className="group absolute bottom-0 right-0 flex h-6 w-6 cursor-se-resize select-none items-end justify-end pb-1.5 pr-1.5"
      onMouseDown={onMouseDown}
      aria-hidden="true"
    >
      {/* 3 点对角排列，经典 resize 视觉 */}
      <svg width="10" height="10" viewBox="0 0 10 10" className="text-muted-foreground/40 transition-colors group-hover:text-muted-foreground/80">
        <circle cx="9" cy="9" r="1.5" fill="currentColor" />
        <circle cx="5" cy="9" r="1.5" fill="currentColor" />
        <circle cx="9" cy="5" r="1.5" fill="currentColor" />
      </svg>
    </div>
  )
}

// ─── AppDialog ────────────────────────────────────────────────────────────────

export function AppDialog({
  open,
  onOpenChange,
  dialogId,
  title,
  children,
  footer,
  defaultWidth  = 900,
  defaultHeight = 600,
  minWidth      = 600,
  minHeight     = 400,
  resizable     = true,
  sizeToContent = false,
  formDialog = false,
  focusFirstField = false,
  description,
  descriptionInHeader = false,
  onOpenAutoFocus,
  onCloseAutoFocus,
  captureFocusOnOpen = false,
}: AppDialogProps) {
  const focusReturn = useDialogFocusReturn({
    onOpenAutoFocus(event) {
      onOpenAutoFocus?.(event)
      if (!focusFirstField || event.defaultPrevented || !(event.currentTarget instanceof HTMLElement)) return
      const fields = event.currentTarget.querySelectorAll<HTMLElement>('.fc-form-dialog-body :is(input:not([type="hidden"]), textarea, [role="combobox"])')
      const first = Array.from(fields).find(field => !field.matches(':disabled,[readonly],[aria-disabled="true"]')
        && !field.closest('[inert],[hidden],[aria-hidden="true"],.fc-date-picker') && field.getClientRects().length > 0)
      if (first) {
        first.focus()
        if (document.activeElement === first) event.preventDefault()
      }
    },
    onCloseAutoFocus,
    captureOpen: captureFocusOnOpen ? open : undefined,
  })
  const { width: preferredWidth, height: preferredHeight, handleResizeMouseDown } = useResizableDialog({
    dialogId,
    defaultWidth,
    defaultHeight,
    minWidth,
    minHeight,
    resizable,
  })

  const [viewport, setViewport] = useState(() => ({ width: window.innerWidth, height: window.innerHeight }))
  useLayoutEffect(() => {
    if (!open) return
    const update = () => setViewport({ width: window.innerWidth, height: window.innerHeight })
    update()
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [open])
  // 只限制呈现尺寸，不把临时窄窗口覆盖到用户已保存的尺寸偏好。
  const width = Math.min(preferredWidth, Math.floor(viewport.width * .95))
  const height = Math.min(preferredHeight, Math.floor(viewport.height * .9))
  const contentSized = sizeToContent && !resizable

  /**
   * 弹窗位置：
   * - 打开时居中计算一次
   * - resize 过程中左上角保持锚定（仅改变宽高，不改变 left/top）
   * - 使用 useLayoutEffect 确保位置在浏览器绘制前就已正确，避免闪烁
   */
  const [pos, setPos] = useState(() => ({
    left: Math.max(0, Math.floor((window.innerWidth  - defaultWidth)  / 2)),
    top:  Math.max(0, Math.floor((window.innerHeight - defaultHeight) / 2)),
  }))

  useLayoutEffect(() => {
    if (open) {
      setPos({
        left: Math.max(0, Math.floor((window.innerWidth  - width)  / 2)),
        top:  Math.max(0, Math.floor((window.innerHeight - height) / 2)),
      })
    }
  // 打开或窗口变化时居中；拖拽只改变尺寸，不触发重新居中。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, viewport.width, viewport.height])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPortal>
        {/* 半透明背景遮罩 */}
        <DialogOverlay />

        {/* 弹窗主体：使用 Radix Content 原语，完全控制位置和尺寸 */}
        <DialogPrimitive.Content
          {...(description ? {} : { 'aria-describedby': undefined })}
          data-dialog-id={dialogId}
          data-content-sized={contentSized || undefined}
          {...focusReturn}
          className={cn(
            'fc-app-dialog fixed z-50 flex flex-col rounded-lg border bg-background shadow-xl',
            formDialog && 'fc-form-dialog',
            'focus:outline-none',
            // 进入/退出动画
            'data-[state=open]:animate-in   data-[state=open]:fade-in-0   data-[state=open]:zoom-in-95',
            'data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95',
            'duration-200 motion-reduce:animate-none',
          )}
          style={{
            left:   Math.min(pos.left, Math.max(0, viewport.width - width)),
            top:    contentSized ? 0 : Math.min(pos.top, Math.max(0, viewport.height - height)),
            width,
            ...(contentSized
              ? { bottom: 0, marginBlock: 'auto', height: 'fit-content', maxHeight: Math.floor(viewport.height * .9), overflow: 'hidden' }
              : { height }),
          }}
        >
          {/* ── Header（固定，至少56px；长标题允许换行） ── */}
          <div className="fc-app-dialog-header flex min-h-14 shrink-0 items-start justify-between gap-4 border-b px-5 py-3.5">
            {descriptionInHeader ? <div className="min-w-0 flex-1">
              <DialogPrimitive.Title className="break-words text-base font-semibold leading-6 text-foreground">{title}</DialogPrimitive.Title>
              {description && <DialogPrimitive.Description asChild><div className="fc-dialog-caption text-xs leading-5 text-muted-foreground">{description}</div></DialogPrimitive.Description>}
            </div> : <DialogPrimitive.Title className="min-w-0 flex-1 break-words text-base font-semibold leading-6 text-foreground">
              {title}
            </DialogPrimitive.Title>}
            <DialogPrimitive.Close
              className={cn(
                'shrink-0 rounded-[6px] p-1.5 text-muted-foreground transition-colors',
                'hover:bg-muted hover:text-foreground',
                'focus:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2',
              )}
            >
              <X className="h-4 w-4" />
              <span className="sr-only">关闭</span>
            </DialogPrimitive.Close>
          </div>

          {/* ── Body（固定尺寸保留原滚动协议，内容尺寸模式由此承载滚动） ── */}
          <div className={cn(
            'fc-app-dialog-body min-h-0',
            contentSized ? 'flex-[0_1_auto]' : 'flex-1',
            formDialog || contentSized ? 'overflow-y-auto' : 'overflow-hidden',
            formDialog && 'fc-form-dialog-body px-5 py-4',
          )}>
            {!descriptionInHeader && description && <DialogPrimitive.Description className="fc-app-dialog-description whitespace-pre-wrap break-words px-5 py-5 text-sm leading-6 text-muted-foreground">{description}</DialogPrimitive.Description>}
            {children}
          </div>

          {/* ── Footer（固定，仅在有内容时渲染） ── */}
          {footer && (
            <div className="fc-app-dialog-footer shrink-0 border-t bg-muted/20 px-5 py-3 has-[>.fc-button]:flex has-[>.fc-button]:flex-wrap has-[>.fc-button]:items-center has-[>.fc-button]:justify-end has-[>.fc-button]:gap-2">
              {footer}
            </div>
          )}

          {/* ── Resize Handle（右下角，仅 resizable=true 时显示） ── */}
          {resizable && <ResizeHandle onMouseDown={handleResizeMouseDown} />}
        </DialogPrimitive.Content>
      </DialogPortal>
    </Dialog>
  )
}
