import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { AlertTriangle, Building2, Plus, Search, SlidersHorizontal, Trash2, Users } from 'lucide-react'
import {
  createEntityNoteApi,
  deleteAssistantMemoryApi,
  deleteEntityNoteApi,
  deleteExperienceApi,
  listAssistantMemoriesApi,
  listEntityNotesApi,
  listExperiencesApi,
  saveAssistantMemoryApi,
  toggleExperienceStatusApi,
  updateAssistantMemoryApi,
  updateEntityNoteApi,
  type AssistantEntityNote,
  type AssistantEntityNoteCategory,
  type AssistantExperienceRule,
  type AssistantMemory,
  type AssistantMemoryCategory,
} from '@/api/assistant'
import { getCustomersApi } from '@/api/customers'
import { getSuppliersActiveApi } from '@/api/suppliers'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { toast } from '@/lib/toast'

const CATEGORY_LABELS: Record<AssistantMemoryCategory, string> = {
  default_warehouse: '默认仓库',
  customer_alias: '客户简称',
  product_alias: '商品简称',
  output_style: '回复风格',
  workflow_habit: '工作习惯',
}

const ENTITY_NOTE_CATEGORY_LABELS: Record<AssistantEntityNoteCategory, string> = {
  shipping_pref: '物流/承运商',
  product_pref: '常用商品偏好',
  billing_pref: '开票/账期',
  moq_leadtime: '起订量/交期',
  pricing_terms: '价格/条款',
  delivery_pref: '交付要求',
  general: '其他习惯',
}

type DrawerTab = 'personal' | 'customer' | 'supplier'

interface PartyOption {
  id: number
  name: string
}

export default function HabitsDrawer({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { can } = usePermission()
  const canViewCustomers = can(PERMISSIONS.CUSTOMER_VIEW)
  const canViewSuppliers = can(PERMISSIONS.SUPPLIER_VIEW)

  const [activeTab, setActiveTab] = useState<DrawerTab>('personal')
  const [loading, setLoading] = useState(false)
  const [memories, setMemories] = useState<AssistantMemory[]>([])
  const [personalRules, setPersonalRules] = useState<AssistantExperienceRule[]>([])
  const [category, setCategory] = useState<AssistantMemoryCategory>('workflow_habit')
  const [content, setContent] = useState('')
  const [saving, setSaving] = useState(false)

  // 全公司共享往来习惯（客户 / 供应商）
  const [entityNotes, setEntityNotes] = useState<AssistantEntityNote[]>([])
  const [entityLoading, setEntityLoading] = useState(false)
  const [entitySearch, setEntitySearch] = useState('')
  const [customerOptions, setCustomerOptions] = useState<PartyOption[]>([])
  const [supplierOptions, setSupplierOptions] = useState<PartyOption[]>([])
  const [selectedEntityId, setSelectedEntityId] = useState<string>('')
  const [noteCategory, setNoteCategory] = useState<AssistantEntityNoteCategory>('shipping_pref')
  const [noteContent, setNoteContent] = useState('')
  const [savingNote, setSavingNote] = useState(false)
  const [pendingDelete, setPendingDelete] = useState<{ kind: 'memory' | 'rule' | 'entity'; id: number; label: string } | null>(null)
  const [deleting, setDeleting] = useState(false)
  const tabIdPrefix = useId()
  const tabRefs = useRef<Partial<Record<DrawerTab, HTMLButtonElement | null>>>({})
  const TAB_ORDER: DrawerTab[] = ['personal', 'customer', 'supplier']

  function switchTab(next: DrawerTab) {
    setActiveTab(next)
    if (next !== 'personal') {
      setSelectedEntityId('')
      setEntitySearch('')
    }
  }

  function handleTabKeyDown(e: React.KeyboardEvent<HTMLButtonElement>, current: DrawerTab) {
    const idx = TAB_ORDER.indexOf(current)
    let nextIdx = -1
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % TAB_ORDER.length
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + TAB_ORDER.length) % TAB_ORDER.length
    else if (e.key === 'Home') nextIdx = 0
    else if (e.key === 'End') nextIdx = TAB_ORDER.length - 1
    if (nextIdx >= 0) {
      e.preventDefault()
      const next = TAB_ORDER[nextIdx]
      switchTab(next)
      tabRefs.current[next]?.focus()
    }
  }

  async function reloadPersonal() {
    setLoading(true)
    try {
      const [mems, exps] = await Promise.all([listAssistantMemoriesApi(), listExperiencesApi()])
      setMemories(mems)
      setPersonalRules(exps.filter(r => r.scope === 'personal'))
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '读取习惯记录失败')
    } finally {
      setLoading(false)
    }
  }

  async function reloadEntityNotes(type: 'customer' | 'supplier') {
    setEntityLoading(true)
    try {
      const list = await listEntityNotesApi({ entityType: type, includeInactive: true, limit: 100 })
      setEntityNotes(list)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '读取往来习惯失败')
    } finally {
      setEntityLoading(false)
    }
  }

  useEffect(() => {
    if (!open) return
    if (activeTab === 'personal') {
      void reloadPersonal()
    } else if (activeTab === 'customer' && canViewCustomers) {
      void reloadEntityNotes('customer')
      if (!customerOptions.length) {
        void getCustomersApi({ page: 1, pageSize: 200 })
          .then(res => setCustomerOptions((res?.list || []).map(c => ({ id: c.id, name: c.name }))))
          .catch(() => {})
      }
    } else if (activeTab === 'supplier' && canViewSuppliers) {
      void reloadEntityNotes('supplier')
      if (!supplierOptions.length) {
        void getSuppliersActiveApi()
          .then(list => setSupplierOptions((list || []).map(s => ({ id: s.id, name: s.name }))))
          .catch(() => {})
      }
    }
  }, [open, activeTab, canViewCustomers, canViewSuppliers, customerOptions.length, supplierOptions.length])

  const filteredEntityNotes = useMemo(() => {
    const q = entitySearch.trim().toLowerCase()
    if (!q) return entityNotes
    return entityNotes.filter(n =>
      n.entityName.toLowerCase().includes(q)
      || n.content.toLowerCase().includes(q)
      || (ENTITY_NOTE_CATEGORY_LABELS[n.category] || '').includes(q),
    )
  }, [entityNotes, entitySearch])

  async function handleAddPersonal() {
    if (!content.trim()) return
    setSaving(true)
    try {
      await saveAssistantMemoryApi({ category, content: content.trim(), source: 'manual' })
      setContent('')
      toast.success('已保存个人操作习惯')
      await reloadPersonal()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }

  async function handleToggleMemory(item: AssistantMemory) {
    try {
      await updateAssistantMemoryApi(item.id, { isActive: !item.isActive })
      await reloadPersonal()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '更新失败')
    }
  }

  async function handleDeleteMemory(id: number) {
    try {
      await deleteAssistantMemoryApi(id)
      toast.success('已删除该习惯')
      await reloadPersonal()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '删除失败')
    }
  }

  async function handleToggleRule(rule: AssistantExperienceRule) {
    try {
      await toggleExperienceStatusApi(rule.id, rule.status === 'active' ? 'disabled' : 'active')
      await reloadPersonal()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '切换失败')
    }
  }

  async function handleDeleteRule(id: number) {
    try {
      await deleteExperienceApi(id)
      toast.success('已删除个人经验')
      await reloadPersonal()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '删除失败')
    }
  }

  async function handleAddEntityNote() {
    if (activeTab === 'personal') return
    const entityId = Number(selectedEntityId)
    if (!entityId || !noteContent.trim()) return
    setSavingNote(true)
    try {
      await createEntityNoteApi({
        entityType: activeTab,
        entityId,
        category: noteCategory,
        content: noteContent.trim(),
      })
      setNoteContent('')
      toast.success(`已保存${activeTab === 'customer' ? '客户' : '供应商'}共享习惯（全公司可见）`)
      await reloadEntityNotes(activeTab)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '保存失败')
    } finally {
      setSavingNote(false)
    }
  }

  async function handleToggleEntityNote(note: AssistantEntityNote) {
    if (activeTab === 'personal') return
    try {
      await updateEntityNoteApi(note.id, { isActive: !note.isActive })
      await reloadEntityNotes(activeTab)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '更新失败')
    }
  }

  async function handleDeleteEntityNote(id: number) {
    if (activeTab === 'personal') return
    try {
      await deleteEntityNoteApi(id)
      toast.success('已删除该共享习惯')
      await reloadEntityNotes(activeTab)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '删除失败')
    }
  }

  async function handleConfirmDelete() {
    if (!pendingDelete || deleting) return
    setDeleting(true)
    try {
      if (pendingDelete.kind === 'memory') {
        await handleDeleteMemory(pendingDelete.id)
      } else if (pendingDelete.kind === 'rule') {
        await handleDeleteRule(pendingDelete.id)
      } else {
        await handleDeleteEntityNote(pendingDelete.id)
      }
      setPendingDelete(null)
    } finally {
      setDeleting(false)
    }
  }

  const partyOptions = activeTab === 'customer' ? customerOptions : supplierOptions
  const canViewCurrentEntity = activeTab === 'customer' ? canViewCustomers : canViewSuppliers

  return (
    <>
    <Sheet open={open} onOpenChange={(next) => { if (!next) onClose() }}>
      <SheetContent
        side="right"
        className="flex h-full w-full flex-col gap-0 p-0 sm:max-w-lg"
        aria-label="习惯与往来偏好"
      >
        <SheetHeader className="border-b border-border bg-card px-4 py-3 pr-11 text-left space-y-0">
          <div className="flex items-center gap-2">
            <SlidersHorizontal className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
            <div>
              <SheetTitle className="text-sm font-semibold text-foreground">小满习惯中心</SheetTitle>
              <SheetDescription className="text-xs text-muted-foreground">
                管理个人操作习惯，以及全公司共享的客户/供应商业务习惯
              </SheetDescription>
            </div>
          </div>
        </SheetHeader>

        {/* 三标签页切换 */}
        <div className="flex items-center gap-1 border-b border-border bg-muted/40 px-4 py-2" role="tablist" aria-label="习惯分类">
          <button
            ref={el => { tabRefs.current.personal = el }}
            id={`${tabIdPrefix}-tab-personal`}
            type="button"
            role="tab"
            aria-selected={activeTab === 'personal'}
            aria-controls={`${tabIdPrefix}-panel`}
            tabIndex={activeTab === 'personal' ? 0 : -1}
            onClick={() => switchTab('personal')}
            onKeyDown={e => handleTabKeyDown(e, 'personal')}
            className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              activeTab === 'personal'
                ? 'bg-card text-foreground shadow-sm ring-1 ring-border'
                : 'text-muted-foreground hover:bg-card/70 hover:text-foreground'
            }`}
          >
            我的习惯
          </button>
          <button
            ref={el => { tabRefs.current.customer = el }}
            id={`${tabIdPrefix}-tab-customer`}
            type="button"
            role="tab"
            aria-selected={activeTab === 'customer'}
            aria-controls={`${tabIdPrefix}-panel`}
            tabIndex={activeTab === 'customer' ? 0 : -1}
            onClick={() => switchTab('customer')}
            onKeyDown={e => handleTabKeyDown(e, 'customer')}
            className={`inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              activeTab === 'customer'
                ? 'bg-card text-foreground shadow-sm ring-1 ring-border'
                : 'text-muted-foreground hover:bg-card/70 hover:text-foreground'
            }`}
          >
            <Users className="h-3.5 w-3.5" aria-hidden="true" />
            客户习惯
            <SoftStatusLabel tone="info" className="px-1 py-0 text-xs font-normal">全公司</SoftStatusLabel>
          </button>
          <button
            ref={el => { tabRefs.current.supplier = el }}
            id={`${tabIdPrefix}-tab-supplier`}
            type="button"
            role="tab"
            aria-selected={activeTab === 'supplier'}
            aria-controls={`${tabIdPrefix}-panel`}
            tabIndex={activeTab === 'supplier' ? 0 : -1}
            onClick={() => switchTab('supplier')}
            onKeyDown={e => handleTabKeyDown(e, 'supplier')}
            className={`inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              activeTab === 'supplier'
                ? 'bg-card text-foreground shadow-sm ring-1 ring-border'
                : 'text-muted-foreground hover:bg-card/70 hover:text-foreground'
            }`}
          >
            <Building2 className="h-3.5 w-3.5" aria-hidden="true" />
            供应商习惯
            <SoftStatusLabel tone="info" className="px-1 py-0 text-xs font-normal">全公司</SoftStatusLabel>
          </button>
        </div>

        <div
          id={`${tabIdPrefix}-panel`}
          role="tabpanel"
          aria-labelledby={`${tabIdPrefix}-tab-${activeTab}`}
          className="flex-1 space-y-5 overflow-y-auto bg-background p-4 text-xs"
        >
          {activeTab === 'personal' ? (
            <>
              {/* 新增个人习惯 */}
              <div className="rounded-xl border border-border bg-muted/40 p-3.5">
                <div className="mb-2.5 text-xs font-medium text-foreground">新增一条个人习惯（仅自己生效）</div>
                <div className="flex flex-col gap-2.5">
                  <div className="flex items-center gap-2">
                    <Select value={category} onValueChange={v => setCategory(v as AssistantMemoryCategory)}>
                      <SelectTrigger className="h-8 w-[112px] shrink-0 rounded-lg bg-card px-2.5 text-xs" aria-label="习惯分类">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {Object.entries(CATEGORY_LABELS).map(([k, label]) => (
                          <SelectItem key={k} value={k} className="text-xs">{label}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <input
                      aria-label="新增个人习惯内容"
                      className="h-8 flex-1 rounded-lg border border-input bg-card px-2.5 text-xs text-foreground placeholder:text-muted-foreground transition-colors focus-visible:border-primary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/20"
                      placeholder="如：我平时说的‘远山’指远山机电2号店"
                      value={content}
                      onChange={e => setContent(e.target.value)}
                      onKeyDown={e => {
                        if (e.key === 'Enter' && !e.nativeEvent.isComposing && content.trim() && !saving) {
                          e.preventDefault()
                          void handleAddPersonal()
                        }
                      }}
                    />
                  </div>
                  <div className="flex justify-end">
                    <Button type="button" size="sm" disabled={saving || !content.trim()} onClick={() => void handleAddPersonal()}>
                      <Plus className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
                      {saving ? '保存中…' : '保存习惯'}
                    </Button>
                  </div>
                </div>
              </div>

              {/* 个人长期记忆列表 */}
              <div>
                <div className="mb-2.5 flex items-center justify-between">
                  <span className="text-xs font-semibold text-foreground">已记住的操作习惯</span>
                  <span className="text-xs text-muted-foreground tabular-nums">{memories.length} 条</span>
                </div>
                {loading ? (
                  <p className="text-muted-foreground">加载中…</p>
                ) : memories.length === 0 ? (
                  <p className="rounded-xl border border-dashed border-border p-4 text-center text-muted-foreground">
                    还没有保存过个人习惯。可以在上方添加，或在对话中说「记住：以后查库存默认查一仓」。
                  </p>
                ) : (
                  <div className="space-y-2">
                    {memories.map(item => (
                      <div
                        key={item.id}
                        className="flex items-start justify-between gap-3 rounded-xl border border-border bg-card px-3.5 py-3 transition-colors hover:border-primary/40"
                      >
                        <div className="min-w-0 flex-1 space-y-1.5">
                          <div className="flex items-start gap-2">
                            <SoftStatusLabel tone="info" className="mt-0.5 shrink-0">
                              {CATEGORY_LABELS[item.category]}
                            </SoftStatusLabel>
                            <p className={`min-w-0 flex-1 text-[13px] leading-5 text-foreground ${!item.isActive ? 'line-through opacity-50' : ''}`}>
                              {item.content}
                            </p>
                          </div>
                          {item.outOfScope && (
                            <div className="inline-flex items-center gap-1 rounded-md border border-warning/30 bg-warning/10 px-2 py-0.5 text-xs text-warning-ink">
                              <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
                              <span>仓库授权已变更，暂不生效</span>
                            </div>
                          )}
                        </div>
                        <div className="flex shrink-0 items-center gap-1 pt-0.5">
                          <button
                            type="button"
                            className="rounded-md px-1.5 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            onClick={() => void handleToggleMemory(item)}
                          >
                            {item.isActive ? '停用' : '启用'}
                          </button>
                          <button
                            type="button"
                            className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            aria-label="删除习惯"
                            onClick={() => setPendingDelete({ kind: 'memory', id: item.id, label: item.content })}
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* 个人纠错沉淀的经验 */}
              <div>
                <div className="mb-2.5 flex items-center justify-between">
                  <span className="text-xs font-semibold text-foreground">我的纠错经验</span>
                  <span className="text-xs text-muted-foreground tabular-nums">{personalRules.length} 条</span>
                </div>
                {personalRules.length === 0 ? (
                  <p className="rounded-xl border border-dashed border-border p-4 text-center text-muted-foreground">
                    在对话回答下方点「纠错」并勾选立即生效后，会出现在这里。
                  </p>
                ) : (
                  <div className="space-y-2">
                    {personalRules.map(rule => (
                      <div
                        key={rule.id}
                        className="flex items-start justify-between gap-3 rounded-xl border border-border bg-card px-3.5 py-3 transition-colors hover:border-primary/40"
                      >
                        <p className={`min-w-0 flex-1 text-[13px] leading-5 text-foreground ${rule.status !== 'active' ? 'line-through opacity-50' : ''}`}>
                          {rule.lessonContent}
                        </p>
                        <div className="flex shrink-0 items-center gap-1 pt-0.5">
                          <button
                            type="button"
                            className="rounded-md px-1.5 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            onClick={() => void handleToggleRule(rule)}
                          >
                            {rule.status === 'active' ? '停用' : '启用'}
                          </button>
                          <button
                            type="button"
                            className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            aria-label="删除个人经验"
                            onClick={() => setPendingDelete({ kind: 'rule', id: rule.id, label: rule.lessonContent })}
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          ) : !canViewCurrentEntity ? (
            <div className="rounded-xl border border-dashed border-border p-6 text-center text-muted-foreground">
              当前账号暂无{activeTab === 'customer' ? '客户查看（customer.view）' : '供应商查看（supplier.view）'}权限，无法查看或维护对应共享习惯。
            </div>
          ) : (
            <>
              {/* 新增公司共享往来习惯 */}
              <div className="rounded-xl border border-border bg-muted/40 p-3.5">
                <div className="mb-2.5 flex items-center justify-between">
                  <span className="text-xs font-medium text-foreground">
                    新增{activeTab === 'customer' ? '客户' : '供应商'}共享习惯
                  </span>
                  <span className="text-xs text-muted-foreground">全公司可见 · 做单时自动提醒</span>
                </div>
                <div className="flex flex-col gap-2">
                  <div className="flex items-center gap-2">
                    <Select value={selectedEntityId} onValueChange={setSelectedEntityId}>
                      <SelectTrigger className="h-8 flex-1 rounded-lg bg-card px-2.5 text-xs" aria-label={activeTab === 'customer' ? '选择客户' : '选择供应商'}>
                        <SelectValue placeholder={activeTab === 'customer' ? '选择客户…' : '选择供应商…'} />
                      </SelectTrigger>
                      <SelectContent>
                        {partyOptions.map(p => (
                          <SelectItem key={p.id} value={String(p.id)} className="text-xs">{p.name}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <Select value={noteCategory} onValueChange={v => setNoteCategory(v as AssistantEntityNoteCategory)}>
                      <SelectTrigger className="h-8 w-[124px] shrink-0 rounded-lg bg-card px-2.5 text-xs" aria-label="习惯维度">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {Object.entries(ENTITY_NOTE_CATEGORY_LABELS).map(([k, label]) => (
                          <SelectItem key={k} value={k} className="text-xs">{label}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <input
                    aria-label={activeTab === 'customer' ? '新增客户共享习惯内容' : '新增供应商共享习惯内容'}
                    className="h-8 w-full rounded-lg border border-input bg-card px-2.5 text-xs text-foreground placeholder:text-muted-foreground transition-colors focus-visible:border-primary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/20"
                    placeholder={activeTab === 'customer'
                      ? '如：只发顺丰，不要发安能；满 2000 元包邮'
                      : '如：起订量 50 个，交期 3 天，月末统一开票'}
                    value={noteContent}
                    onChange={e => setNoteContent(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing && selectedEntityId && noteContent.trim() && !savingNote) {
                        e.preventDefault()
                        void handleAddEntityNote()
                      }
                    }}
                  />
                  <div className="flex justify-end">
                    <Button type="button" size="sm" disabled={savingNote || !selectedEntityId || !noteContent.trim()} onClick={() => void handleAddEntityNote()}>
                      <Plus className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
                      {savingNote ? '保存中…' : '保存共享习惯'}
                    </Button>
                  </div>
                </div>
              </div>

              {/* 搜索筛选 + 列表 */}
              <div className="space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-foreground">
                    全公司已登记的{activeTab === 'customer' ? '客户' : '供应商'}习惯
                  </span>
                  <span className="text-xs text-muted-foreground tabular-nums">{filteredEntityNotes.length} 条</span>
                </div>
                <div className="relative">
                  <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
                  <input
                    aria-label={`筛选${activeTab === 'customer' ? '客户' : '供应商'}共享习惯`}
                    className="h-8 w-full rounded-lg border border-input bg-card pl-8 pr-3 text-xs text-foreground placeholder:text-muted-foreground focus-visible:border-primary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/20"
                    placeholder={`筛选${activeTab === 'customer' ? '客户名' : '供应商名'}或备注内容…`}
                    value={entitySearch}
                    onChange={e => setEntitySearch(e.target.value)}
                  />
                </div>

                {entityLoading ? (
                  <p className="text-muted-foreground">加载中…</p>
                ) : filteredEntityNotes.length === 0 ? (
                  <p className="rounded-xl border border-dashed border-border p-4 text-center text-muted-foreground">
                    暂无{activeTab === 'customer' ? '客户' : '供应商'}共享习惯。可在上方添加，或在对话中说「记住：{activeTab === 'customer' ? '宏达橱柜只发顺丰' : '大一多五金厂起订量50个'}」。
                  </p>
                ) : (
                  <div className="space-y-2">
                    {filteredEntityNotes.map(note => (
                      <div
                        key={note.id}
                        className="flex items-start justify-between gap-3 rounded-xl border border-border bg-card px-3.5 py-3 transition-colors hover:border-primary/40"
                      >
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-semibold text-foreground">{note.entityName}</span>
                            <SoftStatusLabel tone="info" className="text-xs">
                              {ENTITY_NOTE_CATEGORY_LABELS[note.category] || '习惯备注'}
                            </SoftStatusLabel>
                          </div>
                          <p className={`text-[13px] leading-5 text-foreground/90 ${!note.isActive ? 'line-through opacity-50' : ''}`}>
                            {note.content}
                          </p>
                          {note.createdByName && (
                            <p className="text-xs text-muted-foreground">维护人：{note.createdByName}</p>
                          )}
                        </div>
                        <div className="flex shrink-0 items-center gap-1 pt-0.5">
                          <button
                            type="button"
                            className="rounded-md px-1.5 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            onClick={() => void handleToggleEntityNote(note)}
                          >
                            {note.isActive ? '停用' : '启用'}
                          </button>
                          <button
                            type="button"
                            className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            aria-label="删除共享习惯"
                            onClick={() => setPendingDelete({ kind: 'entity', id: note.id, label: `${note.entityName}：${note.content}` })}
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </SheetContent>
    </Sheet>

    <ConfirmDialog
      open={Boolean(pendingDelete)}
      title="确认删除该条习惯记录？"
      description={pendingDelete ? `删除后将无法恢复：「${pendingDelete.label}」。` : ''}
      confirmText="确认删除"
      variant="destructive"
      loading={deleting}
      onConfirm={() => void handleConfirmDelete()}
      onCancel={() => { if (!deleting) setPendingDelete(null) }}
    />
    </>
  )
}
