import { useVisibleDisclosure } from '@/hooks/useVisibleDisclosure'
import { useDialogFocusReturn } from '@/hooks/useDialogFocusReturn'
import * as React from "react"
import * as DialogPrimitive from "@radix-ui/react-dialog"
import { X } from "lucide-react"

import { cn } from "@/lib/utils"

function Dialog(props: React.ComponentProps<typeof DialogPrimitive.Root>) {
  const disclosure = useVisibleDisclosure(props)
  return <DialogPrimitive.Root {...props} {...disclosure} />
}

const DialogTrigger = DialogPrimitive.Trigger

const DialogPortal = DialogPrimitive.Portal

const DialogClose = DialogPrimitive.Close

const DialogOverlay = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Overlay>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Overlay
    ref={ref}
    className={cn(
      "fc-dialog-overlay fixed inset-0 z-50 bg-black/55 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0",
      className
    )}
    {...props}
  />
))
DialogOverlay.displayName = DialogPrimitive.Overlay.displayName

function hasDialogDescription(node: React.ReactNode): boolean {
  let found = false
  React.Children.forEach(node, child => {
    if (found || !React.isValidElement(child)) return
    if (child.type === DialogDescription) { found = true; return }
    const childProps = child.props as { description?: React.ReactNode; children?: React.ReactNode }
    if (child.type === DialogHeader && childProps.description != null) { found = true; return }
    if (childProps.children && hasDialogDescription(childProps.children)) found = true
  })
  return found
}

const DialogContent = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & { hideClose?: boolean }
>(({ className, children, hideClose, onOpenAutoFocus, onCloseAutoFocus, ...props }, ref) => {
  const focusReturn = useDialogFocusReturn({ onOpenAutoFocus, onCloseAutoFocus })
  const ariaDescribedByProps = 'aria-describedby' in props || hasDialogDescription(children)
    ? {}
    : { 'aria-describedby': undefined }
  return (
  <DialogPortal>
    <DialogOverlay />
    <DialogPrimitive.Content
      ref={ref}
      className={cn(
        // 居中用 inset-0 + m-auto + h-fit，不用 translate-x/y-[-50%]：
        // transform 会让 DialogContent 成为 fixed 后代的包含块，弹窗内的 Popover/日期日历
        // 于是改以弹窗为定位原点，再被 overflow-y-auto 按弹窗边界裁切（表头被削、浮层错位）。
        // 不用 transform 后，fixed 浮层重新以视口为包含块，祖先的 overflow 也裁不到它。
        // 因此进场动画只保留 fade + zoom，去掉依赖 translate 的 slide-*。
        "fc-dialog fixed inset-0 z-50 m-auto grid h-fit max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-lg overflow-y-auto gap-4 border bg-background p-6 shadow-lg duration-200 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 motion-reduce:animate-none sm:rounded-lg",
        className
      )}
      {...ariaDescribedByProps}
      {...props}
      {...focusReturn}
    >
      {children}
      {!hideClose && <DialogPrimitive.Close className="absolute right-4 top-4 rounded-[6px] p-1 text-muted-foreground opacity-80 ring-offset-background transition-colors hover:bg-muted hover:text-foreground hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none data-[state=open]:bg-accent data-[state=open]:text-muted-foreground">
        <X className="h-4 w-4" />
        <span className="sr-only">关闭</span>
      </DialogPrimitive.Close>}
    </DialogPrimitive.Content>
  </DialogPortal>
  )
})
DialogContent.displayName = DialogPrimitive.Content.displayName

const DialogHeader = ({
  className,
  description,
  children,
  ...props
}: React.HTMLAttributes<HTMLDivElement> & { description?: React.ReactNode }) => (
  <div
    className={cn(
      "fc-dialog-header flex flex-col space-y-1.5 pr-6 text-left",
      className
    )}
    {...props}
  >
    {children}
    {description != null && <DialogDescription asChild><div className="fc-dialog-caption text-xs leading-5">{description}</div></DialogDescription>}
  </div>
)
DialogHeader.displayName = "DialogHeader"

const DialogFooter = ({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) => (
  <div
    className={cn(
      "fc-dialog-footer flex flex-wrap items-center justify-end gap-2",
      className
    )}
    {...props}
  />
)
DialogFooter.displayName = "DialogFooter"

const DialogTitle = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Title>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Title
    ref={ref}
    className={cn(
      "break-words text-base font-semibold leading-6",
      className
    )}
    {...props}
  />
))
DialogTitle.displayName = DialogPrimitive.Title.displayName

const DialogDescription = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Description>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Description
    ref={ref}
    className={cn("text-sm text-muted-foreground", className)}
    {...props}
  />
))
DialogDescription.displayName = DialogPrimitive.Description.displayName

export {
  Dialog,
  DialogPortal,
  DialogOverlay,
  DialogClose,
  DialogTrigger,
  DialogContent,
  DialogHeader,
  DialogFooter,
  DialogTitle,
  DialogDescription,
}
