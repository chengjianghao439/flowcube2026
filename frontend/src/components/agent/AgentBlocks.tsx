import { useState } from 'react'
import { AlertTriangle, BookOpen, Download, ExternalLink, Info, Loader2 } from 'lucide-react'
import client from '@/api/client'
import { getKnowledgeDocDetailApi, type KnowledgeDocumentDetail } from '@/api/knowledge'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { toast } from '@/lib/toast'
import { usePermission } from '@/hooks/usePermission'
import type { PermissionCode } from '@/lib/permission-codes'
import { ProductChoices, StockDecision } from './DecisionBlocks'
import type { AgentUiBlock } from './types'

interface AgentBlocksProps {
  blocks?: AgentUiBlock[]
  onDraft?: (text: string) => void
  onNavigate?: (route: string) => void
}

function ReadSource({ id, version }: { id: number; version?: number }) {
  const [doc, setDoc] = useState<KnowledgeDocumentDetail | null>(null)
  const [loading, setLoading] = useState(false)
  const open = async () => {
    setLoading(true)
    try {
      const data = await getKnowledgeDocDetailApi(id)
      if (data.isActive) setDoc(data)
      else toast.error('该来源已停用')
    } catch { toast.error('原文不可用或查看权限已变化') }
    finally { setLoading(false) }
  }
  return <>
    <button type="button" className="ml-2 text-primary hover:underline" disabled={loading} onClick={() => void open()}>
      {version && 'v' + version + ' · '}查看原文
    </button>
    {doc && <Dialog open onOpenChange={active => { if (!active) setDoc(null) }}>
      <DialogContent className="max-w-2xl">
        <DialogHeader><DialogTitle>{doc.title} · v{doc.version}</DialogTitle></DialogHeader>
        {version && version !== doc.version && <p className="text-xs text-warning-ink">原文已更新，回答引用的是 v{version}。</p>}
        <article className="whitespace-pre-wrap break-words text-sm leading-6 max-h-[60vh] overflow-auto">{doc.rawMarkdown || doc.chunks.map(c => c.content).join('\n')}</article>
      </DialogContent>
    </Dialog>}
  </>
}

export default function AgentBlocks({ blocks, onNavigate, onDraft }: AgentBlocksProps) {
  const { can } = usePermission()
  const [downloadingUrl, setDownloadingUrl] = useState<string | null>(null)

  if (!blocks || !blocks.length) return null

  const handleExport = async (url: string, label: string, format = 'xlsx') => {
    if (!url.startsWith('/export/')) return
    setDownloadingUrl(url)
    try {
      const res = await client.get<Blob>(url, { responseType: 'blob', timeout: 60000 })
      const blob = res.data instanceof Blob ? res.data : new Blob([res.data])
      const objUrl = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = objUrl
      a.download = `${label}.${format}`
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(objUrl), 2000)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '导出失败，请稍后重试')
    } finally {
      setDownloadingUrl(null)
    }
  }

  return (
    <div className="mt-2.5 space-y-2.5">
      {blocks.map((block, idx) => {
        if (block.type === 'kpi_cards' && block.items.length > 0) {
          return (
            <div key={idx} className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {block.items.map((item, k) => (
                <div key={k} className="rounded-lg border border-border bg-muted/35 px-3 py-2">
                  <div className="text-xs text-muted-foreground">{item.label}</div>
                  <div className="text-sm font-semibold text-foreground mt-0.5 tabular-nums">{item.value}</div>
                  {item.subtext && <div className="text-xs text-muted-foreground mt-0.5">{item.subtext}</div>}
                </div>
              ))}
            </div>
          )
        }

        if (block.type === 'product_choices') {
          return can('product.view') && can(['purchase.order.view', 'report.view'])
            ? <ProductChoices key={idx} block={block} onDraft={onDraft}/> : null
        }

        if (block.type === 'data_table' && block.columns.length > 0) {
          if (block.stock && !can('inventory.view')) return null
          return (
            <StockDecision key={idx} block={block} onDraft={onDraft}>
              <div className="rounded-lg border border-border bg-card overflow-hidden">
                {(block.title || block.total != null) && (
                  <div className="px-3 py-1.5 bg-muted/40 border-b border-border flex items-center justify-between text-xs text-muted-foreground">
                    <span className="font-medium text-foreground">{block.title || '数据明细'}</span>
                    {block.total != null && <span className="tabular-nums">{(block.truncated || block.rows.length > 20) && '显示部分 · '}共 {block.total} 条</span>}
                  </div>
                )}
                <div className="overflow-x-auto">
                  <table className="fc-report-table fc-table-compact min-w-full text-xs border-collapse">
                    <thead>
                      <tr>
                        {block.columns.map(col => (
                          <th
                            key={col.key}
                            scope="col"
                            className={`px-2.5 py-1.5 font-medium whitespace-nowrap ${col.align === 'right' ? 'text-right' : 'text-left'}`}
                          >
                            {col.label}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/60">
                      {block.rows.slice(0, 20).map((row, rIdx) => (
                        <tr key={rIdx}>
                          {block.columns.map(col => (
                            <td
                              key={col.key}
                              className={`px-2.5 py-1.5 text-foreground/90 ${col.align === 'right' ? 'text-right tabular-nums' : 'text-left'}`}
                            >
                              {row[col.key] == null ? '—' : String(row[col.key])}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </StockDecision>
          )
        }

        if (block.type === 'entity_links') {
          const visible = block.items.filter(i => !i.permission || can(i.permission as PermissionCode))
          if (!visible.length) return null
          return (
            <div key={idx} className="flex flex-wrap gap-1.5">
              {visible.map((item, lIdx) => (
                <button
                  key={lIdx}
                  type="button"
                  onClick={() => onNavigate?.(item.route)}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-border bg-card hover:bg-accent hover:text-accent-foreground text-xs font-medium text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <ExternalLink className="w-3 h-3 text-muted-foreground" aria-hidden="true" />
                  <span>{item.label}</span>
                </button>
              ))}
            </div>
          )
        }

        if (block.type === 'export_actions') {
          const visible = block.items.filter(i => i.url.startsWith('/export/') && (!i.permission || can(i.permission as PermissionCode)))
          if (!visible.length) return null
          return (
            <div key={idx} className="flex flex-wrap gap-1.5">
              {visible.map((item, eIdx) => (
                <button
                  key={eIdx}
                  type="button"
                  disabled={downloadingUrl === item.url}
                  onClick={() => handleExport(item.url, item.label, item.format)}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-success/30 bg-success/10 hover:bg-success/15 text-xs font-medium text-success-ink transition-colors disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {downloadingUrl === item.url ? <Loader2 className="w-3 h-3 motion-safe:animate-spin" aria-hidden="true" /> : <Download className="w-3 h-3" aria-hidden="true" />}
                  <span>{item.label}</span>
                </button>
              ))}
            </div>
          )
        }

        if (block.type === 'citations' && block.items.length > 0) {
          return (
            <div key={idx} className="rounded-lg border border-border bg-muted/35 p-2.5 space-y-1.5">
              <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <BookOpen className="w-3.5 h-3.5" aria-hidden="true" />
                <span>参考知识库来源（{block.items.length}）</span>
              </div>
              {block.items.map((c, cIdx) => (
                <div key={cIdx} className="rounded-md bg-card/70 px-2.5 py-1.5 text-xs text-muted-foreground border border-border/60">
                  <div className="font-medium text-foreground">
                    《{c.title}》{c.docId && can('knowledge.view') ? <ReadSource id={c.docId} version={c.version} /> : null}{c.categoryPath ? <span className="text-muted-foreground font-normal ml-1">[{c.categoryPath}]</span> : null}
                  </div>
                  {c.snippet && <div className="text-xs text-muted-foreground mt-0.5 break-words">{c.snippet}</div>}
                </div>
              ))}
            </div>
          )
        }

        if (block.type === 'alerts' && block.items.length > 0) {
          return (
            <div key={idx} className="space-y-1.5">
              {block.items.map((a, aIdx) => (
                <div
                  key={aIdx}
                  role={a.severity === 'error' ? 'alert' : 'status'}
                  className={`flex items-start gap-2 rounded-lg border px-2.5 py-2 text-xs ${
                    a.severity === 'error'
                      ? 'border-destructive/30 bg-destructive/10 text-destructive-ink'
                      : a.severity === 'warning'
                        ? 'border-warning/30 bg-warning/10 text-warning-ink'
                        : 'border-info/30 bg-info/10 text-info-ink'
                  }`}
                >
                  {a.severity === 'warning' || a.severity === 'error'
                    ? <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                    : <Info className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />}
                  <div>
                    <div className="font-medium">{a.title}</div>
                    {a.detail && <div className="opacity-90 mt-0.5">{a.detail}</div>}
                  </div>
                </div>
              ))}
            </div>
          )
        }

        return null
      })}
    </div>
  )
}
