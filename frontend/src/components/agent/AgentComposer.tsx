import { useEffect, useState, type ChangeEvent, type ClipboardEvent, type DragEvent, type RefObject } from 'react'
import { ArrowUp, FileSpreadsheet, Loader2, Square, X } from 'lucide-react'

import type { formatImportedTableBlock } from './tableImport'

export type AttachedTableInfo = ReturnType<typeof formatImportedTableBlock> & {
  name: string
  sheets?: string[]
  sheetIndex?: number
  chooseSheet?: (index: number) => void
}

interface AgentComposerProps {
  input: string
  onInputChange: (value: string) => void
  onSubmit: () => void
  onStop: () => void
  onPaste: (e: ClipboardEvent<HTMLTextAreaElement>) => void
  onFileChange: (e: ChangeEvent<HTMLInputElement>) => void
  onFileDrop?: (file: File) => void
  streaming: boolean
  importingTable?: boolean
  lastUserPrompt: string
  attachedTable: AttachedTableInfo | null
  onClearAttachedTable: () => void
  inputRef: RefObject<HTMLTextAreaElement>
  fileInputRef: RefObject<HTMLInputElement>
}

export default function AgentComposer({
  input,
  onInputChange,
  onSubmit,
  onStop,
  onPaste,
  onFileChange,
  onFileDrop,
  streaming,
  importingTable = false,
  lastUserPrompt,
  attachedTable,
  onClearAttachedTable,
  inputRef,
  fileInputRef,
}: AgentComposerProps) {
  const [dragActive, setDragActive] = useState(false)

  // 随内容自然撑高（最高约 7 行），清空后立即回到紧凑单行高度
  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.style.height = 'auto'
    const nextHeight = Math.min(el.scrollHeight, 176)
    if (nextHeight > 0) {
      el.style.height = `${Math.max(44, nextHeight)}px`
    }
  }, [input, inputRef])

  const canSend = Boolean(input.trim() || attachedTable) && !importingTable && !attachedTable?.issues.length

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!onFileDrop || streaming || importingTable) return
    if (Array.from(e.dataTransfer.types).includes('Files')) {
      e.preventDefault()
      setDragActive(true)
    }
  }

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setDragActive(false)
    }
  }

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    setDragActive(false)
    if (!onFileDrop || streaming || importingTable) return
    const file = e.dataTransfer.files?.[0]
    if (!file) return
    e.preventDefault()
    onFileDrop(file)
  }

  return (
    <div className="px-4 sm:px-8 pb-5 pt-3 bg-gradient-to-t from-background via-background/95 to-transparent shrink-0">
      <div className="max-w-3xl mx-auto">
        <div
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          className={[
            'rounded-2xl border bg-card',
            dragActive
              ? 'border-dashed border-primary ring-4 ring-primary/15'
              : 'border-border/80 hover:border-border',
            'shadow-[0_2px_14px_-4px_rgb(var(--shadow-ink)/8%),0_1px_2px_rgb(var(--shadow-ink)/4%)]',
            'dark:shadow-[0_6px_24px_-6px_rgb(var(--shadow-ink)/50%)]',
            'transition-[border-color,box-shadow] duration-150 motion-reduce:transition-none',
            'focus-within:border-primary/55 focus-within:shadow-[0_6px_24px_-6px_hsl(var(--primary)/0.18),0_0_0_3px_hsl(var(--primary)/0.12)]',
          ].join(' ')}
        >
          {attachedTable && (
            <div className="px-3.5 pt-3 pb-0.5">
              <div className="inline-flex flex-wrap items-center gap-2 rounded-lg border border-primary/20 bg-primary/[0.06] dark:bg-primary/15 px-2.5 py-1.5 text-xs text-accent-foreground">
                <FileSpreadsheet className="w-3.5 h-3.5 text-primary shrink-0" aria-hidden="true" />
                <span className="font-medium break-words max-w-[220px]">{attachedTable.name}</span>
                <span className="text-muted-foreground tabular-nums">
                  原表 {attachedTable.rowCount} 行 × {attachedTable.sourceCols} 列 · 已读 {attachedTable.readRows} 行 × {attachedTable.colCount} 列
                  {attachedTable.truncated ? '（有截断）' : ''}
                </span>
                <button
                  type="button"
                  onClick={onClearAttachedTable}
                  className="p-0.5 rounded-md hover:bg-primary/15 text-muted-foreground hover:text-foreground transition-colors motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  title="移除导入表格"
                  aria-label="移除导入表格"
                >
                  <X className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              </div>
              <div className="mt-2 max-h-40 overflow-auto space-y-1 text-xs leading-5 text-muted-foreground">
                {attachedTable.sheets && attachedTable.sheets.length > 1 && <label>工作表
                  <select className="ml-2 rounded-md border bg-card" value={attachedTable.sheetIndex} disabled={importingTable}
                    onChange={e => attachedTable.chooseSheet?.(Number(e.target.value))}>
                    {attachedTable.sheets.map((s,i) => <option key={i} value={i}>{s}</option>)}
                  </select></label>}
                <p>{attachedTable.mapping}{attachedTable.pendingRows > 0 && ' · 另有 ' + attachedTable.pendingRows + ' 行未读'}</p>
                {attachedTable.issues.length > 0 && <p role="alert" className="font-medium text-warning-ink">
                  仅可预览，请修正后导入 · {attachedTable.issues.join('，')}
                </p>}
                <details><summary className="cursor-pointer text-foreground">核对 {attachedTable.preview.length} 行明细 {attachedTable.total && ' · 所读合计 ' + attachedTable.total}</summary>
                  {attachedTable.preview.map(row => <div key={row[0]}>第 {row[0]} 行 · {row.slice(1).join(' · ')}</div>)}
                </details>
              </div>
            </div>
          )}

          <textarea
            ref={inputRef}
            rows={1}
            aria-label="描述你的业务目标"
            value={input}
            onChange={e => onInputChange(e.target.value)}
            onPaste={onPaste}
            onKeyDown={e => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault()
                onSubmit()
              } else if (e.key === 'ArrowUp' && !input.trim() && lastUserPrompt) {
                e.preventDefault()
                onInputChange(lastUserPrompt)
              }
            }}
            placeholder="输入问题，或粘贴表格核对明细"
            className="fc-composite-input block w-full resize-none border-0 bg-transparent px-4 pt-3.5 pb-1.5 text-sm leading-relaxed text-foreground placeholder:text-muted-foreground/85 focus:outline-none min-h-[44px] max-h-44 overflow-y-auto"
          />

          <div className="flex items-center justify-between gap-2 px-3 pb-2.5 pt-1">
            <div className="flex items-center gap-1.5 min-w-0">
              <input
                ref={fileInputRef}
                type="file"
                accept=".xlsx,.csv,.tsv,.txt,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv,text/tab-separated-values,text/plain"
                className="hidden"
                onChange={onFileChange}
              />
              <button
                type="button"
                disabled={streaming || importingTable}
                onClick={() => fileInputRef.current?.click()}
                title="导入 Excel (.xlsx) 或 CSV 表格（也可直接拖入或复制粘贴）"
                aria-label="导入表格文件"
                className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-muted-foreground hover:bg-muted/80 hover:text-foreground disabled:opacity-40 transition-colors motion-reduce:transition-none shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {importingTable ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <FileSpreadsheet className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                <span>{importingTable ? '正在解析…' : '导入表格'}</span>
              </button>
            </div>

            <div className="flex items-center gap-3 shrink-0">
              <span className="hidden sm:inline-flex items-center gap-1.5 text-xs text-muted-foreground select-none">
                <span>Enter 发送</span>
                <span aria-hidden="true">·</span>
                <span>Shift+Enter 换行</span>
                {!input.trim() && lastUserPrompt && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>↑ 回填上句</span>
                  </>
                )}
              </span>

              {streaming ? (
                <button
                  type="button"
                  onClick={onStop}
                  title="停止生成"
                  aria-label="停止生成"
                  className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-destructive text-destructive-foreground shadow-sm hover:bg-destructive/90 active:scale-95 transition-all motion-reduce:transition-none shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <Square className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
                </button>
              ) : (
                <button
                  type="button"
                  disabled={!canSend}
                  onClick={onSubmit}
                  title="发送"
                  aria-label="发送消息"
                  className={[
                    'inline-flex h-8 w-8 items-center justify-center rounded-full shrink-0',
                    'transition-all duration-150 motion-reduce:transition-none',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    canSend
                      ? 'bg-primary text-primary-foreground shadow-sm hover:bg-primary/90 active:scale-95'
                      : 'bg-muted/90 text-muted-foreground/60 cursor-not-allowed',
                  ].join(' ')}
                >
                  <ArrowUp className="w-4 h-4" aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
