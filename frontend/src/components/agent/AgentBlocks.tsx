import { useState } from 'react'
import { AlertTriangle, BookOpen, Download, ExternalLink, Info, Loader2 } from 'lucide-react'
import client from '@/api/client'
import { toast } from '@/lib/toast'
import { usePermission } from '@/hooks/usePermission'
import type { PermissionCode } from '@/lib/permission-codes'
import type { AgentUiBlock } from './types'

interface AgentBlocksProps {
  blocks?: AgentUiBlock[]
  onNavigate?: (route: string) => void
}

export default function AgentBlocks({ blocks, onNavigate }: AgentBlocksProps) {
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
                <div key={k} className="rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2">
                  <div className="text-[11px] text-slate-500">{item.label}</div>
                  <div className="text-sm font-semibold text-slate-900 mt-0.5 tabular-nums">{item.value}</div>
                  {item.subtext && <div className="text-[11px] text-slate-500 mt-0.5">{item.subtext}</div>}
                </div>
              ))}
            </div>
          )
        }

        if (block.type === 'data_table' && block.columns.length > 0) {
          return (
            <div key={idx} className="rounded-lg border border-slate-200 bg-white overflow-hidden">
              {(block.title || block.total != null) && (
                <div className="px-3 py-1.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between text-xs text-slate-600">
                  <span className="font-medium text-slate-800">{block.title || '数据明细'}</span>
                  {block.total != null && <span>共 {block.total} 条</span>}
                </div>
              )}
              <div className="overflow-x-auto">
                <table className="min-w-full text-xs border-collapse">
                  <thead className="bg-slate-50/80 text-slate-600">
                    <tr>
                      {block.columns.map(col => (
                        <th
                          key={col.key}
                          className={`px-2.5 py-1.5 font-medium border-b border-slate-200 whitespace-nowrap ${col.align === 'right' ? 'text-right' : 'text-left'}`}
                        >
                          {col.label}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {block.rows.slice(0, 20).map((row, rIdx) => (
                      <tr key={rIdx} className="hover:bg-slate-50/60">
                        {block.columns.map(col => (
                          <td
                            key={col.key}
                            className={`px-2.5 py-1.5 text-slate-700 ${col.align === 'right' ? 'text-right tabular-nums' : 'text-left'}`}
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
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-slate-200 bg-white hover:bg-slate-50 text-xs font-medium text-slate-700 transition-colors"
                >
                  <ExternalLink className="w-3 h-3 text-slate-400" />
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
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-emerald-200 bg-emerald-50 hover:bg-emerald-100 text-xs font-medium text-emerald-800 transition-colors disabled:opacity-50"
                >
                  {downloadingUrl === item.url ? <Loader2 className="w-3 h-3 animate-spin" /> : <Download className="w-3 h-3" />}
                  <span>{item.label}</span>
                </button>
              ))}
            </div>
          )
        }

        if (block.type === 'citations' && block.items.length > 0) {
          return (
            <div key={idx} className="rounded-lg border border-slate-200 bg-slate-50/70 p-2.5 space-y-1.5">
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-slate-600">
                <BookOpen className="w-3.5 h-3.5 text-slate-500" />
                <span>参考知识库来源（{block.items.length}）</span>
              </div>
              {block.items.map((c, cIdx) => (
                <div key={cIdx} className="text-xs text-slate-600 pl-2 border-l-2 border-slate-300">
                  <div className="font-medium text-slate-800">
                    《{c.title}》{c.categoryPath ? <span className="text-slate-400 font-normal ml-1">[{c.categoryPath}]</span> : null}
                  </div>
                  {c.snippet && <div className="text-[11px] text-slate-500 mt-0.5 break-words">{c.snippet}</div>}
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
                  className={`flex items-start gap-2 rounded-lg border px-2.5 py-2 text-xs ${
                    a.severity === 'warning' || a.severity === 'error'
                      ? 'border-amber-200 bg-amber-50/80 text-amber-900'
                      : 'border-blue-200 bg-blue-50/60 text-blue-900'
                  }`}
                >
                  {a.severity === 'warning' || a.severity === 'error'
                    ? <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-600" />
                    : <Info className="w-3.5 h-3.5 shrink-0 mt-0.5 text-blue-600" />}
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
