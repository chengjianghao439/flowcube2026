import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Activity,
  BookOpen,
  ChevronDown,
  ChevronRight,
  FileSpreadsheet,
  FileText,
  Folder,
  Globe,
  ClipboardCheck,
  Plus,
  Search,
  Sparkles,
  Tag,
  Upload,
  X,
} from 'lucide-react'
import { QueryChips } from '@/components/shared/QueryChips'
import { getCategoryTreeApi } from '@/api/categories'
import {
  createKnowledgeAliasApi,
  createKnowledgeMarkdownApi,
  deleteKnowledgeAliasApi,
  deleteKnowledgeDocApi,
  getKnowledgeDocDetailApi,
  importKnowledgeByCategoriesApi,
  listKnowledgeAliasesApi,
  listKnowledgeDocsApi,
  searchKnowledgeApi,
  toggleKnowledgeDocStatusApi,
  updateKnowledgeDocApi,
  uploadKnowledgeFileApi,
  type KnowledgeDocType,
  type KnowledgeDocument,
  type KnowledgeDocumentDetail,
  type KnowledgeScopeType,
} from '@/api/knowledge'
import {
  createGlobalExperienceApi,
  deleteExperienceApi,
  listExperiencesApi,
  listFeedbackQueueApi,
  reviewFeedbackApi,
  toggleExperienceStatusApi,
} from '@/api/assistant'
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
import { Label } from '@/components/ui/label'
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

type PendingDelete =
  | { kind: 'doc'; id: number; label: string }
  | { kind: 'alias'; id: number; label: string }
  | { kind: 'experience'; id: number; label: string }
  | null

const SANDBOX_EXAMPLES = [
  '百隆 110 度直弯铰链配什么底座？',
  '三节滑轨常见承重与长度规格',
  '客户退货换货与月结对账规则',
]

export default function KnowledgePage() {
  const qc = useQueryClient()
  const { can } = usePermission()
  const canManage = can(PERMISSIONS.KNOWLEDGE_MANAGE)

  const [nav, setNav] = useState<NavFilter>({ kind: 'all' })
  const [activeTab, setActiveTab] = useState<ActiveTab>('docs')
  const [categoryKeyword, setCategoryKeyword] = useState('')
  const [collapsedIds, setCollapsedIds] = useState<Set<number>>(() => new Set())
  const [keyword, setKeyword] = useState('')
  const [docTypeFilter, setDocTypeFilter] = useState<KnowledgeDocType | ''>('')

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

  // 别名表单
  const [aliasTerm, setAliasTerm] = useState('')
  const [canonicalTerm, setCanonicalTerm] = useState('')
  const [aliasCategoryId, setAliasCategoryId] = useState<string>('__all__')
  const [aliasNotes, setAliasNotes] = useState('')

  // 沙盒检索
  const [sandboxQuery, setSandboxQuery] = useState('')
  const [submittedQuery, setSubmittedQuery] = useState('')

  // 全局经验新增表单
  const [newExpKeywords, setNewExpKeywords] = useState('')
  const [newExpLesson, setNewExpLesson] = useState('')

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
    queryKey: ['knowledge', 'docs', nav, docTypeFilter, keyword],
    queryFn: () =>
      listKnowledgeDocsApi({
        docType: docTypeFilter,
        scopeType: nav.kind === 'global' ? 'global' : '',
        categoryId: nav.kind === 'category' ? nav.categoryId : null,
        includeInherited: true,
        keyword: keyword.trim() || undefined,
        pageSize: 50,
      }),
    enabled: activeTab === 'docs',
  })

  const detailQuery = useQuery({
    queryKey: ['knowledge', 'detail', detailId],
    queryFn: () => getKnowledgeDocDetailApi(detailId!),
    enabled: detailId != null,
  })

  const aliasesQuery = useQuery({
    queryKey: ['knowledge', 'aliases', nav],
    queryFn: () =>
      listKnowledgeAliasesApi({
        categoryId: nav.kind === 'category' ? nav.categoryId : null,
      }),
    enabled: activeTab === 'aliases',
  })

  const sandboxSearchQuery = useQuery({
    queryKey: ['knowledge', 'sandbox', submittedQuery, nav],
    queryFn: () =>
      searchKnowledgeApi({
        q: submittedQuery,
        categoryId: nav.kind === 'category' ? nav.categoryId : null,
        limit: 8,
      }),
    enabled: activeTab === 'sandbox' && submittedQuery.trim().length > 0,
  })

  const feedbackQueueQuery = useQuery({
    queryKey: ['knowledge', 'feedback-queue'],
    queryFn: () => listFeedbackQueueApi({ status: 'pending', rating: 'down', limit: 50 }),
    enabled: canManage,
  })

  const globalExperiencesQuery = useQuery({
    queryKey: ['knowledge', 'global-experiences'],
    queryFn: async () => (await listExperiencesApi()).filter(r => r.scope === 'global'),
    enabled: activeTab === 'experiences' && canManage,
  })

  const invalidateDocs = () => {
    void qc.invalidateQueries({ queryKey: ['knowledge', 'docs'] })
    void qc.invalidateQueries({ queryKey: ['knowledge', 'detail'] })
  }

  const reviewFeedbackMutation = useMutation({
    mutationFn: ({ id, action, lessonContent }: { id: number; action: 'adopt_global' | 'dismiss'; lessonContent?: string }) =>
      reviewFeedbackApi(id, { action, lessonContent }),
    onSuccess: () => {
      toast.success('审核已生效')
      void qc.invalidateQueries({ queryKey: ['knowledge', 'feedback-queue'] })
      void qc.invalidateQueries({ queryKey: ['knowledge', 'global-experiences'] })
    },
    onError: (err: Error) => toast.error(err.message || '审核失败'),
  })

  const createGlobalExpMutation = useMutation({
    mutationFn: () => createGlobalExperienceApi({ triggerKeywords: newExpKeywords.trim(), lessonContent: newExpLesson.trim() }),
    onSuccess: () => {
      toast.success('已新增全员生效的经验规则')
      setNewExpKeywords('')
      setNewExpLesson('')
      void qc.invalidateQueries({ queryKey: ['knowledge', 'global-experiences'] })
    },
    onError: (err: Error) => toast.error(err.message || '新增失败'),
  })

  const toggleExpMutation = useMutation({
    mutationFn: ({ id, status }: { id: number; status: 'active' | 'disabled' }) => toggleExperienceStatusApi(id, status),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['knowledge', 'global-experiences'] }),
    onError: (err: Error) => toast.error(err.message || '操作失败'),
  })

  const deleteExpMutation = useMutation({
    mutationFn: (id: number) => deleteExperienceApi(id),
    onSuccess: () => {
      toast.success('已删除经验规则')
      setPendingDelete(null)
      void qc.invalidateQueries({ queryKey: ['knowledge', 'global-experiences'] })
    },
    onError: (err: Error) => toast.error(err.message || '删除失败'),
  })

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

  const createAliasMutation = useMutation({
    mutationFn: () =>
      createKnowledgeAliasApi({
        aliasTerm: aliasTerm.trim(),
        canonicalTerm: canonicalTerm.trim(),
        categoryId: aliasCategoryId && aliasCategoryId !== '__all__' ? Number(aliasCategoryId) : null,
        notes: aliasNotes.trim(),
      }),
    onSuccess: () => {
      toast.success('已添加行业简称映射')
      setAliasTerm('')
      setCanonicalTerm('')
      setAliasNotes('')
      void qc.invalidateQueries({ queryKey: ['knowledge', 'aliases'] })
    },
    onError: (err: Error) => toast.error(err.message || '添加失败'),
  })

  const deleteAliasMutation = useMutation({
    mutationFn: (id: number) => deleteKnowledgeAliasApi(id),
    onSuccess: () => {
      toast.success('已删除别名映射')
      setPendingDelete(null)
      void qc.invalidateQueries({ queryKey: ['knowledge', 'aliases'] })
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
    if (pendingDelete.kind === 'doc') deleteDocMutation.mutate(pendingDelete.id)
    else if (pendingDelete.kind === 'alias') deleteAliasMutation.mutate(pendingDelete.id)
    else deleteExpMutation.mutate(pendingDelete.id)
  }

  const deleteBusy =
    deleteDocMutation.isPending || deleteAliasMutation.isPending || deleteExpMutation.isPending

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
                  ? 'bg-accent text-primary'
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
                    active ? 'text-primary' : 'text-muted-foreground',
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
              ) : canManage ? (
                <Button type="button" size="sm" onClick={openCreateEditor}>
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  新建知识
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
                        disabled: toggleStatusMutation.isPending,
                        onClick: () => toggleStatusMutation.mutate({ id: doc.id, isActive: !doc.isActive }),
                      },
                      {
                        label: '删除',
                        destructive: true,
                        separatorBefore: true,
                        afterMenuClose: true,
                        onClick: () => setPendingDelete({ kind: 'doc', id: doc.id, label: doc.title }),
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
        </div>
      )}
    </div>
  )

  const aliasesTabContent = (
    <div className="space-y-4">
      {canManage && (
        <form
          onSubmit={e => {
            e.preventDefault()
            if (!aliasTerm.trim() || !canonicalTerm.trim() || createAliasMutation.isPending) return
            createAliasMutation.mutate()
          }}
          className="grid grid-cols-1 items-end gap-3 rounded-[10px] border border-border bg-muted/35 p-4 md:grid-cols-2 xl:grid-cols-[1fr_1.2fr_1fr_1fr_auto]"
        >
          <div className="space-y-1.5">
            <Label htmlFor="kb-alias-term" className="fc-field-label">行业简称 / 口语 *</Label>
            <Input
              id="kb-alias-term"
              placeholder="如：百隆快装直弯"
              value={aliasTerm}
              onChange={e => setAliasTerm(e.target.value)}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="kb-alias-canonical" className="fc-field-label">标准术语 / 系列 *</Label>
            <Input
              id="kb-alias-canonical"
              placeholder="如：Blum CLIP top 110°全盖"
              value={canonicalTerm}
              onChange={e => setCanonicalTerm(e.target.value)}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="kb-alias-category" className="fc-field-label">关联分类（可选）</Label>
            <Select value={aliasCategoryId} onValueChange={setAliasCategoryId}>
              <SelectTrigger id="kb-alias-category" aria-label="简称映射关联分类">
                <SelectValue placeholder="不限分类（全局）" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__all__">不限分类（全局）</SelectItem>
                {flatCategories.map(c => (
                  <SelectItem key={c.id} value={String(c.id)}>{c.fullPath}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="kb-alias-notes" className="fc-field-label">说明（可选）</Label>
            <Input
              id="kb-alias-notes"
              placeholder="补充适用说明"
              value={aliasNotes}
              onChange={e => setAliasNotes(e.target.value)}
            />
          </div>

          <Button
            type="submit"
            disabled={!aliasTerm.trim() || !canonicalTerm.trim() || createAliasMutation.isPending}
            className="h-9"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            {createAliasMutation.isPending ? '新增中…' : '新增映射'}
          </Button>
        </form>
      )}

      {aliasesQuery.isError ? (
        <QueryErrorState
          error={aliasesQuery.error}
          onRetry={() => void aliasesQuery.refetch()}
          title="行业简称映射读取失败"
        />
      ) : aliasesQuery.isLoading ? (
        <div className="space-y-2 rounded-[10px] border border-border p-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="h-10 motion-safe:animate-pulse rounded-[8px] bg-muted/60" />
          ))}
        </div>
      ) : (aliasesQuery.data ?? []).length === 0 ? (
        <div className="rounded-[10px] border border-border bg-card">
          <EmptyState
            variant="no-data"
            title="暂无行业简称映射"
            description="配置员工日常口语与标准产品术语的对应关系，可显著提升小满检索命中率。"
          />
        </div>
      ) : (
        <div className="desktop-table overflow-x-auto rounded-[10px] border border-border bg-card">
          <ReportTable className="w-full min-w-[640px] border-collapse text-left">
            <thead>
              <tr>
                <th>行业简称 / 口语</th>
                <th>标准术语 / 系列</th>
                <th>关联分类</th>
                <th>说明</th>
                {canManage && <th className="w-24 text-right">操作</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-border/60">
              {(aliasesQuery.data ?? []).map(row => (
                <tr key={row.id} className="transition-colors hover:bg-muted/35">
                  <td className="font-medium text-foreground">{row.aliasTerm}</td>
                  <td className="text-foreground/85">{row.canonicalTerm}</td>
                  <td>
                    {row.categoryPath ? (
                      <span className="inline-flex items-center whitespace-nowrap rounded-[5px] bg-accent px-1.5 py-0.5 text-xs font-medium text-accent-foreground">
                        {row.categoryPath}
                      </span>
                    ) : (
                      <SoftStatusLabel label="全局" tone="draft" />
                    )}
                  </td>
                  <td className="text-muted-foreground">{row.notes || '—'}</td>
                  {canManage && (
                    <td className="whitespace-nowrap text-right">
                      <div className="inline-flex justify-end">
                        <TableActionsMenu
                          primaryLabel="删除"
                          primaryVariant="destructive"
                          rowLabel={row.aliasTerm}
                          onPrimaryClick={() =>
                            setPendingDelete({
                              kind: 'alias',
                              id: row.id,
                              label: `${row.aliasTerm} → ${row.canonicalTerm}`,
                            })
                          }
                          items={[]}
                        />
                      </div>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </ReportTable>
        </div>
      )}
    </div>
  )

  const sandboxTabContent = (
    <div className="space-y-4">
      <form
        className="flex flex-wrap items-center gap-2 rounded-[10px] border border-border bg-muted/35 p-3.5"
        onSubmit={e => {
          e.preventDefault()
          if (sandboxQuery.trim()) setSubmittedQuery(sandboxQuery.trim())
        }}
      >
        <div className="relative min-w-[240px] flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
          <Input
            value={sandboxQuery}
            onChange={e => setSandboxQuery(e.target.value)}
            placeholder="输入员工口语提问，检验知识切片与商品资料的联动命中效果…"
            aria-label="知识库检索测试输入"
            className="h-9 pl-9 pr-8"
          />
          {sandboxQuery && (
            <button
              type="button"
              aria-label="清空测试问题"
              onClick={() => setSandboxQuery('')}
              className="absolute right-2 top-1/2 -translate-y-1/2 rounded-[5px] p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
        </div>
        <Button type="submit" disabled={!sandboxQuery.trim() || sandboxSearchQuery.isFetching} className="h-9">
          <Search className="h-3.5 w-3.5" aria-hidden="true" />
          {sandboxSearchQuery.isFetching ? '检索中…' : '测试检索'}
        </Button>
      </form>

      {!submittedQuery ? (
        <div className="rounded-[10px] border border-border bg-card p-6">
          <div className="mx-auto max-w-xl space-y-3 text-center">
            <p className="text-sm font-medium text-foreground">模拟小满在对话中的知识检索</p>
            <p className="text-xs leading-5 text-muted-foreground">
              输入业务问题后，系统会展示自动识别到的商品分类、命中的知识分块及关联商品档案；若在左侧选中了某个分类，检索会优先限定在该分类范围。
            </p>
            <div className="flex flex-wrap justify-center gap-2 pt-1">
              {SANDBOX_EXAMPLES.map(example => (
                <button
                  key={example}
                  type="button"
                  onClick={() => {
                    setSandboxQuery(example)
                    setSubmittedQuery(example)
                  }}
                  className="rounded-[8px] border border-border bg-muted/40 px-3 py-1.5 text-xs text-foreground/80 transition-colors hover:border-primary/40 hover:bg-accent hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {example}
                </button>
              ))}
            </div>
          </div>
        </div>
      ) : sandboxSearchQuery.isError ? (
        <QueryErrorState
          error={sandboxSearchQuery.error}
          onRetry={() => void sandboxSearchQuery.refetch()}
          title="知识检索测试失败"
        />
      ) : sandboxSearchQuery.isLoading ? (
        <div className="space-y-3">
          {Array.from({ length: 3 }).map((_, i) => (
            <div key={i} className="h-24 motion-safe:animate-pulse rounded-[10px] border border-border bg-muted/50" />
          ))}
        </div>
      ) : sandboxSearchQuery.data ? (
        <div className="space-y-4">
          {sandboxSearchQuery.data.matchedCategories.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 rounded-[10px] border border-primary/20 bg-accent/60 px-4 py-2.5 text-xs text-foreground">
              <span className="font-medium text-primary">自动命中商品分类（含大类继承）：</span>
              {sandboxSearchQuery.data.matchedCategories.map(cat => (
                <span key={cat} className="rounded-[5px] bg-card px-2 py-0.5 font-medium text-foreground shadow-xs">
                  {cat}
                </span>
              ))}
            </div>
          )}

          {sandboxSearchQuery.data.hits.length === 0 ? (
            <div className="rounded-[10px] border border-border bg-card">
              <EmptyState
                variant="no-result"
                title="未命中知识片段"
                description="可补充对应分类的产品资料，或在「行业简称映射」中登记口语别名后重测。"
              />
            </div>
          ) : (
            <div className="space-y-3">
              {sandboxSearchQuery.data.hits.map(hit => (
                <article
                  key={hit.chunkId}
                  className="rounded-[10px] border border-border bg-card p-4 transition-colors hover:border-primary/30"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => setDetailId(hit.documentId)}
                      className="rounded-[4px] text-left text-sm font-semibold text-foreground hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {hit.title}
                      {hit.heading ? <span className="font-normal text-muted-foreground"> · {hit.heading}</span> : null}
                    </button>
                    <div className="flex items-center gap-1.5">
                      <SoftStatusLabel label={DOC_TYPE_LABELS[hit.docType]} tone={DOC_TYPE_TONE[hit.docType]} />
                      <SoftStatusLabel label={`相关度 ${hit.score}`} tone="active" />
                    </div>
                  </div>
                  {hit.categories.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1">
                      {hit.categories.map(c => (
                        <span
                          key={c.categoryId}
                          className="rounded-[5px] bg-accent px-1.5 py-0.5 text-xs font-medium text-accent-foreground"
                        >
                          {c.fullPath}
                        </span>
                      ))}
                    </div>
                  )}
                  <p className="mt-2.5 max-w-[75ch] whitespace-pre-wrap text-[13px] leading-6 text-foreground/85">
                    {hit.snippet}
                  </p>
                </article>
              ))}
            </div>
          )}

          {sandboxSearchQuery.data.relatedProducts.length > 0 && (
            <div className="rounded-[10px] border border-border bg-card p-4">
              <div className="mb-2.5 flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-foreground">联动现有商品资料</h2>
                <span className="text-xs text-muted-foreground">直接读取商品档案，不另建第二套商品库</span>
              </div>
              <div className="flex flex-wrap gap-2">
                {sandboxSearchQuery.data.relatedProducts.map(p => (
                  <span
                    key={p.productId}
                    className="rounded-[7px] border border-border bg-muted/40 px-2.5 py-1 text-xs text-foreground"
                  >
                    <span className="font-mono text-muted-foreground">{p.code}</span>
                    <span className="mx-1 text-border">·</span>
                    <span className="font-medium">{p.name}</span>
                    {p.spec ? <span className="text-muted-foreground">（{p.spec}）</span> : null}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      ) : null}
    </div>
  )

  const experiencesTabContent = canManage ? (
    <div className="space-y-6">
      {/* 待审核纠错反馈 */}
      <section className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold text-foreground">待审核纠错反馈</h2>
            <SoftStatusLabel
              label={`${pendingFeedbackCount} 条待处理`}
              tone={pendingFeedbackCount > 0 ? 'warning' : 'draft'}
            />
          </div>
          <span className="text-xs text-muted-foreground">采纳后立即沉淀为全员生效的小满经验</span>
        </div>

        {feedbackQueueQuery.isError ? (
          <QueryErrorState
            error={feedbackQueueQuery.error}
            onRetry={() => void feedbackQueueQuery.refetch()}
            title="反馈队列读取失败"
            compact
          />
        ) : feedbackQueueQuery.isLoading ? (
          <div className="space-y-2 rounded-[10px] border border-border p-4">
            {Array.from({ length: 3 }).map((_, i) => (
              <div key={i} className="h-16 motion-safe:animate-pulse rounded-[8px] bg-muted/60" />
            ))}
          </div>
        ) : pendingFeedbackCount === 0 ? (
          <div className="rounded-[10px] border border-border bg-card">
            <EmptyState
              variant="no-data"
              compact
              title="暂无待审核纠错反馈"
              description="员工在小满对话中点踩并补充纠错建议后，会汇总在此等待审核。"
            />
          </div>
        ) : (
          <div className="space-y-2.5">
            {(feedbackQueueQuery.data ?? []).map(fb => (
              <div key={fb.id} className="rounded-[10px] border border-border bg-card p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium text-foreground">
                      {fb.userName || `用户 #${fb.userId}`}
                    </span>
                    <SoftStatusLabel label={fb.issueType || '纠错反馈'} tone="warning" />
                  </div>
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {formatDisplayDateTime(fb.createdAt)}
                  </span>
                </div>
                {fb.userQuery && (
                  <p className="mt-2 text-[13px] text-muted-foreground">原提问：{fb.userQuery}</p>
                )}
                {fb.correctionNote && (
                  <div className="mt-2 rounded-[8px] border border-primary/15 bg-accent/55 px-3 py-2 text-[13px] text-foreground">
                    <span className="font-medium text-primary">纠错建议：</span>
                    {fb.correctionNote}
                  </div>
                )}
                <div className="mt-3 flex justify-end gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={reviewFeedbackMutation.isPending}
                    onClick={() => reviewFeedbackMutation.mutate({ id: fb.id, action: 'dismiss' })}
                  >
                    {reviewFeedbackMutation.isPending && reviewFeedbackMutation.variables?.id === fb.id && reviewFeedbackMutation.variables?.action === 'dismiss'
                      ? '忽略中…'
                      : '忽略'}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    disabled={reviewFeedbackMutation.isPending || !fb.correctionNote}
                    onClick={() =>
                      reviewFeedbackMutation.mutate({
                        id: fb.id,
                        action: 'adopt_global',
                        lessonContent: fb.correctionNote,
                      })
                    }
                  >
                    {reviewFeedbackMutation.isPending && reviewFeedbackMutation.variables?.id === fb.id && reviewFeedbackMutation.variables?.action === 'adopt_global'
                      ? '采纳中…'
                      : '采纳为全员经验'}
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* 全员生效的公司经验库 */}
      <section className="space-y-3 border-t border-border pt-5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold text-foreground">全员生效的公司经验库</h2>
            <span className="text-xs tabular-nums text-muted-foreground">
              共 {(globalExperiencesQuery.data ?? []).length} 条
            </span>
          </div>
        </div>

        <form
          onSubmit={e => {
            e.preventDefault()
            if (!newExpLesson.trim() || createGlobalExpMutation.isPending) return
            createGlobalExpMutation.mutate()
          }}
          className="grid grid-cols-1 items-end gap-3 rounded-[10px] border border-border bg-muted/35 p-4 md:grid-cols-[220px_minmax(0,1fr)_auto]"
        >
          <div className="space-y-1.5">
            <Label htmlFor="kb-exp-keywords" className="fc-field-label">触发关键词</Label>
            <Input
              id="kb-exp-keywords"
              placeholder="如：大一多 滑轨 承重"
              value={newExpKeywords}
              onChange={e => setNewExpKeywords(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="kb-exp-lesson" className="fc-field-label">经验规则说明 *</Label>
            <Input
              id="kb-exp-lesson"
              placeholder="如：问到三节滑轨时默认先提示 450mm 常用规格并确认承重要求"
              value={newExpLesson}
              onChange={e => setNewExpLesson(e.target.value)}
            />
          </div>
          <Button
            type="submit"
            disabled={!newExpLesson.trim() || createGlobalExpMutation.isPending}
            className="h-9"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            {createGlobalExpMutation.isPending ? '新增中…' : '新增全局经验'}
          </Button>
        </form>

        {globalExperiencesQuery.isError ? (
          <QueryErrorState
            error={globalExperiencesQuery.error}
            onRetry={() => void globalExperiencesQuery.refetch()}
            title="经验库读取失败"
            compact
          />
        ) : globalExperiencesQuery.isLoading ? (
          <div className="space-y-2 rounded-[10px] border border-border p-4">
            {Array.from({ length: 4 }).map((_, i) => (
              <div key={i} className="h-10 motion-safe:animate-pulse rounded-[8px] bg-muted/60" />
            ))}
          </div>
        ) : (globalExperiencesQuery.data ?? []).length === 0 ? (
          <div className="rounded-[10px] border border-border bg-card">
            <EmptyState
              variant="no-data"
              compact
              title="暂无全员经验规则"
              description="新增的经验会在小满回答同类问题或协助做单时自动生效。"
            />
          </div>
        ) : (
          <div className="desktop-table overflow-x-auto rounded-[10px] border border-border bg-card">
            <ReportTable className="w-full min-w-[640px] border-collapse text-left">
              <thead>
                <tr>
                  <th className="w-44">触发关键词</th>
                  <th>经验规则说明</th>
                  <th className="w-28">审核人</th>
                  <th className="w-24">状态</th>
                  <th className="w-28 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/60">
                {(globalExperiencesQuery.data ?? []).map(rule => {
                  const isActive = rule.status === 'active'
                  const expItems: TableActionItem[] = [
                    {
                      label: '删除',
                      destructive: true,
                      afterMenuClose: true,
                      onClick: () =>
                        setPendingDelete({
                          kind: 'experience',
                          id: rule.id,
                          label: rule.lessonContent.slice(0, 36),
                        }),
                    },
                  ]
                  return (
                    <tr key={rule.id} className="transition-colors hover:bg-muted/35">
                      <td className="font-medium text-foreground">
                        {rule.triggerKeywords || <span className="text-muted-foreground">通用</span>}
                      </td>
                      <td>
                        <p className={cn('text-[13px] leading-5', !isActive && 'text-muted-foreground line-through')}>
                          {rule.lessonContent}
                        </p>
                      </td>
                      <td className="text-xs text-muted-foreground">{rule.approvedByName || '—'}</td>
                      <td className="whitespace-nowrap">
                        <SoftStatusLabel
                          label={isActive ? '生效中' : '已停用'}
                          tone={isActive ? 'success' : 'draft'}
                        />
                      </td>
                      <td className="whitespace-nowrap text-right">
                        <div className="inline-flex justify-end">
                          <TableActionsMenu
                            primaryLabel={isActive ? '停用' : '启用'}
                            primaryVariant="outline"
                            primaryDisabled={toggleExpMutation.isPending}
                            rowLabel={rule.triggerKeywords || '通用经验'}
                            onPrimaryClick={() =>
                              toggleExpMutation.mutate({ id: rule.id, status: isActive ? 'disabled' : 'active' })
                            }
                            items={expItems}
                          />
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </ReportTable>
          </div>
        )}
      </section>
    </div>
  ) : null

  const tabs = [
    { value: 'docs' as const, label: '知识文档', Icon: FileText, content: docsTabContent },
    { value: 'aliases' as const, label: '行业简称映射', Icon: Tag, content: aliasesTabContent },
    { value: 'sandbox' as const, label: '检索测试沙盒', Icon: Sparkles, content: sandboxTabContent },
    {
      value: 'experiences' as const,
      label: pendingFeedbackCount > 0 ? `经验与反馈审核 (${pendingFeedbackCount})` : '经验与反馈审核',
      Icon: ClipboardCheck,
      hidden: !canManage,
      content: experiencesTabContent,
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
        description="依托现有商品分类树沉淀产品资料、行业简称与小满检索经验，大分类知识自动向下覆盖子分类与归属商品。"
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
                <FileSpreadsheet className="h-4 w-4" aria-hidden="true" />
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
                <Upload className="h-4 w-4" aria-hidden="true" />
                上传资料
              </Button>
              <Button type="button" onClick={openCreateEditor}>
                <Plus className="h-4 w-4" aria-hidden="true" />
                新建知识
              </Button>
            </>
          ) : undefined
        }
      />

      {/* 主从分栏工作台：沿用 ERP 标准 desktop-split-workbench 材质与层级 */}
      <div className="desktop-split-workbench min-h-[calc(100vh-210px)] max-lg:!grid-cols-1">
        {/* 左栏：范围快捷入口 + 可搜索的商品分类树 */}
        <aside className="desktop-split-sidebar flex flex-col max-lg:!border-r-0 max-lg:border-b">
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
                    ? 'bg-accent font-medium text-primary'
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
                    ? 'bg-accent font-medium text-primary'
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
        title={
          pendingDelete?.kind === 'doc'
            ? '删除知识文档'
            : pendingDelete?.kind === 'alias'
              ? '删除行业简称映射'
              : '删除公司经验规则'
        }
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
