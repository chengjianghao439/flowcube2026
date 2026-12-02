import type { ReactNode } from 'react'

function renderInline(text: string, onNavigate?: (path: string) => void): ReactNode[] {
  const parts: ReactNode[] = []
  const tokenRe = /(\[\[([^\]|]+)\|(\/[^\]]+)\]\]|\*\*([^*]+)\*\*|`([^`]+)`)/g
  let last = 0
  let match: RegExpExecArray | null
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > last) parts.push(text.slice(last, match.index))
    if (match[2] && match[3]) {
      const label = match[2]
      const route = match[3]
      parts.push(
        <button
          key={`link-${match.index}`}
          type="button"
          className="inline-flex items-center px-1.5 py-0.5 mx-0.5 rounded bg-blue-50 text-blue-700 hover:bg-blue-100 text-xs font-medium transition-colors"
          onClick={() => onNavigate?.(route)}
        >
          {label}
        </button>,
      )
    } else if (match[4]) {
      parts.push(<strong key={`b-${match.index}`} className="font-semibold text-slate-900">{match[4]}</strong>)
    } else if (match[5]) {
      parts.push(
        <code key={`c-${match.index}`} className="px-1 py-0.5 rounded bg-slate-100 text-slate-800 text-[12px] font-mono">
          {match[5]}
        </code>,
      )
    }
    last = match.index + match[0].length
  }
  if (last < text.length) parts.push(text.slice(last))
  return parts
}

function isTableSeparator(line: string): boolean {
  return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(line)
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  return trimmed.split('|').map(c => c.trim())
}

export default function MessageText({ text, onNavigate }: { text: string; onNavigate?: (path: string) => void }) {
  const raw = String(text || '')
  if (!raw.trim()) return null
  const lines = raw.split(/\r?\n/)
  const blocks: ReactNode[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) {
      i++
      continue
    }

    // Fenced code block
    if (line.trim().startsWith('```')) {
      const codeLines: string[] = []
      i++
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i])
        i++
      }
      if (i < lines.length) i++
      blocks.push(
        <pre key={`code-${i}`} className="my-2 p-2.5 rounded-lg bg-slate-900 text-slate-100 text-xs overflow-x-auto font-mono leading-relaxed">
          <code>{codeLines.join('\n')}</code>
        </pre>,
      )
      continue
    }

    // Markdown table
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(line)
      i += 2
      const rows: string[][] = []
      while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
        rows.push(splitTableRow(lines[i]))
        i++
      }
      blocks.push(
        <div key={`tbl-${i}`} className="my-2 overflow-x-auto rounded-lg border border-slate-200 bg-white">
          <table className="min-w-full text-xs border-collapse">
            <thead className="bg-slate-50 text-slate-600">
              <tr>
                {headers.map((h, idx) => (
                  <th key={idx} className="px-2.5 py-1.5 text-left font-medium border-b border-slate-200 whitespace-nowrap">
                    {renderInline(h, onNavigate)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {rows.map((r, rIdx) => (
                <tr key={rIdx} className="hover:bg-slate-50/70">
                  {headers.map((_, cIdx) => (
                    <td key={cIdx} className="px-2.5 py-1.5 text-slate-700 align-top">
                      {renderInline(r[cIdx] || '', onNavigate)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      )
      continue
    }

    // Headings
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(line.trim())
    if (headingMatch) {
      const level = headingMatch[1].length
      const cls = level <= 2 ? 'text-sm font-semibold text-slate-900 mt-3 mb-1' : 'text-[13px] font-semibold text-slate-800 mt-2.5 mb-1'
      blocks.push(<div key={`h-${i}`} className={cls}>{renderInline(headingMatch[2], onNavigate)}</div>)
      i++
      continue
    }

    // Blockquote
    if (line.trim().startsWith('>')) {
      const quoteLines: string[] = []
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''))
        i++
      }
      blocks.push(
        <blockquote key={`q-${i}`} className="my-2 pl-3 border-l-2 border-amber-400 text-xs text-slate-600 bg-amber-50/50 py-1.5 pr-2 rounded-r">
          {quoteLines.map((ql, idx) => <div key={idx}>{renderInline(ql, onNavigate)}</div>)}
        </blockquote>,
      )
      continue
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ''))
        i++
      }
      blocks.push(
        <ol key={`ol-${i}`} className="my-1.5 pl-5 list-decimal space-y-1 text-[13.5px] leading-relaxed text-slate-800">
          {items.map((it, idx) => <li key={idx}>{renderInline(it, onNavigate)}</li>)}
        </ol>,
      )
      continue
    }

    // Unordered list
    if (/^\s*[-*•]\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*•]\s+/, ''))
        i++
      }
      blocks.push(
        <ul key={`ul-${i}`} className="my-1.5 pl-5 list-disc space-y-1 text-[13.5px] leading-relaxed text-slate-800">
          {items.map((it, idx) => <li key={idx}>{renderInline(it, onNavigate)}</li>)}
        </ul>,
      )
      continue
    }

    // Paragraph
    const paraLines: string[] = []
    while (
      i < lines.length
      && lines[i].trim() !== ''
      && !lines[i].trim().startsWith('```')
      && !lines[i].trim().startsWith('>')
      && !/^(#{1,4})\s+/.test(lines[i].trim())
      && !/^\s*(\d+\.|[-*•])\s+/.test(lines[i])
      && !(lines[i].includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
    ) {
      paraLines.push(lines[i])
      i++
    }
    blocks.push(
      <p key={`p-${i}`} className="my-1.5 text-[13.5px] leading-relaxed text-slate-800 whitespace-pre-wrap break-words">
        {renderInline(paraLines.join('\n'), onNavigate)}
      </p>,
    )
  }

  return <div className="xiaoman-markdown">{blocks}</div>
}
