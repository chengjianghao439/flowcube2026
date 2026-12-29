import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Activity,
  BookOpen,
  ChevronDown,
  ChevronRight,
  FileText,
  Folder,
  Globe,
  ClipboardCheck,
  Search,
  Sparkles,
  Tag,
  X,
} from 'lucide-react'
import { QueryChips } from '@/components/shared/QueryChips'
import { getCategoryTreeApi } from '@/api/categories'
import {
  createKnowledgeMarkdownApi,
  deleteKnowledgeDocApi,
  getKnowledgeDocDetailApi,
  importKnowledgeByCategoriesApi,
  listKnowledgeDocsApi,
  toggleKnowledgeDocStatusApi,
  updateKnowledgeDocApi,
  uploadKnowledgeFileApi,
  type KnowledgeDocType,
  type KnowledgeDocument,
  type KnowledgeDocumentDetail,
  type KnowledgeScopeType,
} from '@/api/knowledge'
import { listFeedbackQueueApi } from '@/api/assistant'
import type { Category } from '@/types/categories'
import PageHeader from '@/components/shared/PageHeader'
import { ContentTabs } from '@/components/shared/ContentTabs'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import { EmptyState } from '@/components/shared/EmptyState'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { ReportTable } from '@/components/shared/ReportTable'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import TableActionsMenu, { type TableActionItem } from '@/components/shared/TableActionsMenu'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { toast } from '@/lib/toast'
import { formatDisplayDateTime } from '@/lib/dateTime'
import { cn } from '@/lib/utils'
import {
  KnowledgeDetailSheet,
  KnowledgeEditorDialog,
  KnowledgeImportDialog,
  KnowledgeUploadDialog,
} from './KnowledgeDialogs'
import { KnowledgeAliasesPanel } from './KnowledgeAliasesPanel'
import { KnowledgeSandboxPanel } from './KnowledgeSandboxPanel'
import { KnowledgeExperiencesPanel } from './KnowledgeExperiencesPanel'
import { AgentAuditLogsPanel } from './AgentAuditLogsPanel'
import {
  DOC_TYPE_LABELS,
  DOC_TYPE_TONE,
  type FlatCategoryOption,
} from './knowledgeMeta'

function flattenCategoryTree(nodes: Category[], prefix = ''): FlatCategoryOption[] {
  const out: FlatCategoryOption[] = []
  for (const node of nodes) {
    if (node.status === 0) continue
    const fullPath = prefix ? `${prefix} / ${node.name}` : node.name
    out.push({ id: node.id, name: node.name, level: node.level, fullPath })
    if (node.children?.length) {
      out.push(...flattenCategoryTree(node.children, fullPath))
    }
  }
  return out
}

function filterCategoryTree(nodes: Category[], q: string): Category[] {
  if (!q) return nodes.filter(n => n.status !== 0)
  const lower = q.toLowerCase()
  const out: Category[] = []
  for (const node of nodes) {
    if (node.status === 0) continue
    const children = node.children?.length ? filterCategoryTree(node.children, q) : []
    if (node.name.toLowerCase().includes(lower) || children.length > 0) {
      out.push({ ...node, children })
    }
  }
  return out
}

type NavFilter =
  | { kind: 'all' }
  | { kind: 'global' }
  | { kind: 'category'; categoryId: number; label: string; fullPath: string }

type ActiveTab = 'docs' | 'aliases' | 'sandbox' | 'experiences' | 'observability'

type PendingDelete = { id: number; label: string } | null

export default function KnowledgePage() {
  const qc = useQueryClient()
  const { can } = usePermission()
  const canManage = can(PERMISSIONS.KNOWLEDGE_MANAGE)

  const [nav, setNav] = useState<NavFilter>({ kind: 'all' })
  const [activeTab, setActiveTab] = useState<ActiveTab>('docs')
  const [showCategories, setShowCategories] = useState(false)
  const [categoryKeyword, setCategoryKeyword] = useState('')
  const [collapsedIds, setCollapsedIds] = useState<Set<number>>(() => new Set())
  const [keyword, setKeyword] = useState('')
  const [docTypeFilter, setDocTypeFilter] = useState<KnowledgeDocType | ''>('')
  const [page, setPage] = useState(1)
  const DOCS_PAGE_SIZE = 50

  useEffect(() => {
    setPage(1)
  }, [nav, docTypeFilter, keyword])

  // 新建/编辑弹窗状态
  const [editorMode, setEditorMode] = useState<'closed' | 'create' | 'edit'>('closed')
  const [editingId, setEditingId] = useState<number | null>(null)
  const [formTitle, setFormTitle] = useState('')
  const [formDocType, setFormDocType] = useState<KnowledgeDocType>('product_knowledge')
  const [formScopeType, setFormScopeType] = useState<KnowledgeScopeType>('category')
  const [formCategoryIds, setFormCategoryIds] = useState<number[]>([])
  const [formTags, setFormTags] = useState('')
  const [formMarkdown, setFormMarkdown] = useState('')

  // 上传文件弹窗状态
  const [uploadOpen, setUploadOpen] = useState(false)
  const [uploadFile, setUploadFile] = useState<File | null>(null)
  const [uploadTitle, setUploadTitle] = useState('')
  const [uploadDocType, setUploadDocType] = useState<KnowledgeDocType>('product_knowledge')
  const [uploadScopeType, setUploadScopeType] = useState<KnowledgeScopeType>('category')
  const [uploadCategoryIds, setUploadCategoryIds] = useState<number[]>([])

  // 按分类导入弹窗状态
  const [importOpen, setImportOpen] = useState(false)
  const [importFile, setImportFile] = useState<File | null>(null)
  const [importResult, setImportResult] = useState<{
    importedCount: number
    errorCount: number
    errors: { rowNo: number; message: string }[]
  } | null>(null)

  // 详情抽屉与删除确认状态
  const [detailId, setDetailId] = useState<number | null>(null)
  const [pendingDelete, setPendingDelete] = useState<PendingDelete>(null)

  const categoryTreeQuery = useQuery({
    queryKey: ['knowledge', 'category-tree'],
    queryFn: () => getCategoryTreeApi(),
  })

  const flatCategories = useMemo(
    () => flattenCategoryTree(categoryTreeQuery.data ?? []),
    [categoryTreeQuery.data],
  )

  const categoryPathMap = useMemo(
    () => new Map(flatCategories.map(c => [c.id, c.fullPath])),
    [flatCategories],
  )

  const filteredCategoryTree = useMemo(
    () => filterCategoryTree(categoryTreeQuery.data ?? [], categoryKeyword.trim()),
    [categoryTreeQuery.data, categoryKeyword],
  )

  const docsQuery = useQuery({
    queryKey: ['knowledge', 'docs', nav, docTypeFilter, keyword, page],
    queryFn: () =>
      listKnowledgeDocsApi({
        docType: docTypeFilter,
        scopeType: nav.kind === 'global' ? 'global' : '',
        categoryId: nav.kind === 'category' ? nav.categoryId : null,
        includeInherited: true,
        keyword: keyword.trim() || undefined,
        page,
        pageSize: DOCS_PAGE_SIZE,
      }),
    enabled: activeTab === 'docs',
  })

  const detailQuery = useQuery({
    queryKey: ['knowledge', 'detail', detailId],
    queryFn: () => getKnowledgeDocDetailApi(detailId!),
    enabled: detailId != null,
  })

  const feedbackQueueQuery = useQuery({
    queryKey: ['knowledge', 'feedback-queue'],
    queryFn: () => listFeedbackQueueApi({ status: 'pending', rating: 'down', limit: 50 }),
    enabled: canManage,
  })

  const invalidateDocs = () => {
    void qc.invalidateQueries({ queryKey: ['knowledge', 'docs'] })
    void qc.invalidateQueries({ queryKey: ['knowledge', 'detail'] })
  }

  const saveDocMutation = useMutation({
    mutationFn: async () => {
      const tags = formTags.split(/[,，、;；]+/).map(s => s.trim()).filter(Boolean)
      const payload = {
        title: formTitle.trim(),
        docType: formDocType,
        scopeType: formScopeType,
        categoryIds: formScopeType === 'category' ? formCategoryIds : [],
        rawMarkdown: formMarkdown,
        tags,
      }
      if (editorMode === 'edit' && editingId != null) {
        return updateKnowledgeDocApi(editingId, payload)
      }
      return createKnowledgeMarkdownApi(payload)
    },
    onSuccess: () => {
      toast.success(editorMode === 'edit' ? '知识文档已更新' : '知识文档已创建')
      setEditorMode('closed')
      setEditingId(null)
      invalidateDocs()
    },
    onError: (err: Error) => toast.error(err.message || '保存失败'),
  })

  const uploadMutation = useMutation({
    mutationFn: () => {
      if (!uploadFile) throw new Error('请选择文件')
      return uploadKnowledgeFileApi({
        file: uploadFile,
        title: uploadTitle.trim() || undefined,
        docType: uploadDocType,
        scopeType: uploadScopeType,
        categoryIds: uploadScopeType === 'category' ? uploadCategoryIds : [],
      })
    },
    onSuccess: res => {
      if (res.parseStatus === 'failed') {
        toast.error(res.parseError || '文件已保存，但未能提取出文字内容')
      } else {
        toast.success(`上传成功，已切分 ${res.chunkCount} 段知识`)
      }
      setUploadOpen(false)
      setUploadFile(null)
      setUploadTitle('')
      invalidateDocs()
    },
    onError: (err: Error) => toast.error(err.message || '上传失败'),
  })

  const importMutation = useMutation({
    mutationFn: () => {
      if (!importFile) throw new Error('请选择 Excel 或 CSV 文件')
      return importKnowledgeByCategoriesApi(importFile)
    },
    onSuccess: res => {
      setImportResult(res)
      if (res.importedCount > 0) {
        toast.success(`成功按分类导入 ${res.importedCount} 条知识`)
        invalidateDocs()
      } else {
        toast.error('未导入任何有效数据，请查看逐行提示')
      }
    },
    onError: (err: Error) => toast.error(err.message || '批量导入失败'),
  })

  const toggleStatusMutation = useMutation({
    mutationFn: ({ id, isActive }: { id: number; isActive: boolean }) => toggleKnowledgeDocStatusApi(id, isActive),
    onSuccess: () => invalidateDocs(),
    onError: (err: Error) => toast.error(err.message || '切换状态失败'),
  })

  const deleteDocMutation = useMutation({
    mutationFn: (id: number) => deleteKnowledgeDocApi(id),
    onSuccess: (_res, deletedId) => {
      toast.success('已删除知识文档')
      setPendingDelete(null)
      if (detailId === deletedId) setDetailId(null)
      invalidateDocs()
    },
    onError: (err: Error) => toast.error(err.message || '删除失败'),
  })

  function openCreateEditor() {
    setEditorMode('create')
    setEditingId(null)
    setFormTitle('')
    setFormDocType(nav.kind === 'global' ? 'business_rule' : 'product_knowledge')
    setFormScopeType(nav.kind === 'global' ? 'global' : 'category')
    setFormCategoryIds(nav.kind === 'category' ? [nav.categoryId] : [])
    setFormTags('')
    setFormMarkdown('')
  }

  function hydrateEditorFromDetail(detail: KnowledgeDocumentDetail) {
    setDetailId(null)
    setEditorMode('edit')
    setEditingId(detail.id)
    setFormTitle(detail.title)
    setFormDocType(detail.docType)
    setFormScopeType(detail.scopeType)
    setFormCategoryIds(detail.categories.map(c => c.categoryId))
    setFormTags(detail.tags.join(', '))
    setFormMarkdown(detail.rawMarkdown)
  }

  async function openEditEditor(doc: KnowledgeDocument) {
    try {
      const detail = await getKnowledgeDocDetailApi(doc.id)
      hydrateEditorFromDetail(detail)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '读取文档详情失败')
    }
  }

  function toggleCategorySelection(list: number[], id: number, setter: (next: number[]) => void) {
    setter(list.includes(id) ? list.filter(x => x !== id) : [...list, id])
  }

  function toggleNodeExpanded(id: number) {
    setCollapsedIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function handleConfirmDelete() {
    if (!pendingDelete) return
    deleteDocMutation.mutate(pendingDelete.id)
  }

  const deleteBusy = deleteDocMutation.isPending

  function renderTreeNodes(nodes: Category[], depth = 0) {
    const searching = categoryKeyword.trim().length > 0
    return nodes
      .filter(n => n.status !== 0)
      .map(node => {
        const active = nav.kind === 'category' && nav.categoryId === node.id
        const activeChildren = (node.children ?? []).filter(c => c.status !== 0)
        const hasChildren = activeChildren.length > 0
        const expanded = searching || !collapsedIds.has(node.id)
        const fullPath = categoryPathMap.get(node.id) || node.name

        return (
          <div key={node.id}>
            <div
              className={cn(
                'group flex items-center rounded-[8px] transition-colors',
                active
                  ? 'bg-accent text-accent-foreground'
                  : 'text-foreground/80 hover:bg-muted/70 hover:text-foreground',
              )}
              style={{ paddingLeft: `${6 + depth * 14}px` }}
            >
              {hasChildren ? (
                <button
                  type="button"
                  aria-label={expanded ? `收起 ${node.name}` : `展开 ${node.name}`}
                  aria-expanded={expanded}
                  onClick={() => toggleNodeExpanded(node.id)}
                  className="flex h-6 w-5 shrink-0 items-center justify-center rounded-[5px] text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {expanded ? <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" /> : <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />}
                </button>
              ) : (
                <span className="w-5 shrink-0" aria-hidden="true" />
              )}

              <button
                type="button"
                aria-current={active ? 'true' : undefined}
                onClick={() => setNav({ kind: 'category', categoryId: node.id, label: node.name, fullPath })}
                className="flex min-w-0 flex-1 items-center gap-1.5 rounded-[6px] py-1.5 pr-2 text-left text-[13px] leading-5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Folder
                  className={cn(
                    'h-3.5 w-3.5 shrink-0',
                    active ? 'text-accent-foreground' : 'text-muted-foreground',
                  )}
                  aria-hidden="true"
                />
                <span className={cn('min-w-0 break-words', active && 'font-medium')}>{node.name}</span>
                {node.level === 1 && (
                  <span className="ml-auto shrink-0 text-xs text-muted-foreground">大类</span>
                )}
              </button>
            </div>

            {hasChildren && expanded ? renderTreeNodes(activeChildren, depth + 1) : null}
          </div>
        )
      })
  }

  const docs = docsQuery.data?.list ?? []
  const totalDocs = docsQuery.data?.total ?? docs.length
  const totalPages = Math.max(1, Math.ceil(totalDocs / DOCS_PAGE_SIZE))
  const pendingFeedbackCount = (feedbackQueueQuery.data ?? []).length
  const hasDocFilters = Boolean(keyword.trim() || docTypeFilter)

  const scopeBadgeText =
    nav.kind === 'all'
      ? null
      : nav.kind === 'global'
        ? '范围：公司业务规则 / 通用 SOP'
        : `分类：${nav.fullPath}`

  const docsTabContent = (
    <div className="space-y-4">
      <div className="fc-filter-bar">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-muted-foreground tabular-nums">
            {docsQuery.isLoading ? '正在加载…' : `共 ${totalDocs} 篇文档`}
          </span>
          {scopeBadgeText && (
            <QueryChips
              inline
              chips={[{
                key: 'scope',
                text: scopeBadgeText,
                onClear: () => setNav({ kind: 'all' }),
                clearAriaLabel: '重置为全部知识资料',
              }]}
            />
          )}
        </div>

        <div className="fc-filter-bar-filters">
          <Select
            value={docTypeFilter || '__all__'}
            onValueChange={v => setDocTypeFilter(v === '__all__' ? '' : (v as KnowledgeDocType))}
          >
            <SelectTrigger aria-label="按知识类型筛选" className="h-9 w-36">
              <SelectValue placeholder="全部类型" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__all__">全部类型</SelectItem>
              <SelectItem value="product_knowledge">产品知识</SelectItem>
              <SelectItem value="business_rule">业务规则</SelectItem>
              <SelectItem value="sop">操作规范</SelectItem>
            </SelectContent>
          </Select>

          <div className="relative w-60 max-w-full">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
            <Input
              value={keyword}
              onChange={e => setKeyword(e.target.value)}
              placeholder="搜索标题或正文关键词…"
              aria-label="搜索知识文档"
              className="h-9 pl-8 pr-8"
            />
            {keyword && (
              <button
                type="button"
                aria-label="清空关键词"
                onClick={() => setKeyword('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded-[5px] p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      </div>

      {docsQuery.isError ? (
        <QueryErrorState
          error={docsQuery.error}
          onRetry={() => void docsQuery.refetch()}
          title="知识文档读取失败"
        />
      ) : docsQuery.isLoading ? (
        <div className="space-y-2 rounded-[10px] border border-border p-4">
          {Array.from({ length: 5 }).map((_, i) => (
            <div key={i} className="h-11 motion-safe:animate-pulse rounded-[8px] bg-muted/60" />
          ))}
        </div>
      ) : docs.length === 0 ? (
        <div className="rounded-[10px] border border-border bg-card">
          <EmptyState
            variant={hasDocFilters ? 'no-result' : 'no-data'}
            title={hasDocFilters ? '未找到匹配的知识文档' : '当前范围内暂无知识文档'}
            description={
              hasDocFilters
                ? '可调整知识类型或更换搜索关键词后重试。'
                : '支持通过在线新建、上传文件或按商品分类批量导入来沉淀产品与业务资料。'
            }
            action={
              hasDocFilters ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setKeyword('')
                    setDocTypeFilter('')
                  }}
                >
                  清除筛选
                </Button>
              ) : undefined
            }
          />
        </div>
      ) : (
        <div className="desktop-table overflow-x-auto rounded-[10px] border border-border bg-card">
          <ReportTable className="w-full min-w-[780px] border-collapse text-left">
            <thead>
              <tr>
                <th>知识标题</th>
                <th className="w-24">类型</th>
                <th className="min-w-[200px]">关联分类 / 范围</th>
                <th className="w-36">来源与索引</th>
                <th className="w-24">状态</th>
                <th className="w-36">更新时间</th>
                <th className="w-28 text-right">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/60">
              {docs.map(doc => {
                const rowItems: TableActionItem[] = canManage
                  ? [
                      {
                        label: '编辑',
                        afterMenuClose: true,
                        onClick: () => void openEditEditor(doc),
                      },
                      {
                        label: doc.isActive ? '停用' : '启用',
                        disabled: toggleStatusMutation.isPending || (!doc.isActive && doc.parseStatus !== 'ready'),
                        onClick: () => toggleStatusMutation.mutate({ id: doc.id, isActive: !doc.isActive }),
                      },
                      {
                        label: '删除',
                        destructive: true,
                        separatorBefore: true,
                        afterMenuClose: true,
                        onClick: () => setPendingDelete({ id: doc.id, label: doc.title }),
                      },
                    ]
                  : []
                return (
                <tr key={doc.id} className="transition-colors hover:bg-muted/35">
                  <td className="max-w-[280px]">
                    <button
                      type="button"
                      onClick={() => setDetailId(doc.id)}
                      className="rounded-[4px] text-left font-medium text-foreground transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {doc.title}
                    </button>
                    {doc.summary && (
                      <p className="mt-0.5 break-words text-xs text-muted-foreground">{doc.summary}</p>
                    )}
                    {doc.tags.length > 0 && (
                      <div className="mt-1 flex flex-wrap gap-1">
                        {doc.tags.slice(0, 3).map(tag => (
                          <span
                            key={tag}
                            className="rounded-[5px] bg-muted px-1.5 py-0.5 text-xs text-muted-foreground"
                          >
                            {tag}
                          </span>
                        ))}
                      </div>
                    )}
                  </td>

                  <td className="whitespace-nowrap">
                    <SoftStatusLabel
                      label={DOC_TYPE_LABELS[doc.docType]}
                      tone={DOC_TYPE_TONE[doc.docType]}
                    />
                  </td>

                  <td>
                    {doc.scopeType === 'global' ? (
                      <SoftStatusLabel label="全局通用" tone="active" />
                    ) : (
                      <div className="flex flex-wrap gap-1">
                        {doc.categories.map(c => (
                          <span
                            key={c.categoryId}
                            className="inline-flex items-center whitespace-nowrap rounded-[5px] bg-accent px-1.5 py-0.5 text-xs font-medium text-accent-foreground"
                          >
                            {c.fullPath}
                          </span>
                        ))}
                        {doc.inherited && (
                          <SoftStatusLabel label="继承自上级" tone="warning" />
                        )}
                      </div>
                    )}
                  </td>

                  <td>
                    <div className="break-words text-[13px] text-foreground/85" title={doc.sourceFilename || '在线编辑'}>
                      {doc.sourceFilename || '在线编辑'}
                    </div>
                    <div className="mt-0.5 text-xs tabular-nums text-muted-foreground">
                      {doc.parseStatus === 'failed' ? (
                        <span className="text-destructive-ink" title={doc.parseError || undefined}>
                          解析失败
                        </span>
                      ) : (
                        `${doc.chunkCount ?? 0} 段 · v${doc.version}`
                      )}
                    </div>
                  </td>

                  <td className="whitespace-nowrap">
                    <SoftStatusLabel
                      label={doc.isActive ? '已启用' : '已停用'}
                      tone={doc.isActive ? 'success' : 'draft'}
                    />
                  </td>

                  <td className="whitespace-nowrap text-xs tabular-nums text-muted-foreground">
                    {formatDisplayDateTime(doc.updatedAt)}
                  </td>

                  <td className="whitespace-nowrap text-right">
                    <div className="inline-flex justify-end">
                      <TableActionsMenu
                        primaryLabel="查看"
                        rowLabel={doc.title}
                        onPrimaryClick={() => setDetailId(doc.id)}
                        items={rowItems}
                      />
                    </div>
                  </td>
                </tr>
                )
              })}
            </tbody>
          </ReportTable>
          {totalPages > 1 && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/20 px-4 py-2.5 text-xs text-muted-foreground">
              <span>第 {page} / {totalPages} 页 · 共 {totalDocs.toLocaleString()} 篇文档</span>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 px-2.5 text-xs"
                  disabled={page <= 1 || docsQuery.isFetching}
                  onClick={() => setPage(p => Math.max(1, p - 1))}
                >
                  上一页
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 px-2.5 text-xs"
                  disabled={page >= totalPages || docsQuery.isFetching}
                  onClick={() => setPage(p => Math.min(totalPages, p + 1))}
                >
                  下一页
                </Button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )

  const selectedCategoryId = nav.kind === 'category' ? nav.categoryId : null

  const tabs = [
    { value: 'docs' as const, label: '知识文档', Icon: FileText, content: docsTabContent },
    {
      value: 'aliases' as const,
      label: '行业简称映射',
      Icon: Tag,
      content: (
        <KnowledgeAliasesPanel
          enabled={activeTab === 'aliases'}
          canManage={canManage}
          selectedCategoryId={selectedCategoryId}
          flatCategories={flatCategories}
        />
      ),
    },
    {
      value: 'sandbox' as const,
      label: '检索测试沙盒',
      Icon: Sparkles,
      content: (
        <KnowledgeSandboxPanel
          enabled={activeTab === 'sandbox'}
          selectedCategoryId={selectedCategoryId}
          onOpenDetail={setDetailId}
        />
      ),
    },
    {
      value: 'experiences' as const,
      label: pendingFeedbackCount > 0 ? `经验与反馈审核 (${pendingFeedbackCount})` : '经验与反馈审核',
      Icon: ClipboardCheck,
      hidden: !canManage,
      content: <KnowledgeExperiencesPanel enabled={activeTab === 'experiences'} canManage={canManage} />,
    },
    {
      value: 'observability' as const,
      label: '小满运行观测',
      Icon: Activity,
      hidden: !canManage,
      content: <AgentAuditLogsPanel enabled={activeTab === 'observability' && canManage} />,
    },
  ]

  return (
    <div className="desktop-management-page space-y-5">
      <PageHeader
        title="知识库"
        description="管理商品资料和行业简称。分类知识自动覆盖子分类及所属商品。"
        actions={
          canManage ? (
            <>
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setImportResult(null)
                  setImportFile(null)
                  setImportOpen(true)
                }}
              >
                按分类导入
              </Button>
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setUploadFile(null)
                  setUploadTitle('')
                  setUploadDocType(nav.kind === 'global' ? 'business_rule' : 'product_knowledge')
                  setUploadScopeType(nav.kind === 'global' ? 'global' : 'category')
                  setUploadCategoryIds(nav.kind === 'category' ? [nav.categoryId] : [])
                  setUploadOpen(true)
                }}
              >
                上传资料
              </Button>
              <Button type="button" onClick={openCreateEditor}>
                新建知识
              </Button>
            </>
          ) : undefined
        }
      />

      {/* 主从分栏工作台：沿用 ERP 标准 desktop-split-workbench 材质与层级 */}
      <div className="desktop-split-workbench min-h-[calc(100vh-210px)] max-lg:!grid-cols-1">
        {/* 左栏：范围快捷入口 + 可搜索的商品分类树 */}
        <button type="button" className="flex w-full items-center justify-between gap-2 border-b px-4 py-3 text-left text-sm lg:hidden"
          disabled={categoryTreeQuery.isError} aria-expanded={showCategories || categoryTreeQuery.isError} onClick={() => setShowCategories(open => !open)}>
          <span className="min-w-0 break-words">{scopeBadgeText ?? '全部知识资料'}</span>
          <span className="shrink-0 text-primary">{categoryTreeQuery.isError ? '分类加载失败' : showCategories ? '收起分类' : '筛选分类'}</span>
        </button>
        <aside className={`desktop-split-sidebar flex flex-col max-lg:!border-r-0 max-lg:border-b ${showCategories || categoryTreeQuery.isError ? '' : 'max-lg:!hidden'}`}>
          <div className="desktop-split-search">
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
              <Input
                value={categoryKeyword}
                onChange={e => setCategoryKeyword(e.target.value)}
                placeholder="筛选商品分类…"
                aria-label="筛选商品分类"
                className="h-9 pl-8 pr-8"
              />
              {categoryKeyword && (
                <button
                  type="button"
                  aria-label="清空分类搜索"
                  onClick={() => setCategoryKeyword('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded-[5px] p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              )}
            </div>

            <div className="space-y-0.5">
              <button
                type="button"
                aria-current={nav.kind === 'all' ? 'true' : undefined}
                onClick={() => setNav({ kind: 'all' })}
                className={cn(
                  'flex w-full items-center gap-2 rounded-[8px] px-2.5 py-2 text-left text-[13px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  nav.kind === 'all'
                    ? 'bg-accent font-medium text-accent-foreground'
                    : 'text-foreground/80 hover:bg-muted/70 hover:text-foreground',
                )}
              >
                <BookOpen className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="min-w-0 break-words">全部知识资料</span>
              </button>
              <button
                type="button"
                aria-current={nav.kind === 'global' ? 'true' : undefined}
                onClick={() => setNav({ kind: 'global' })}
                className={cn(
                  'flex w-full items-center gap-2 rounded-[8px] px-2.5 py-2 text-left text-[13px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  nav.kind === 'global'
                    ? 'bg-accent font-medium text-accent-foreground'
                    : 'text-foreground/80 hover:bg-muted/70 hover:text-foreground',
                )}
              >
                <Globe className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="min-w-0 break-words">公司业务规则 / 通用 SOP</span>
              </button>
            </div>
          </div>

          <div className="flex min-h-0 flex-1 flex-col p-3">
            <div className="mb-1.5 flex items-center justify-between px-2">
              <span className="text-xs font-medium text-muted-foreground">商品分类</span>
              {flatCategories.length > 0 && (
                <span className="text-xs tabular-nums text-muted-foreground">{flatCategories.length}</span>
              )}
            </div>

            <div className="desktop-split-list flex-1 space-y-0.5 pr-0.5">
              {categoryTreeQuery.isLoading ? (
                <div className="space-y-1.5 px-2 py-1">
                  {Array.from({ length: 6 }).map((_, i) => (
                    <div key={i} className="h-7 motion-safe:animate-pulse rounded-[6px] bg-muted/70" />
                  ))}
                </div>
              ) : categoryTreeQuery.isError ? (
                <div className="px-2 py-2" role="alert">
                  <QueryErrorState
                    compact
                    title="分类树加载失败"
                    error={categoryTreeQuery.error}
                    onRetry={() => void categoryTreeQuery.refetch()}
                  />
                </div>
              ) : filteredCategoryTree.length === 0 ? (
                <p className="px-2 py-3 text-xs text-muted-foreground">
                  {categoryKeyword.trim()
                    ? '未找到匹配的商品分类。'
                    : '暂无商品分类，请先在「商品分类」中维护。'}
                </p>
              ) : (
                renderTreeNodes(filteredCategoryTree)
              )}
            </div>
          </div>
        </aside>

        {/* 右栏：统一 ERP 下划线页签与内容工作区 */}
        <section className="desktop-split-content min-w-0">
          <ContentTabs
            value={activeTab}
            onValueChange={setActiveTab}
            tabs={tabs}
            label="知识库功能视图"
            variant="underline"
            className="space-y-4"
          />
        </section>
      </div>

      {/* 标准 ERP 表单弹窗与详情抽屉 */}
      <KnowledgeEditorDialog
        mode={editorMode}
        onClose={() => setEditorMode('closed')}
        title={formTitle}
        setTitle={setFormTitle}
        docType={formDocType}
        setDocType={setFormDocType}
        scopeType={formScopeType}
        setScopeType={setFormScopeType}
        categoryIds={formCategoryIds}
        onToggleCategory={id => toggleCategorySelection(formCategoryIds, id, setFormCategoryIds)}
        onClearCategories={() => setFormCategoryIds([])}
        tags={formTags}
        setTags={setFormTags}
        markdown={formMarkdown}
        setMarkdown={setFormMarkdown}
        flatCategories={flatCategories}
        saving={saveDocMutation.isPending}
        onSave={() => saveDocMutation.mutate()}
      />

      <KnowledgeUploadDialog
        open={uploadOpen}
        onClose={() => setUploadOpen(false)}
        file={uploadFile}
        setFile={setUploadFile}
        title={uploadTitle}
        setTitle={setUploadTitle}
        docType={uploadDocType}
        setDocType={setUploadDocType}
        scopeType={uploadScopeType}
        setScopeType={setUploadScopeType}
        categoryIds={uploadCategoryIds}
        onToggleCategory={id => toggleCategorySelection(uploadCategoryIds, id, setUploadCategoryIds)}
        onClearCategories={() => setUploadCategoryIds([])}
        flatCategories={flatCategories}
        uploading={uploadMutation.isPending}
        onUpload={() => uploadMutation.mutate()}
      />

      <KnowledgeImportDialog
        open={importOpen}
        onClose={() => setImportOpen(false)}
        file={importFile}
        setFile={setImportFile}
        result={importResult}
        importing={importMutation.isPending}
        onImport={() => importMutation.mutate()}
      />

      <KnowledgeDetailSheet
        open={detailId != null}
        onClose={() => setDetailId(null)}
        loading={detailQuery.isLoading}
        isError={detailQuery.isError}
        error={detailQuery.error}
        onRetry={() => void detailQuery.refetch()}
        detail={detailQuery.data}
        canManage={canManage}
        onEdit={hydrateEditorFromDetail}
      />

      <ConfirmDialog
        open={pendingDelete != null}
        title="删除知识文档"
        description={
          pendingDelete
            ? `确定删除「${pendingDelete.label}」吗？删除后将同时移除检索索引，且无法恢复。`
            : ''
        }
        confirmText="确认删除"
        variant="destructive"
        loading={deleteBusy}
        onConfirm={handleConfirmDelete}
        onCancel={() => { if (!deleteBusy) setPendingDelete(null) }}
      />
    </div>
  )
}
