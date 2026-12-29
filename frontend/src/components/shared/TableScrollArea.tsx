import type { ComponentPropsWithoutRef, RefObject } from 'react'
import { useId } from 'react'
import { TableColumnControls } from './TableColumnControls'
import { cn } from '@/lib/utils'
import { useTableScroll } from './useTableScroll'

type Props = ComponentPropsWithoutRef<'div'> & {
  'aria-label': string
  showColumnControls?: boolean
  viewportRef?: RefObject<HTMLDivElement>
}

/** 外层负责显示固定阴影，内层仍是原来的工作区滚动容器。 */
export function TableScrollArea({ className, tabIndex, viewportRef, showColumnControls = true, ...props }: Props) {
  const hintId = useId()
  const { scrollRef, scrollable, horizontal } = useTableScroll(false, viewportRef)
  const controls = showColumnControls && horizontal
  return (
    <div className="fc-table-edges relative min-w-0 max-w-full">
      {controls && <TableColumnControls scrollRef={scrollRef} hintId={hintId} />}
      <div
        {...props}
        ref={scrollRef}
        role="region"
        aria-describedby={[props['aria-describedby'], controls && hintId].filter(Boolean).join(' ') || undefined}
        data-detail-table-scroll
        tabIndex={tabIndex ?? (scrollable ? 0 : undefined)}
        className={cn('focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring', className)}
      />
    </div>
  )
}
