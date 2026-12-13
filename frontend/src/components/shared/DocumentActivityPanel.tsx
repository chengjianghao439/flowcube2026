import { ReportTable } from '@/components/shared/ReportTable'
import type { KitReadOwner } from '@/api/kits'
import { assertKitReadOwner } from '@/hooks/useKits'
import { useSectionActive } from '@/components/layout/SectionVisibilityContext'
import { OrderFulfillmentPanel } from './OrderFulfillmentPanel'
import { EmptyState } from './EmptyState'
import { QueryErrorState } from './QueryErrorState'
import { cn } from '@/lib/utils'
import type { ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { RefreshCw } from 'lucide-react'
import { getDocumentActivityApi, type DocumentType, type ActivityView, type ActivitySection } from '@/api/document-activity'
import { useActiveWorkspaceTab } from '@/hooks/useActiveWorkspaceTab'
import { formatDisplayDateTime } from '@/lib/dateTime'
import { Button } from '@/components/ui/button'
import { OrderChangeDetails } from './OrderChangeDetails'
import { SectionCard } from './SectionCard'
import { TableScrollArea } from './TableScrollArea'

function LogSectionTable({ section }: { section: ActivitySection }) {
  return <TableScrollArea aria-label={section.title} className="overflow-x-auto px-3 pb-3">
    {section.description && <p className="mb-2 text-xs text-muted-foreground">{section.description}</p>}
    <ReportTable className="w-full text-xs"><thead><tr className="border-b text-left text-muted-foreground">{section.columns.map(c=><th key={c.key} className="whitespace-nowrap px-2 py-2 font-medium">{c.label}</th>)}</tr></thead>
      <tbody className="divide-y">{section.rows.map((row,index)=><tr key={`${row.id ?? 'row'}-${index}`}>{section.columns.map(c=><td key={c.key} className="min-w-24 whitespace-pre-wrap break-words px-2 py-2 align-top tabular-nums">{row[c.key]==null ? '未记录' : c.format==='date' ? formatDisplayDateTime(String(row[c.key])) : String(row[c.key])}</td>)}</tr>)}</tbody>
    </ReportTable>
  </TableScrollArea>
}

export function DocumentActivityPanel({ type, id, view, extra, readOwner }: { type: DocumentType; id: number; view: ActivityView; extra?: ReactNode; readOwner?: KitReadOwner }) {
  const workspaceActive = useActiveWorkspaceTab(), sectionActive = useSectionActive()
  let ownerCurrent = true
  try { if (readOwner) assertKitReadOwner(readOwner) } catch { ownerCurrent = false }
  const active = workspaceActive && (!readOwner || sectionActive) && ownerCurrent
  const query = useQuery({
    queryKey: readOwner ? ['document-activity', type, id, readOwner.baseURL, readOwner.userId, readOwner.sessionGeneration] : ['document-activity', type, id],
    queryFn: async ({ signal }) => {
      if (readOwner) assertKitReadOwner(readOwner)
      const data = readOwner ? await getDocumentActivityApi(type, id, signal, readOwner) : await getDocumentActivityApi(type, id, signal)
      if (readOwner) assertKitReadOwner(readOwner)
      return data
    },
    enabled: id > 0 && active, staleTime: 0, refetchInterval: active ? 20_000 : false,
  })
  if (!ownerCurrent) return <p role="alert" className="py-8 text-center text-sm text-destructive-ink">读取来源已变化，请回原服务器核对操作记录。</p>
  if (query.isPending) return <p role="status" className="py-10 text-center text-sm text-muted-foreground">正在加载作业记录…</p>
  if (query.isError && !query.data) return <QueryErrorState compact title="记录加载失败" error={query.error} onRetry={() => void query.refetch()} />
  const data = query.data
  const sections = data.sections.filter(s => s.group === view)
  return <div className="space-y-3">
    {query.isError && <p role="alert" className="text-sm text-destructive-ink">刷新失败，当前显示上次记录；已填写内容保留，请重试。</p>}
    <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
      <p className="text-muted-foreground">当前状态：<span className="font-medium text-foreground">{data.status || '—'}</span></p>
      <Button type="button" size="sm" variant="outline" onClick={() => query.refetch()} disabled={query.isFetching}><RefreshCw aria-hidden="true" className={cn('h-3.5 w-3.5', query.isFetching && 'motion-safe:animate-spin')} />刷新</Button>
    </div>
    {view === 'progress' && (type === 'purchase' || type === 'inbound' || type === 'transfer') && <OrderFulfillmentPanel type={type} id={id} />}
    {extra}
    {view === 'log' ? <SectionCard title="操作记录" compact>
      {data.events.length ? <TableScrollArea aria-label="操作记录" className="overflow-x-auto"><ReportTable className="w-full min-w-[640px] text-sm"><thead><tr className="border-b text-left text-muted-foreground"><th className="px-3 py-2 font-medium">事项 / 说明</th><th className="w-44 px-3 py-2 font-medium">时间</th><th className="w-32 px-3 py-2 font-medium">操作人</th></tr></thead><tbody className="divide-y">{data.events.map(event => <tr key={event.id}><td className="px-3 py-3"><p className="font-medium">{event.title}</p>{event.description && <p className="mt-1 whitespace-pre-wrap break-words text-xs leading-5 text-muted-foreground">{event.description}</p>}<OrderChangeDetails payload={event.payload} /><p className="mt-1 text-xs text-muted-foreground">{event.source}</p></td><td className="px-3 py-3 align-top text-muted-foreground">{formatDisplayDateTime(event.createdAt)}</td><td className="px-3 py-3 align-top text-muted-foreground">{event.createdByName || '未记录'}</td></tr>)}</tbody></ReportTable></TableScrollArea> : <EmptyState variant="no-data" compact title="暂无操作记录" />}
      {sections.filter(s=>s.rows.length).map((s,index)=><details key={`${s.title}-${index}`} data-activity-log-section className="mt-3 rounded-md border">
        <summary className="cursor-pointer px-3 py-2 text-xs font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring">{s.title}（{s.rows.length}）</summary>
        <LogSectionTable section={s} />
      </details>)}
      <p className="mt-3 text-xs text-muted-foreground">{data.historyNote}</p>
    </SectionCard> : sections.length ? sections.map((s, index) => <SectionCard key={`${s.title}-${index}`} title={s.title} compact>
      {s.description && <p className="mb-3 text-xs text-muted-foreground">{s.description}</p>}
      {s.rows.length ? <TableScrollArea aria-label={s.title} className="overflow-x-auto"><ReportTable className="w-full text-sm"><thead><tr className="border-b text-left text-muted-foreground">{s.columns.map(c => <th key={c.key} className="whitespace-nowrap px-3 py-2 font-medium">{c.label}</th>)}</tr></thead><tbody className="divide-y">{s.rows.map((row, index) => <tr key={`${row.id ?? 'row'}-${index}`}>{s.columns.map(c => <td key={c.key} className="min-w-24 px-3 py-3 align-top tabular-nums">{row[c.key] == null ? '—' : c.format === 'date' ? formatDisplayDateTime(String(row[c.key])) : String(row[c.key])}</td>)}</tr>)}</tbody></ReportTable></TableScrollArea> : <EmptyState variant="no-data" compact title={`暂无${s.title.includes('打印') ? '打印任务' : '作业明细'}`} />}
    </SectionCard>) : !extra && <EmptyState variant="no-data" compact title={view === 'print' ? '尚未生成打印任务' : view === 'containers' ? '尚未生成库存条码' : '尚无已记录的作业进度'} />}
  </div>
}
