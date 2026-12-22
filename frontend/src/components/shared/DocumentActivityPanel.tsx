import { ReportTable } from '@/components/shared/ReportTable'
import type { KitReadOwner } from '@/api/kits'
import { assertKitReadOwner } from '@/hooks/useKits'
import { useSectionActive } from '@/components/layout/SectionVisibilityContext'
import { OrderFulfillmentPanel } from './OrderFulfillmentPanel'
import { EmptyState } from './EmptyState'
import { QueryErrorState } from './QueryErrorState'
import type { ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { getDocumentActivityApi, type DocumentType, type ActivityView, type ActivitySection } from '@/api/document-activity'
import { useActiveWorkspaceTab } from '@/hooks/useActiveWorkspaceTab'
import { formatDisplayDateTime } from '@/lib/dateTime'
import { Button } from '@/components/ui/button'
import { OrderChangeDetails } from './OrderChangeDetails'
import { SectionCard } from './SectionCard'
import { TableScrollArea } from './TableScrollArea'

function LogSectionTable({ section }: { section: ActivitySection }) {
  return <TableScrollArea aria-label={section.title} className="overflow-x-auto border-t border-border/60">
    {section.description && <p className="border-b border-border/60 bg-muted/20 px-4 py-2 text-xs text-muted-foreground">{section.description}</p>}
    <ReportTable className="w-full text-xs"><thead><tr>{section.columns.map(c => <th key={c.key} className="whitespace-nowrap text-left">{c.label}</th>)}</tr></thead>
      <tbody>{section.rows.map((row, index) => <tr key={`${row.id ?? 'row'}-${index}`}>{section.columns.map(c => <td key={c.key} className="min-w-24 whitespace-pre-wrap break-words align-top tabular-nums">{row[c.key] == null ? '未记录' : c.format === 'date' ? formatDisplayDateTime(String(row[c.key])) : String(row[c.key])}</td>)}</tr>)}</tbody>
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
  const logSections = sections.filter(s => s.rows.length)
  const headerActions = (
    <div className="flex flex-wrap items-center gap-3">
      {data.status && (
        <span className="text-xs text-muted-foreground">
          当前状态：<span className="font-medium text-foreground">{data.status}</span>
        </span>
      )}
      <Button type="button" size="sm" variant="outline" onClick={() => query.refetch()} disabled={query.isFetching}>
        {query.isFetching ? '刷新中…' : '刷新'}
      </Button>
    </div>
  )
  const showStandaloneStatusBar = view !== 'log' && sections.length === 0
  return <div className="space-y-3">
    {query.isError && <p role="alert" className="text-sm text-destructive-ink">刷新失败，当前显示上次记录；已填写内容保留，请重试。</p>}
    {showStandaloneStatusBar && (
      <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
        <p className="text-muted-foreground">当前状态：<span className="font-medium text-foreground">{data.status || '—'}</span></p>
        <Button type="button" size="sm" variant="outline" onClick={() => query.refetch()} disabled={query.isFetching}>
          {query.isFetching ? '刷新中…' : '刷新'}
        </Button>
      </div>
    )}
    {view === 'progress' && (type === 'purchase' || type === 'inbound' || type === 'transfer') && <OrderFulfillmentPanel type={type} id={id} />}
    {extra}
    {view === 'log' ? (
      <SectionCard
        title="操作记录"
        compact
        noPadding
        actions={headerActions}
        footer={data.historyNote ? <p className="text-xs text-muted-foreground">{data.historyNote}</p> : undefined}
      >
        {data.events.length ? (
          <TableScrollArea aria-label="操作记录" className="overflow-x-auto">
            <ReportTable className="w-full min-w-[640px] text-sm">
              <thead>
                <tr>
                  <th className="w-52 text-left">事项</th>
                  <th className="w-[420px] text-left">说明</th>
                  <th className="w-44 text-left">时间</th>
                  <th className="w-32 text-left">操作人</th>
                </tr>
              </thead>
              <tbody>
                {data.events.map(event => (
                  <tr key={event.id}>
                    <td className="align-top">
                      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                        <span className="font-medium text-foreground">{event.title}</span>
                        {event.source && <span className="text-xs text-muted-foreground">{event.source}</span>}
                      </div>
                    </td>
                    <td className="align-top">
                      {event.description && (
                        <p className="whitespace-pre-wrap break-words text-sm leading-5 text-foreground/90">{event.description}</p>
                      )}
                      <OrderChangeDetails
                        payload={event.payload}
                        fallback={!event.description ? <span className="text-muted-foreground">—</span> : null}
                      />
                    </td>
                    <td className="align-top whitespace-nowrap text-muted-foreground tabular-nums">{formatDisplayDateTime(event.createdAt)}</td>
                    <td className="align-top whitespace-nowrap text-muted-foreground">{event.createdByName || '未记录'}</td>
                  </tr>
                ))}
              </tbody>
            </ReportTable>
          </TableScrollArea>
        ) : (
          <div className="p-4">
            <EmptyState variant="no-data" compact title="暂无操作记录" />
          </div>
        )}
        {logSections.length > 0 && (
          <div className="space-y-2 border-t border-border/60 p-3">
            {logSections.map((s, index) => (
              <details key={`${s.title}-${index}`} data-activity-log-section className="overflow-hidden rounded-md border border-border">
                <summary className="cursor-pointer px-3 py-2 text-xs font-medium hover:bg-muted/30 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring">{s.title}（{s.rows.length}）</summary>
                <LogSectionTable section={s} />
              </details>
            ))}
          </div>
        )}
      </SectionCard>
    ) : sections.length ? sections.map((s, index) => (
      <SectionCard key={`${s.title}-${index}`} title={s.title} compact noPadding actions={index === 0 ? headerActions : undefined}>
        {s.description && <p className="border-b border-border/60 bg-muted/20 px-4 py-2 text-xs text-muted-foreground">{s.description}</p>}
        {s.rows.length ? (
          <TableScrollArea aria-label={s.title} className="overflow-x-auto">
            <ReportTable className="w-full text-sm">
              <thead>
                <tr>{s.columns.map(c => <th key={c.key} className="whitespace-nowrap text-left">{c.label}</th>)}</tr>
              </thead>
              <tbody>
                {s.rows.map((row, rIndex) => (
                  <tr key={`${row.id ?? 'row'}-${rIndex}`}>
                    {s.columns.map(c => (
                      <td key={c.key} className="min-w-24 align-top tabular-nums">
                        {row[c.key] == null ? '—' : c.format === 'date' ? formatDisplayDateTime(String(row[c.key])) : String(row[c.key])}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </ReportTable>
          </TableScrollArea>
        ) : (
          <div className="p-4">
            <EmptyState variant="no-data" compact title={`暂无${s.title.includes('打印') ? '打印任务' : '作业明细'}`} />
          </div>
        )}
      </SectionCard>
    )) : !extra && <EmptyState variant="no-data" compact title={view === 'print' ? '尚未生成打印任务' : view === 'containers' ? '尚未生成库存条码' : '尚无已记录的作业进度'} />}
  </div>
}
