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
          className="inline-flex items-center px-1.5 py-0.5 mx-0.5 rounded bg-accent text-accent-foreground hover:opacity-85 text-xs font-medium transition-opacity focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => onNavigate?.(route)}
        >
          {label}
        </button>,
      )
    } else if (match[4]) {
      parts.push(<strong key={`b-${match.index}`} className="font-semibold text-foreground">{match[4]}</strong>)
    } else if (match[5]) {
      parts.push(
        <code key={`c-${match.index}`} className="px-1 py-0.5 rounded bg-muted text-foreground text-[12px] font-mono">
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
        <pre key={`code-${i}`} className="my-2 p-2.5 rounded-lg border border-border bg-muted text-foreground text-xs overflow-x-auto font-mono leading-relaxed">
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
        <div key={`tbl-${i}`} className="my-2 overflow-x-auto rounded-lg border border-border bg-card">
          <table className="fc-report-table fc-table-compact min-w-full text-xs border-collapse">
            <thead>
              <tr>
                {headers.map((h, idx) => (
                  <th key={idx} scope="col" className="px-2.5 py-1.5 text-left font-medium whitespace-nowrap">
                    {renderInline(h, onNavigate)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border/60">
              {rows.map((r, rIdx) => (
                <tr key={rIdx}>
                  {headers.map((_, cIdx) => (
                    <td key={cIdx} className="px-2.5 py-1.5 text-foreground/90 align-top">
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
      const cls = level <= 2 ? 'text-sm font-semibold text-foreground mt-3 mb-1' : 'text-[13px] font-semibold text-foreground mt-2.5 mb-1'
      const headingNode = level <= 2
        ? <h3 key={`h-${i}`} className={cls}>{renderInline(headingMatch[2], onNavigate)}</h3>
        : <h4 key={`h-${i}`} className={cls}>{renderInline(headingMatch[2], onNavigate)}</h4>
      blocks.push(headingNode)
      i++
      continue
    }

    // Blockquote（中性语义块，不再误用告警黄）
    if (line.trim().startsWith('>')) {
      const quoteLines: string[] = []
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''))
        i++
      }
      blocks.push(
        <blockquote key={`q-${i}`} className="my-2 rounded-md border border-border bg-muted/45 px-3 py-1.5 text-xs text-muted-foreground">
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
        <ol key={`ol-${i}`} className="my-1.5 pl-5 list-decimal space-y-1 text-[13.5px] leading-relaxed text-foreground/90">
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
        <ul key={`ul-${i}`} className="my-1.5 pl-5 list-disc space-y-1 text-[13.5px] leading-relaxed text-foreground/90">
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
      <p key={`p-${i}`} className="my-1.5 text-[13.5px] leading-relaxed text-foreground/90 whitespace-pre-wrap break-words">
        {renderInline(paraLines.join('\n'), onNavigate)}
      </p>,
    )
  }

  return <div className="xiaoman-markdown">{blocks}</div>
}
