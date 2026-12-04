import { useId, useMemo, useRef, useState } from 'react'
import {
  Check,
  Download,
  FileSpreadsheet,
  FileText,
  Pencil,
  Search,
  Upload,
  X,
} from 'lucide-react'
import type {
  KnowledgeDocType,
  KnowledgeDocumentDetail,
  KnowledgeScopeType,
} from '@/api/knowledge'
import { downloadKnowledgeTemplateApi } from '@/api/knowledge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Textarea } from '@/components/ui/textarea'
import { EmptyState } from '@/components/shared/EmptyState'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { formatDisplayDateTime } from '@/lib/dateTime'
import { cn } from '@/lib/utils'
import {
  DOC_TYPE_LABELS,
  DOC_TYPE_TONE,
  type FlatCategoryOption,
} from './knowledgeMeta'

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

interface CategoryMultiPickerProps {
  categories: FlatCategoryOption[]
  selectedIds: number[]
  onToggle: (id: number) => void
  onClear: () => void
  label: string
  helper?: string
}

function CategoryMultiPicker({
  categories,
  selectedIds,
  onToggle,
  onClear,
  label,
  helper,
}: CategoryMultiPickerProps) {
  const labelId = useId()
  const [filter, setFilter] = useState('')
  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase()
    if (!q) return categories
    return categories.filter(c => c.fullPath.toLowerCase().includes(q))
  }, [categories, filter])

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Label id={labelId} className="fc-field-label">{label}</Label>
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span className="tabular-nums">已选 {selectedIds.length} 项</span>
          {selectedIds.length > 0 && (
            <button
              type="button"
              onClick={onClear}
              className="rounded-[5px] px-1.5 py-0.5 text-primary hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              清空
            </button>
          )}
        </div>
      </div>
      {helper && <p className="text-xs text-muted-foreground">{helper}</p>}

      <div role="group" aria-labelledby={labelId} className="rounded-[10px] border border-border bg-card">
        {categories.length > 8 && (
          <div className="border-b border-border px-2.5 py-2">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
              <Input
                value={filter}
                onChange={e => setFilter(e.target.value)}
                placeholder="筛选商品分类名称…"
                aria-label="筛选商品分类名称"
                className="h-8 pl-8 pr-8 text-xs"
              />
              {filter && (
                <button
                  type="button"
                  aria-label="清空分类筛选"
                  onClick={() => setFilter('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded-[5px] p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
        )}
        <div className="max-h-40 overflow-y-auto p-2.5">
          {filtered.length === 0 ? (
            <p className="py-4 text-center text-xs text-muted-foreground">
              {categories.length === 0 ? '暂无可选商品分类，请先在「商品分类」中维护。' : '未找到匹配的商品分类'}
            </p>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {filtered.map(c => {
                const checked = selectedIds.includes(c.id)
                return (
                  <button
                    key={c.id}
                    type="button"
                    aria-pressed={checked}
                    onClick={() => onToggle(c.id)}
                    className={cn(
                      'inline-flex items-center gap-1 rounded-[7px] border px-2.5 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      checked
                        ? 'border-primary/40 bg-accent font-medium text-primary'
                        : 'border-border bg-background text-foreground/80 hover:bg-muted/60 hover:text-foreground',
                    )}
                  >
                    {checked && <Check className="h-3 w-3 shrink-0" aria-hidden="true" />}
                    <span>{c.fullPath}</span>
                  </button>
                )
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

interface FileDropPickerProps {
  id?: string
  accept: string
  file: File | null
  onSelect: (file: File | null) => void
  hint: string
  emptyLabel: string
  icon?: 'upload' | 'sheet'
}

function FileDropPicker({
  id,
  accept,
  file,
  onSelect,
  hint,
  emptyLabel,
  icon = 'upload',
}: FileDropPickerProps) {
  const inputRef = useRef<HTMLInputElement>(null)
  const Icon = icon === 'sheet' ? FileSpreadsheet : Upload

  return (
    <div>
      <input
        id={id}
        ref={inputRef}
        type="file"
        accept={accept}
        className="sr-only"
        onChange={e => onSelect(e.target.files?.[0] || null)}
      />
      {file ? (
        <div className="flex items-center justify-between gap-3 rounded-[10px] border border-primary/25 bg-accent/50 px-3.5 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[8px] bg-card text-primary shadow-xs">
              <Icon className="h-4 w-4" aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <p className="break-words text-sm font-medium text-foreground">{file.name}</p>
              <p className="text-xs text-muted-foreground tabular-nums">{formatFileSize(file.size)}</p>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button type="button" variant="outline" size="sm" onClick={() => inputRef.current?.click()}>
              更换
            </Button>
            <button
              type="button"
              aria-label="移除已选文件"
              onClick={() => {
                onSelect(null)
                if (inputRef.current) inputRef.current.value = ''
              }}
              className="flex h-8 w-8 items-center justify-center rounded-[6px] text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          className="flex w-full flex-col items-center justify-center gap-1.5 rounded-[10px] border border-dashed border-border bg-muted/30 px-4 py-6 text-center transition-colors hover:border-primary/50 hover:bg-accent/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="flex h-10 w-10 items-center justify-center rounded-[10px] bg-card text-muted-foreground shadow-xs">
            <Icon className="h-5 w-5" aria-hidden="true" />
          </span>
          <span className="text-sm font-medium text-foreground">{emptyLabel}</span>
          <span className="text-xs text-muted-foreground">{hint}</span>
        </button>
      )}
    </div>
  )
}

export interface KnowledgeEditorDialogProps {
  mode: 'closed' | 'create' | 'edit'
  onClose: () => void
  title: string
  setTitle: (v: string) => void
  docType: KnowledgeDocType
  setDocType: (v: KnowledgeDocType) => void
  scopeType: KnowledgeScopeType
  setScopeType: (v: KnowledgeScopeType) => void
  categoryIds: number[]
  onToggleCategory: (id: number) => void
  onClearCategories: () => void
  tags: string
  setTags: (v: string) => void
  markdown: string
  setMarkdown: (v: string) => void
  flatCategories: FlatCategoryOption[]
  saving: boolean
  onSave: () => void
}

export function KnowledgeEditorDialog({
  mode,
  onClose,
  title,
  setTitle,
  docType,
  setDocType,
  scopeType,
  setScopeType,
  categoryIds,
  onToggleCategory,
  onClearCategories,
  tags,
  setTags,
  markdown,
  setMarkdown,
  flatCategories,
  saving,
  onSave,
}: KnowledgeEditorDialogProps) {
  const canSubmit =
    title.trim().length > 0 &&
    markdown.trim().length > 0 &&
    (scopeType === 'global' || categoryIds.length > 0)

  return (
    <Dialog open={mode !== 'closed'} onOpenChange={open => { if (!open && !saving) onClose() }}>
      <DialogContent className="fc-form-dialog max-w-2xl">
        <DialogHeader
          description="支持使用 Markdown 标题（# / ##）分节，系统会自动切分索引供小满精准检索。"
        >
          <DialogTitle>{mode === 'edit' ? '编辑知识文档' : '新建知识文档'}</DialogTitle>
        </DialogHeader>

        <div className="fc-form-dialog-body space-y-4">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="kb-editor-title" className="fc-field-label">知识标题 *</Label>
              <Input
                id="kb-editor-title"
                value={title}
                onChange={e => setTitle(e.target.value)}
                placeholder="如：百隆缓冲铰链通用选型与底座配型指南"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="kb-editor-doctype" className="fc-field-label">知识类型</Label>
              <Select value={docType} onValueChange={v => setDocType(v as KnowledgeDocType)}>
                <SelectTrigger id="kb-editor-doctype" aria-label="知识类型">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="product_knowledge">产品知识</SelectItem>
                  <SelectItem value="business_rule">业务规则</SelectItem>
                  <SelectItem value="sop">操作规范</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="kb-editor-scope" className="fc-field-label">适用范围</Label>
              <Select value={scopeType} onValueChange={v => setScopeType(v as KnowledgeScopeType)}>
                <SelectTrigger id="kb-editor-scope" aria-label="适用范围">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="category">按商品大/小分类挂接</SelectItem>
                  <SelectItem value="global">全局业务规则 / SOP</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          {scopeType === 'category' && (
            <CategoryMultiPicker
              categories={flatCategories}
              selectedIds={categoryIds}
              onToggle={onToggleCategory}
              onClear={onClearCategories}
              label="绑定商品分类 *"
              helper="可多选；挂在大分类将自动向下覆盖所有子分类及归属商品。"
            />
          )}

          <div className="space-y-1.5">
            <Label htmlFor="kb-editor-tags" className="fc-field-label">标签（逗号分隔，可选）</Label>
            <Input
              id="kb-editor-tags"
              value={tags}
              onChange={e => setTags(e.target.value)}
              placeholder="如：选型, 配型, 底座"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="kb-editor-body" className="fc-field-label">知识正文 *</Label>
            <Textarea
              id="kb-editor-body"
              value={markdown}
              onChange={e => setMarkdown(e.target.value)}
              rows={10}
              className="min-h-[220px] font-mono text-[13px] leading-6"
              placeholder={'# 适用门板与开合角度\n...\n\n# 常见底座配型规则\n...'}
            />
          </div>
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" disabled={saving} onClick={onClose}>取消</Button>
          <Button type="button" disabled={saving || !canSubmit} onClick={onSave}>
            {saving ? '保存中…' : '保存并建索引'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export interface KnowledgeUploadDialogProps {
  open: boolean
  onClose: () => void
  file: File | null
  setFile: (f: File | null) => void
  title: string
  setTitle: (v: string) => void
  docType: KnowledgeDocType
  setDocType: (v: KnowledgeDocType) => void
  scopeType: KnowledgeScopeType
  setScopeType: (v: KnowledgeScopeType) => void
  categoryIds: number[]
  onToggleCategory: (id: number) => void
  onClearCategories: () => void
  flatCategories: FlatCategoryOption[]
  uploading: boolean
  onUpload: () => void
}

export function KnowledgeUploadDialog({
  open,
  onClose,
  file,
  setFile,
  title,
  setTitle,
  docType,
  setDocType,
  scopeType,
  setScopeType,
  categoryIds,
  onToggleCategory,
  onClearCategories,
  flatCategories,
  uploading,
  onUpload,
}: KnowledgeUploadDialogProps) {
  const canSubmit = Boolean(file) && (scopeType === 'global' || categoryIds.length > 0)

  return (
    <Dialog open={open} onOpenChange={v => { if (!v && !uploading) onClose() }}>
      <DialogContent className="fc-form-dialog max-w-xl">
        <DialogHeader
          description="支持 PDF、Word（.docx）、Excel/CSV、Markdown 与纯文本，单文件最大 20MB。"
        >
          <DialogTitle>上传资料文件</DialogTitle>
        </DialogHeader>

        <div className="fc-form-dialog-body space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="kb-upload-file" className="fc-field-label">资料文件 *</Label>
            <FileDropPicker
              id="kb-upload-file"
              accept=".pdf,.docx,.xlsx,.xls,.csv,.md,.txt"
              file={file}
              onSelect={setFile}
              emptyLabel="点击选择要上传的资料文件"
              hint="支持 .pdf / .docx / .xlsx / .xls / .csv / .md / .txt，最大 20MB"
            />
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="kb-upload-title" className="fc-field-label">自定义标题（留空默认取文件名）</Label>
              <Input
                id="kb-upload-title"
                value={title}
                onChange={e => setTitle(e.target.value)}
                placeholder="选填，例如：2026 百隆铰链选型手册"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="kb-upload-doctype" className="fc-field-label">知识类型</Label>
              <Select value={docType} onValueChange={v => setDocType(v as KnowledgeDocType)}>
                <SelectTrigger id="kb-upload-doctype" aria-label="上传文档类型">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="product_knowledge">产品知识</SelectItem>
                  <SelectItem value="business_rule">业务规则</SelectItem>
                  <SelectItem value="sop">操作规范</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="kb-upload-scope" className="fc-field-label">适用范围</Label>
              <Select value={scopeType} onValueChange={v => setScopeType(v as KnowledgeScopeType)}>
                <SelectTrigger id="kb-upload-scope" aria-label="上传适用范围">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="category">按商品大/小分类挂接</SelectItem>
                  <SelectItem value="global">全局业务规则 / SOP</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          {scopeType === 'category' && (
            <CategoryMultiPicker
              categories={flatCategories}
              selectedIds={categoryIds}
              onToggle={onToggleCategory}
              onClear={onClearCategories}
              label="绑定商品分类 *"
            />
          )}
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" disabled={uploading} onClick={onClose}>取消</Button>
          <Button type="button" disabled={uploading || !canSubmit} onClick={onUpload}>
            {uploading ? '解析入库中…' : '上传并解析'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export interface KnowledgeImportDialogProps {
  open: boolean
  onClose: () => void
  file: File | null
  setFile: (f: File | null) => void
  result: { importedCount: number; errorCount: number; errors: { rowNo: number; message: string }[] } | null
  importing: boolean
  onImport: () => void
}

export function KnowledgeImportDialog({
  open,
  onClose,
  file,
  setFile,
  result,
  importing,
  onImport,
}: KnowledgeImportDialogProps) {
  return (
    <Dialog open={open} onOpenChange={v => { if (!v && !importing) onClose() }}>
      <DialogContent className="fc-form-dialog max-w-xl">
        <DialogHeader
          description="按现有商品大分类或小分类批量导入产品知识与规则，不另建第二套分类体系。"
        >
          <DialogTitle>按商品分类批量导入</DialogTitle>
        </DialogHeader>

        <div className="fc-form-dialog-body space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-[10px] border border-primary/20 bg-accent/60 px-4 py-3">
            <div className="min-w-0 flex-1 space-y-0.5">
              <p className="text-sm font-medium text-foreground">先下载标准模板</p>
              <p className="text-xs text-muted-foreground">
                模板附带「现有商品分类参考」工作表，直接按分类名称填入知识正文即可。
              </p>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="shrink-0 bg-card"
              onClick={() => void downloadKnowledgeTemplateApi()}
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              下载模板 (.xlsx)
            </Button>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="kb-import-file" className="fc-field-label">上传填好的表格文件 *</Label>
            <FileDropPicker
              id="kb-import-file"
              accept=".xlsx,.xls,.csv"
              file={file}
              onSelect={setFile}
              icon="sheet"
              emptyLabel="点击选择 Excel 或 CSV 文件"
              hint="支持 .xlsx / .xls / .csv 格式"
            />
          </div>

          {result && (
            <div role={result.errorCount > 0 ? 'alert' : 'status'} className="space-y-2 rounded-[10px] border border-border bg-muted/40 p-3.5">
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <span className="font-medium text-foreground">导入校验结果</span>
                <SoftStatusLabel label={`成功 ${result.importedCount} 条`} tone="success" />
                {result.errorCount > 0 && (
                  <SoftStatusLabel label={`失败 ${result.errorCount} 行`} tone="danger" />
                )}
              </div>
              {result.errors.length > 0 && (
                <ul className="max-h-36 list-disc space-y-1 overflow-y-auto pl-5 text-xs text-destructive-ink">
                  {result.errors.map((e, i) => (
                    <li key={i}>第 {e.rowNo} 行：{e.message}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" disabled={importing} onClick={onClose}>关闭</Button>
          <Button type="button" disabled={!file || importing} onClick={onImport}>
            {importing ? '导入校验中…' : '开始导入'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export interface KnowledgeDetailSheetProps {
  open: boolean
  onClose: () => void
  loading: boolean
  isError?: boolean
  error?: unknown
  onRetry?: () => void
  detail: KnowledgeDocumentDetail | undefined
  canManage: boolean
  onEdit?: (detail: KnowledgeDocumentDetail) => void
}

export function KnowledgeDetailSheet({
  open,
  onClose,
  loading,
  isError = false,
  error,
  onRetry,
  detail,
  canManage,
  onEdit,
}: KnowledgeDetailSheetProps) {
  const [viewMode, setViewMode] = useState<'chunks' | 'raw'>('chunks')

  return (
    <Sheet open={open} onOpenChange={v => { if (!v) onClose() }}>
      <SheetContent
        side="right"
        className="flex w-full flex-col gap-0 p-0 sm:max-w-2xl"
      >
        <SheetHeader className="shrink-0 space-y-2 border-b border-border px-6 py-4 pr-12 text-left">
          <div className="flex items-start justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2">
              <FileText className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
              <SheetTitle className="min-w-0 break-words text-base font-semibold leading-6 text-foreground">
                {detail?.title || '知识文档详情'}
              </SheetTitle>
            </div>
            {canManage && detail && onEdit && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 shrink-0"
                onClick={() => onEdit(detail)}
              >
                <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                编辑
              </Button>
            )}
          </div>

          {detail && (
            <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              <SoftStatusLabel label={DOC_TYPE_LABELS[detail.docType]} tone={DOC_TYPE_TONE[detail.docType]} />
              <SoftStatusLabel
                label={detail.isActive ? '已启用' : '已停用'}
                tone={detail.isActive ? 'success' : 'draft'}
              />
              {detail.scopeType === 'global' ? (
                <SoftStatusLabel label="全局通用" tone="active" />
              ) : (
                detail.categories.map(c => (
                  <span
                    key={c.categoryId}
                    className="inline-flex items-center rounded-[5px] bg-accent px-2 py-0.5 text-xs font-medium text-accent-foreground"
                  >
                    {c.fullPath}
                  </span>
                ))
              )}
              <span className="ml-auto tabular-nums">
                v{detail.version} · 更新于 {formatDisplayDateTime(detail.updatedAt)}
              </span>
            </div>
          )}
        </SheetHeader>

        <div className="flex min-h-0 flex-1 flex-col">
          {loading ? (
            <div className="space-y-3 p-6">
              <div className="h-4 w-1/3 motion-safe:animate-pulse rounded-[6px] bg-muted" />
              <div className="h-24 motion-safe:animate-pulse rounded-[10px] bg-muted/70" />
              <div className="h-24 motion-safe:animate-pulse rounded-[10px] bg-muted/70" />
            </div>
          ) : isError ? (
            <div className="p-6" role="alert">
              <QueryErrorState compact title="文档详情加载失败" error={error} onRetry={() => onRetry?.()} />
            </div>
          ) : !detail ? (
            <div className="p-6">
              <EmptyState variant="no-data" title="未读取到文档内容" description="请关闭后重新尝试打开。" />
            </div>
          ) : (
            <>
              <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border bg-muted/30 px-6 py-2.5">
                <div className="fc-segmented-control inline-flex w-fit">
                  <button
                    type="button"
                    aria-pressed={viewMode === 'chunks'}
                    data-state={viewMode === 'chunks' ? 'on' : 'off'}
                    onClick={() => setViewMode('chunks')}
                    className="fc-segmented-option focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    索引分块 ({detail.chunks.length})
                  </button>
                  <button
                    type="button"
                    aria-pressed={viewMode === 'raw'}
                    data-state={viewMode === 'raw' ? 'on' : 'off'}
                    onClick={() => setViewMode('raw')}
                    className="fc-segmented-option focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    完整正文
                  </button>
                </div>
                <span className="text-xs text-muted-foreground">
                  来源：{detail.sourceFilename || '在线编辑'}
                  {detail.updatedByName ? ` · ${detail.updatedByName}` : ''}
                </span>
              </div>

              <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
                {detail.tags.length > 0 && (
                  <div className="mb-4 flex flex-wrap items-center gap-1.5">
                    <span className="text-xs text-muted-foreground">标签：</span>
                    {detail.tags.map(tag => (
                      <span
                        key={tag}
                        className="rounded-[6px] border border-border bg-muted/50 px-2 py-0.5 text-xs text-foreground/80"
                      >
                        {tag}
                      </span>
                    ))}
                  </div>
                )}

                {viewMode === 'chunks' ? (
                  detail.chunks.length === 0 ? (
                    <EmptyState
                      variant="no-data"
                      compact
                      title="暂无索引分块"
                      description={detail.parseError || '文档未切分出有效文本段落。'}
                    />
                  ) : (
                    <div className="space-y-3">
                      {detail.chunks.map(chunk => (
                        <article
                          key={chunk.id}
                          className="rounded-[10px] border border-border bg-card p-4"
                        >
                          <div className="mb-2 flex items-center justify-between gap-2">
                            <h3 className="text-[13px] font-semibold text-foreground">
                              <span className="mr-1.5 font-mono text-xs text-muted-foreground">
                                #{chunk.chunkIndex + 1}
                              </span>
                              {chunk.heading || '未命名段落'}
                            </h3>
                            <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                              {chunk.tokenCount} tokens
                            </span>
                          </div>
                          <p className="max-w-[72ch] whitespace-pre-wrap text-[13px] leading-6 text-foreground/85">
                            {chunk.content}
                          </p>
                        </article>
                      ))}
                    </div>
                  )
                ) : (
                  <div className="rounded-[10px] border border-border bg-muted/25 p-4">
                    <pre className="max-w-[72ch] whitespace-pre-wrap break-words font-sans text-[13px] leading-6 text-foreground/90">
                      {detail.rawMarkdown || '（无正文内容）'}
                    </pre>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </SheetContent>
    </Sheet>
  )
}
