import { useEffect, useRef, type ReactNode } from 'react'
import * as Dialog from '@radix-ui/react-dialog'

// LIFO 栈：多层 PdaDialog 同时打开时，单次实体返回键只关闭最顶层弹窗
const dialogBackStack: Array<() => void> = []
let backListenerBound = false

function handleTopDialogBack(event: Event) {
  if (dialogBackStack.length === 0) return
  event.preventDefault()
  const top = dialogBackStack[dialogBackStack.length - 1]
  top?.()
}

function registerDialogBack(handler: () => void): () => void {
  dialogBackStack.push(handler)
  if (!backListenerBound && typeof window !== 'undefined') {
    window.addEventListener('pda:hardware-back', handleTopDialogBack)
    backListenerBound = true
  }
  return () => {
    const idx = dialogBackStack.lastIndexOf(handler)
    if (idx !== -1) dialogBackStack.splice(idx, 1)
    if (dialogBackStack.length === 0 && backListenerBound && typeof window !== 'undefined') {
      window.removeEventListener('pda:hardware-back', handleTopDialogBack)
      backListenerBound = false
    }
  }
}

/** PDA 模态壳：固定操作区、短屏滚动、焦点边界；标记同时暂停后台扫码。 */
export default function PdaDialog({ title, description, children, footer, onDismiss, titleClassName = '' }: {
  title: string
  description: string
  children?: ReactNode
  footer: ReactNode
  onDismiss: () => void
  titleClassName?: string
}) {
  const dismissRef = useRef(onDismiss)
  dismissRef.current = onDismiss

  useEffect(() => {
    const handler = () => dismissRef.current()
    return registerDialogBack(handler)
  }, [])

  return <Dialog.Root open onOpenChange={open => { if (!open) onDismiss() }}>
    <Dialog.Portal>
      <Dialog.Overlay className="pda-dialog-overlay-enter fixed inset-0 z-50 bg-black/50 dark:bg-black/70" />
      <Dialog.Content
        data-pda-scan-paused="true"
        className="pda-root pda-dialog-max-h pda-dialog-panel-enter fixed inset-x-4 bottom-[max(1rem,env(safe-area-inset-bottom))] z-50 mx-auto flex max-w-md flex-col overflow-hidden rounded-2xl border border-border bg-card text-card-foreground shadow-xl outline-none sm:inset-0 sm:m-auto sm:h-fit sm:max-h-[min(688px,calc(100vh-4rem))] sm:w-[calc(100%-2rem)] sm:max-w-[328px]"
        onPointerDownOutside={event => event.preventDefault()}
        onEscapeKeyDown={event => { event.preventDefault(); onDismiss() }}
      >
        <div className="shrink-0 border-b border-border p-4">
          <Dialog.Title className={`text-lg font-semibold ${titleClassName}`}>{title}</Dialog.Title>
          <Dialog.Description className="mt-1 text-sm leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">{description}</Dialog.Description>
        </div>
        {children != null && <div className="min-h-0 flex-1 overflow-y-auto p-4">{children}</div>}
        <div className="shrink-0 border-t border-border p-4">{footer}</div>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>
}
