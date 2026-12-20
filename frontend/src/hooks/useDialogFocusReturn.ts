import { useRef } from 'react'
import { useSectionActive } from '@/components/layout/SectionVisibilityContext'

// 旧抽屉卸载时，新浮层可能已打开。按实际门户节点区分各自入口，避免独立浮层串焦。
const layerOpeners = new WeakMap<HTMLElement, HTMLElement | null>()

function canRestoreFocus(target: HTMLElement) {
  if (!target.isConnected || target.matches(':disabled')) return false
  for (let node: HTMLElement | null = target; node; node = node.parentElement) {
    if (node.matches('[hidden], [inert], [aria-disabled="true"], [aria-hidden="true"], [role="dialog"][data-state="closed"]')) return false
    const style = window.getComputedStyle(node)
    if (style.display === 'none' || style.visibility === 'hidden') return false
  }
  return true
}

/** DialogContent/AppDialog/SheetContent 共用；显式草稿 handler 保留自己的回焦归属。 */
export function useDialogFocusReturn({ onOpenAutoFocus, onCloseAutoFocus, captureOpen, forwardOnClose }: {
  forwardOnClose?: boolean
  captureOpen?: boolean
  onOpenAutoFocus?: (event: Event) => void
  onCloseAutoFocus?: (event: Event) => void
}) {
  const active = useSectionActive()
  const activeRef = useRef(active)
  activeRef.current = active
  const restoreFocusRef = useRef<HTMLElement | null>(null)
  const previousOpen = useRef(false)
  // Finders opt in: capture before portal children mount or run their focus handlers.
  if (captureOpen !== undefined) {
    if (captureOpen && !previousOpen.current) {
      const target = document.activeElement
      restoreFocusRef.current = target instanceof HTMLElement && target !== document.body ? target : null
    }
    previousOpen.current = captureOpen
  }
  return {
    onOpenAutoFocus: (event: Event) => {
      // Capture before the caller changes focus or the FocusScope enters.
      const target = document.activeElement
      if (captureOpen === undefined) restoreFocusRef.current = target instanceof HTMLElement && target !== document.body ? target : null
      if (event.currentTarget instanceof HTMLElement) layerOpeners.set(event.currentTarget, restoreFocusRef.current)
      onOpenAutoFocus?.(event)
    },
    onCloseAutoFocus: (event: Event) => {
      onCloseAutoFocus?.(event)
      if (event.defaultPrevented) return
      if (!activeRef.current) { event.preventDefault(); return }
      const layer = event.currentTarget instanceof HTMLElement ? event.currentTarget : null
      // A StrictMode effect replay can run cleanup while the portal remains open.
      if (layer?.isConnected && layer.dataset.state === 'open') { event.preventDefault(); return }
      const target = (layer && layerOpeners.get(layer)) ?? restoreFocusRef.current
      // With no remembered element, keep Radix's own Trigger behavior.
      if (!target) return
      event.preventDefault()
      const current = document.activeElement
      if (current instanceof HTMLElement && current !== document.body) {
        const next = current.closest<HTMLElement>('[role="dialog"][data-state="open"]')
        if (forwardOnClose && layer && next && !next.contains(target)) {
          const owner = layerOpeners.get(next)
          // 同次切换可能先卸载旧抽屉，导致新层打开时只剩 body。
          if (!owner || layer.contains(owner)) layerOpeners.set(next, target)
        }
        return
      }
      if (canRestoreFocus(target)) target.focus({ preventScroll: true })
    },
  }
}
