import { useEffect, useState } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { getLocationsApi } from '@/api/locations'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { useVisibleQuery } from '@/hooks/useVisibleQuery'
import { CHECK_LOCATION_LIMIT } from '@/lib/stockcheckCreate'
import type { Location } from '@/types/locations'

export type LocationChoice = Pick<Location, 'id' | 'warehouseId' | 'code'>
const pageSize = 24
const searchLabel = '按库位编码或库区搜索'

async function readPage(warehouseId: number, page: number, term: string, signal: AbortSignal) {
  const result = await getLocationsApi(
    { warehouseId, page, pageSize, status: 1, codeOrZone: term || undefined },
    { signal, listMode: 'paged', skipGlobalError: true },
  )
  const { pagination, list } = result
  const total = pagination?.total
  const expected = Math.max(0, Math.min(pageSize, total - (page - 1) * pageSize))
  if (result.truncated || pagination?.page !== page || pagination.pageSize !== pageSize ||
      !Number.isSafeInteger(total) || total < 0 || !Array.isArray(list) || list.length !== expected ||
      list.some(l => !l || l.warehouseId !== warehouseId || l.status !== 1 || !Number.isSafeInteger(l.id) ||
        l.id <= 0 || typeof l.code !== 'string' || !l.code.trim()) || new Set(list.map(l => l.id)).size !== list.length) {
    throw new Error('返回的库位与所选仓库或当前页不符，请重新查询')
  }
  return { total, list }
}

interface Props {
  warehouseId: number
  selected: LocationChoice[]
  onChange: (next: LocationChoice[]) => void
}

export function StockcheckLocations({ warehouseId, selected, onChange }: Props) {
  const [search, setSearch] = useState('')
  const [term, setTerm] = useState('')
  const [page, setPage] = useState(1)
  const [review, setReview] = useState(false)
  const waiting = search.trim() !== term
  useEffect(() => {
    if (!waiting) return
    const timer = window.setTimeout(() => { setTerm(search.trim()); setPage(1) }, 250)
    return () => window.clearTimeout(timer)
  }, [search, waiting])

  const query = useVisibleQuery({
    queryKey: ['stockcheck-locations', warehouseId, page, term],
    queryFn: ({ signal }) => readPage(warehouseId, page, term, signal),
    enabled: !waiting && !review,
    retry: false,
    gcTime: 0,
  })
  const loading = !review && (waiting || query.isPending || query.isFetching)
  const failed = !review && !loading && query.isError
  const choices = review ? selected : loading || failed ? [] : query.data?.list ?? []
  const selectedIds = new Set(selected.map(l => l.id))
  const addition = choices.filter(l => !selectedIds.has(l.id))
  const remaining = CHECK_LOCATION_LIMIT - selected.length
  const pageCount = Math.max(1, Math.ceil((query.data?.total ?? 0) / pageSize))

  const toggle = (row: LocationChoice) => {
    if (selectedIds.has(row.id)) {
      onChange(selected.filter(l => l.id !== row.id))
      if (selected.length === 1) setReview(false)
    } else if (remaining > 0) onChange([...selected, row])
  }

  return (
    <section className="space-y-2" aria-label="目标库位">
      <div className="flex flex-wrap items-center gap-1">
        <span className="mr-auto text-sm font-medium">目标库位 <span aria-hidden="true">*</span>
          <span className="ml-2 text-xs tabular-nums text-muted-foreground" aria-live="polite">
            已选 {selected.length} / {CHECK_LOCATION_LIMIT}
          </span>
        </span>
        <Button type="button" variant="ghost" size="sm" disabled={!selected.length} onClick={() => setReview(!review)}>
          {review ? '返回选择' : '查看已选'}
        </Button>
        {!review && <Button type="button" variant="ghost" size="sm" disabled={!addition.length || addition.length > remaining}
          onClick={() => onChange([...selected, ...addition])}>全选本页</Button>}
        <Button type="button" variant="ghost" size="sm" disabled={!selected.length}
          onClick={() => { onChange([]); setReview(false) }}>清空</Button>
      </div>
      {!review && <Input type="search" value={search} onChange={e => setSearch(e.target.value)}
        aria-label={searchLabel} placeholder={searchLabel} onKeyDown={e => {
          if (e.key !== 'Enter') return
          e.preventDefault()
          if (!e.nativeEvent.isComposing && waiting) { setTerm(search.trim()); setPage(1) }
        }} />}
      {failed ? (
        <div role="alert">
          <QueryErrorState compact title="库位加载失败" error={query.error} onRetry={() => void query.refetch()} />
        </div>
      ) : loading ? (
        <p role="status" className="grid min-h-56 place-items-center text-sm text-muted-foreground">正在加载库位…</p>
      ) : !choices.length ? (
        <div className="py-4 text-center text-sm text-muted-foreground" role="status">
          {page > 1 ? <Button type="button" variant="outline" onClick={() => setPage(1)}>本页已无库位，返回首页</Button>
            : term ? '暂无匹配的启用库位' : '本仓暂无启用库位'}
        </div>
      ) : (
        <div key={review ? 'selected' : page + ':' + term} className="grid max-h-56 grid-cols-2 gap-1.5 overflow-y-auto p-0.5 sm:grid-cols-4">
          {choices.map(l => {
            const checked = selectedIds.has(l.id)
            return (
              <label key={l.id} className={`flex cursor-pointer items-center gap-2 rounded-md border px-2 py-1.5 text-xs focus-within:ring-2 focus-within:ring-ring has-[:disabled]:cursor-default has-[:disabled]:opacity-60 ${
                checked ? 'border-primary bg-primary/5 font-medium' : 'border-border/70 bg-background'
              }`}>
                <input type="checkbox" className="shrink-0 accent-primary" disabled={!checked && !remaining}
                  checked={checked} onChange={() => toggle(l)} />
                <span className="break-all font-mono">{l.code}</span>
              </label>
            )
          })}
        </div>
      )}
      {!review && !failed && !loading && !!choices.length && (
        <div className="flex flex-wrap items-center gap-2 text-xs tabular-nums text-muted-foreground">
          <span className="mr-auto" role="status">
            {addition.length > remaining ? (remaining ? `还可选 ${remaining} 个，请逐个勾选` : '已达上限，请先取消部分选择') : `共 ${query.data?.total} 个库位`}
          </span>
          {pageCount > 1 && <>
            <Button type="button" variant="outline" size="sm" aria-label="上一页" disabled={page <= 1}
              onClick={() => setPage(page - 1)}><ChevronLeft className="size-4" /></Button>
            <span>第 {page} / {pageCount} 页</span>
            <Button type="button" variant="outline" size="sm" aria-label="下一页" disabled={page >= pageCount}
              onClick={() => setPage(page + 1)}><ChevronRight className="size-4" /></Button>
          </>}
        </div>
      )}
    </section>
  )
}
