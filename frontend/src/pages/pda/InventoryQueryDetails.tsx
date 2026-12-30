import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, ChevronDown, ChevronUp } from 'lucide-react'
import type { InventoryContainerPage, InventoryLocationQueryResult, InventoryRackQueryResult } from '@/api/inventory'
import { PdaQuantityBadge } from '@/components/pda/PdaQuantityBadge'
import { Button } from '@/components/ui/button'
import { qty } from '@/lib/format'
import { placeUnits, rackMayBeLimited } from './inventoryPages'
import type { InventoryPagination } from './useInventoryLookup'

export function PlaceTotals({ place }: { place: InventoryLocationQueryResult | InventoryRackQueryResult }) {
  const limited = rackMayBeLimited(place)
  const units = placeUnits(place)
  return (
    <div className="space-y-2 border-t border-border/60 pt-2 text-sm tabular-nums">
      <div className="flex flex-wrap items-center gap-2">
        <PdaQuantityBadge tone="info">{place.summary.containerCount} 箱</PdaQuantityBadge>
        <span className="text-xs text-muted-foreground">{place.summary.skuCount} 种商品</span>
        {limited && <span role="status" className="text-xs text-warning-ink">仅统计已返回的箱码，结果可能不完整</span>}
      </div>
      {units.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-semibold [overflow-wrap:anywhere]" aria-label="按基本单位统计">
          {units.map(item => item.unit == null ? (
            <span key="missing" className="text-xs text-warning-ink">{item.containerCount} 箱单位待核</span>
          ) : (
            <span key={'unit:' + item.unit} className="text-foreground">{qty(item.totalQty)} {item.unit}</span>
          ))}
        </div>
      )}
    </div>
  )
}

function PageButtons({ page, pages, disabled, go }: { page: number; pages: number; disabled: boolean; go: (page: number) => void }) {
  const button = (label: string, next: number, icon: ReactNode) => (
    <Button type="button" variant="ghost" size="icon" className="size-11 shrink-0"
      aria-label={label} title={label} disabled={disabled || next < 1 || next > pages || next === page} onClick={() => go(next)}>
      {icon}
    </Button>
  )
  return (
    <div role="group" aria-label="箱码明细翻页" className="flex items-center justify-between rounded-md border border-border bg-card">
      {button('首页', 1, <ChevronsLeft />)}
      {button('上一页', page - 1, <ChevronLeft />)}
      <span className="min-w-0 text-center text-xs font-medium tabular-nums [overflow-wrap:anywhere]" aria-live="polite">
        第 {page} / {pages} 页
      </span>
      {button('下一页', page + 1, <ChevronRight />)}
      {button('末页', pages, <ChevronsRight />)}
    </div>
  )
}

interface DetailProps<T> {
  rows: T[]
  containerPage?: InventoryContainerPage
  pagination: InventoryPagination
  productId?: number
  collapse?: boolean
  empty: ReactNode
  children: (visible: T[]) => ReactNode
}

/** 明细按页替换。兼容旧服时仅对已返回的箱码做本地切片，不凭旧清单发下一页请求。 */
export function InventoryQueryDetails<T>({ rows, containerPage, pagination, productId, collapse, empty, children }: DetailProps<T>) {
  const [local, setLocal] = useState(1)
  const [expanded, setExpanded] = useState(!collapse)
  const { page, pageSize, total } = containerPage ?? { page: local, pageSize: 10, total: rows.length }
  const pages = Math.ceil(total / pageSize)
  const { busy, pending, turn } = pagination
  const state = pending?.productId === productId ? pending : null
  const go = (next: number) => containerPage ? turn(next, productId) : setLocal(next)
  const top = useRef<HTMLDivElement>(null)
  const previous = useRef(page)
  useLayoutEffect(() => {
    if (state?.failed || previous.current !== page) top.current?.scrollIntoView?.({ block: 'center' })
    previous.current = page
  }, [page, state?.failed])
  if (total === 0 && page === 1) return <>{empty}</>
  return (
    <div className="space-y-2">
      {collapse && (
        <Button type="button" variant="outline" size="pda" className="w-full px-2" aria-expanded={expanded}
          disabled={busy} onClick={() => setExpanded(!expanded)}>
          {expanded ? <ChevronUp /> : <ChevronDown />}{expanded ? '收起' : '查看'} {total} 箱明细
        </Button>
      )}
      {expanded && (
        <>
          <div ref={top} className="space-y-1">
            {page > pages ? (
              <div className="flex flex-wrap items-center justify-between gap-1 text-xs text-muted-foreground">
                <span role="status">库存有变化，本页已无明细</span>
                <Button type="button" size="pda" variant="outline" className="px-3" disabled={busy} onClick={() => go(1)}>返回首页</Button>
              </div>
            ) : pages > 1 && <PageButtons page={page} pages={pages} disabled={busy} go={go} />}
            {state?.failed ? (
              <div className="flex flex-wrap items-center justify-between gap-1 text-xs text-warning-ink">
                <span role="status">翻页失败，仍显示第 {page} 页</span>
                <Button type="button" size="pda" variant="outline" className="px-3" disabled={busy} onClick={() => go(state.page)}>重试翻页</Button>
              </div>
            ) : state && <p role="status" className="text-center text-xs text-muted-foreground">正在读取第 {state.page} 页…</p>}
          </div>
          {page <= pages && children(containerPage ? rows : rows.slice((page - 1) * pageSize, page * pageSize))}
        </>
      )}
    </div>
  )
}
