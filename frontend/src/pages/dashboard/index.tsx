import { Suspense, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  X, GripVertical, Plus, Minus, LayoutGrid, Check, Search, SlidersHorizontal, PanelsTopLeft, ArrowUp, ArrowDown,
} from 'lucide-react'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import { IconButton } from '@/components/shared/IconButton'
import PageHeader from '@/components/shared/PageHeader'
import { EditModeBadge } from '@/components/shared/EditModeBadge'
import { usePermission } from '@/hooks/usePermission'
import { useActiveWorkspaceTab } from '@/hooks/useActiveWorkspaceTab'
import { useAuthStore } from '@/store/authStore'
import { PERMISSIONS } from '@/lib/permission-codes'
import { useDirtyGuard } from '@/hooks/useDirtyGuard'
import { TabPathContext } from '@/components/layout/TabPathContext'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import {
  useDashboardLayout, useSaveDashboardLayout, useLowStock,
} from '@/hooks/useDashboard'
import {
  WIDGETS, WIDGET_MAP, CATEGORY_LABEL, CATEGORY_ORDER,
  buildDefaultLayout, buildAllLayout, mergeLayout, addWidget, inWidgetLibrary, type WidgetCategory,
} from '@/components/dashboard/registry'
import type { DashboardLayout, DashboardWidgetLayout } from '@/types/dashboard'
import { useDashboardGrid } from './useDashboardGrid'
import '@/components/dashboard/dashboard.css'
import '@/components/dashboard/dashboard-surface.css'

// 列跨度 → Tailwind col-span（静态映射，避免动态拼接被 purge）。
// sm 只有 2 列，故 w≥2 一律占满 sm；lg 4 列按 w 展开。
const SPAN: Record<number, string> = {
  1: 'sm:col-span-1 lg:col-span-1',
  2: 'sm:col-span-2 lg:col-span-2',
  3: 'sm:col-span-2 lg:col-span-3',
  4: 'sm:col-span-2 lg:col-span-4',
}
const WIDTH_LABEL: Record<number, string> = {
  1: '1/4',
  2: '1/2',
  3: '3/4',
  4: '整行',
}

function ReadOnlyWidget({ widget, className }: { widget: DashboardWidgetLayout; className: string }) {
  const Body = WIDGET_MAP[widget.id].Component
  return (
    <div data-widget-id={widget.id} data-widget-width={widget.w} data-widget-sizing="content" className={cn('dashboard-item min-w-0', className)}>
      <Suspense fallback={<div className="flex h-full items-center justify-center text-xs text-muted-foreground">加载中…</div>}>
        <Body />
      </Suspense>
    </div>
  )
}

export default function DashboardPage() {
  const { can, roleId } = usePermission()
  const user = useAuthStore(s => s.user)
  const roleCode = user?.roleCode ?? ''
  const roleName = user?.roleName
  const { data: saved, isLoading, error, refetch } = useDashboardLayout()
  const saveMut = useSaveDashboardLayout()

  const recommended = buildDefaultLayout(roleCode, can, roleId)
  const merged = mergeLayout(saved, recommended)
  const allLayout = useMemo(buildAllLayout, [])

  const [layoutMode, setLayoutMode] = useState<'view' | 'edit' | 'preview'>('view')
  const editing = layoutMode === 'edit'
  const previewing = layoutMode === 'preview'
  const [draft, setDraft] = useState<DashboardLayout | null>(null)
  const [editBaseline, setEditBaseline] = useState<DashboardLayout | null>(null)
  const hasChanges = !!(draft && editBaseline && (
    draft.widgets.length !== editBaseline.widgets.length || draft.widgets.some((widget, index) => {
      const initial = editBaseline.widgets[index]
      return widget.id !== initial.id || widget.visible !== initial.visible || widget.w !== initial.w
    })
  ))
  const [libOpen, setLibOpen] = useState(false)
  const [librarySearch, setLibrarySearch] = useState('')
  const dragId = useRef<string | null>(null)
  const [dragging, setDragging] = useState<string | null>(null)
  const [dragOverId, setDragOverId] = useState<string | null>(null)
  const movedFocus = useRef<{ id: string; direction: 'up' | 'down' } | null>(null)
  const [moveAnnouncement, setMoveAnnouncement] = useState('')

  // 有权限访问某小组件？无 permission 字段=所有登录用户可见。
  const allowed = useMemo(() => {
    const map: Record<string, boolean> = {}
    for (const w of WIDGETS) map[w.id] = !w.permission || can(w.permission)
    return map
  }, [can])

  // 系统授权可能晚于切换账号、切换工作区或下一次刷新。只投递当前仍有权查看的一次。
  const lowStock = useLowStock(10)
  const active = useActiveWorkspaceTab()
  const total = active && can(PERMISSIONS.DASHBOARD_VIEW) && !lowStock.error && !lowStock.isFetching && !lowStock.isPaused
    ? lowStock.data?.pagination?.total : undefined
  const notified = useRef<number | null>(null)
  const pending = useRef<Promise<NotificationPermission> | null>(null)
  useEffect(() => {
    const generation = useAuthStore.getState().sessionGeneration
    if (!total || notified.current === generation || !('Notification' in window)) return
    let current = true
    async function notify() {
      try {
        const permission = Notification.permission === 'default'
          ? await (pending.current ??= Notification.requestPermission())
          : Notification.permission
        if (permission !== 'granted' || !current || generation !== useAuthStore.getState().sessionGeneration) return
        new Notification('极序 Flow 低库存预警', {
          body: `共 ${total} 项低库存，请按商品和仓库核对`, icon: `${import.meta.env.BASE_URL}icons/icon-192.png?v=0.9.9`,
        })
        notified.current = generation
      } catch {
        // 部分桌面环境不允许申请或显示系统通知，仍可在仪表盘查看预警。
      } finally {
        pending.current = null
      }
    }
    void notify()
    return () => { current = false }
  }, [total])

  const layout = previewing ? allLayout : editing && draft ? draft : merged

  // 渲染的可见小组件：显示 + 有权限
  const visible = layout.widgets.filter(w => WIDGET_MAP[w.id] && w.visible && allowed[w.id])
  const showSkeleton = isLoading && layoutMode === 'view'
  const showLoadError = error && !saved && !editing
  const gridRef = useDashboardGrid(
    showSkeleton || showLoadError ? '' : layoutMode + ':' + visible.map(w => w.id).join(',')
  )
  useLayoutEffect(() => {
    const moved = movedFocus.current
    if (!moved) return
    movedFocus.current = null
    const widget = Array.from(gridRef.current?.querySelectorAll<HTMLElement>('[data-widget-id]') ?? [])
      .find(element => element.dataset.widgetId === moved.id)
    const buttons = Array.from(widget?.querySelectorAll<HTMLButtonElement>('[data-widget-move]:not(:disabled)') ?? [])
    const target = buttons.find(button => button.dataset.widgetMove === moved.direction) ?? buttons[0]
    target?.focus()
  }, [draft, gridRef])

  // 组件库可添加：隐藏 + 有权限
  const addable = layout.widgets.filter(w => inWidgetLibrary(w.id) && !w.visible && allowed[w.id])

  const search = librarySearch.trim().toLowerCase()
  const matches = addable.filter(({ id }) => {
    const { title, description } = WIDGET_MAP[id]
    return !search || (title + ' ' + description).toLowerCase().includes(search)
  })

  // ── 编辑操作 ──────────────────────────────────────────────────────────────
  function startEdit(layout = merged) {
    setEditBaseline(merged)
    setDraft(layout)
    setLayoutMode('edit')
  }
  function cancelEdit() {
    setLayoutMode('view')
    setDraft(null)
    setEditBaseline(null)
    setLibOpen(false)
    setLibrarySearch('')
    setMoveAnnouncement('')
  }
  function editPreview() {
    const original = new Map(merged.widgets.map(widget => [widget.id, widget]))
    startEdit({ widgets: allLayout.widgets.map(widget => allowed[widget.id] ? widget : original.get(widget.id) ?? widget) })
  }
  function resetDefault() {
    setDraft(recommended)
    setLibOpen(false)
    setLibrarySearch('')
    toast.success('已载入岗位推荐，保存后生效')
  }
  async function save() {
    if (!draft || !hasChanges || saveMut.isPending) return
    try {
      await saveMut.mutateAsync(draft)
      toast.success('仪表盘布局已保存')
      cancelEdit()
    } catch {
      toast.error('保存失败，请重试')
    }
  }

  const tabPath = useContext(TabPathContext) || ''
  useDirtyGuard(tabPath, editing && hasChanges)

  const patch = (fn: (ws: DashboardWidgetLayout[]) => DashboardWidgetLayout[]) =>
    setDraft(prev => prev ? { widgets: fn([...prev.widgets]) } : prev)

  const hide = (id: string) => patch(ws => ws.map(w => w.id === id ? { ...w, visible: false } : w))
  const resize = (id: string, delta: number) =>
    patch(ws => ws.map(w => w.id === id ? { ...w, w: Math.min(4, Math.max(1, w.w + delta)) } : w))
  const add = (id: string) => patch(ws => addWidget(ws, id, allowed))
  const reorder = (from: string, overId: string) => {
    if (from === overId) return
    patch(ws => {
      const fi = ws.findIndex(w => w.id === from)
      const ti = ws.findIndex(w => w.id === overId)
      if (fi < 0 || ti < 0) return ws
      const [m] = ws.splice(fi, 1)
      ws.splice(ti, 0, m)
      return ws
    })
  }

  function moveWidget(index: number, step: -1 | 1) {
    const current = visible[index]
    const target = visible[index + step]
    if (!target) return
    movedFocus.current = { id: current.id, direction: step < 0 ? 'up' : 'down' }
    setMoveAnnouncement(WIDGET_MAP[current.id].title + '已移到第 ' + (index + step + 1) + ' 位')
    reorder(current.id, target.id)
  }

  if (showLoadError) {
    return <QueryErrorState error={error} onRetry={() => void refetch()} />
  }

  // ── 渲染 ──────────────────────────────────────────────────────────────────
  return (
    <div className="dashboard-page space-y-4">
      <PageHeader title="仪表盘"
        description={previewing ? '查看当前权限下的全部卡片。'
          : editing ? '可调整卡片顺序和宽度，或载入岗位推荐。保存后生效。'
          : <span>{roleName && <>{roleName} · </>}{saved ? '自定义布局' : '岗位推荐'}</span>}
        status={previewing ? <EditModeBadge label="布局预览" /> : editing ? <EditModeBadge /> : undefined}
        actions={<div className="flex flex-wrap items-center gap-2">
          {previewing ? (
            <>
              <Button variant="outline" onClick={() => setLayoutMode('view')}>返回原布局</Button>
              <Button onClick={editPreview}>编辑此布局</Button>
            </>
          ) : !editing ? (
            <>
              <Button variant="ghost" disabled={isLoading} onClick={() => setLayoutMode('preview')}><PanelsTopLeft aria-hidden />预览全部卡片</Button>
              <Button disabled={isLoading} onClick={() => startEdit()}><SlidersHorizontal aria-hidden />编辑仪表盘</Button>
            </>
          ) : (
            <>
              <Button variant="outline" aria-expanded={libOpen} onClick={() => { setLibOpen(v => !v); setLibrarySearch('') }}>
                <LayoutGrid aria-hidden />组件库
                {addable.length > 0 && <span className="ml-1 rounded-[6px] bg-accent px-1.5 text-xs text-accent-foreground tabular-nums">{addable.length}</span>}
              </Button>
              <Button variant="outline" title="按当前岗位和权限载入推荐布局" onClick={resetDefault}>
                载入推荐
              </Button>
              <Button variant="ghost" onClick={cancelEdit}>
                取消
              </Button>
              <Button onClick={() => void save()} disabled={!hasChanges || saveMut.isPending}>
                {saveMut.isPending ? '保存中…' : '保存'}
              </Button>
            </>
          )}
        </div>}
      />


      {/* 组件库（编辑态内联展开，非模态） */}
      {editing && libOpen && (
        <div className="card-base dashboard-library">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <h2 className="text-base font-semibold">组件库</h2>
              <span className="text-xs text-muted-foreground">点击添加到仪表盘</span>
            </div>
            {addable.length > 0 && <label className="relative w-full sm:w-64">
              <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
              <Input type="search" aria-label="搜索小组件" placeholder="搜索名称或用途" className="h-9 pl-9"
                value={librarySearch} onChange={event => setLibrarySearch(event.target.value)} />
            </label>}
          </div>
          {addable.length === 0 ? (
            <p className="py-6 text-center text-sm text-muted-foreground">已添加全部可用小组件</p>
          ) : (
            <div className="dashboard-library-results space-y-4">
              {!matches.length && <p role="status" className="py-6 text-center text-sm text-muted-foreground">没有匹配的小组件</p>}
              {CATEGORY_ORDER.map(cat => {
                const items = matches.filter(w => WIDGET_MAP[w.id].category === cat)
                if (!items.length) return null
                return (
                  <div key={cat}>
                    <p className="mb-2 text-xs font-medium text-muted-foreground">{CATEGORY_LABEL[cat as WidgetCategory]}</p>
                    <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,280px),1fr))] gap-x-4 gap-y-1">
                      {items.map(w => {
                        const def = WIDGET_MAP[w.id]
                        const Icon = def.icon
                        return (
                          <button key={w.id} type="button" onClick={() => add(w.id)}
                            className="dashboard-row-action flex min-w-0 items-center gap-3 px-2 py-2 text-left">
                            <span className="dashboard-widget-icon flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-primary">
                              <Icon className="h-4 w-4" />
                            </span>
                            <div className="min-w-0 flex-1">
                              <p className="min-w-0 whitespace-normal [overflow-wrap:anywhere] text-sm font-medium text-foreground">{def.title}</p>
                              <p className="min-w-0 whitespace-normal [overflow-wrap:anywhere] text-xs text-muted-foreground">{def.description}</p>
                            </div>
                            <Plus className="h-4 w-4 shrink-0 text-primary" />
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}

      {/* 加载骨架 */}
      {showSkeleton ? (
        <div className="space-y-8">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {Array.from({ length: 4 }).map((_, i) => <div key={i} className="card-base h-36 motion-safe:animate-pulse bg-muted/40" />)}
          </div>
          <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
            {Array.from({ length: 4 }).map((_, i) => <div key={i} className="card-base h-[340px] motion-safe:animate-pulse bg-muted/40" />)}
          </div>
        </div>
      ) : visible.length === 0 ? (
        <div className="card-base flex flex-col items-center gap-3 py-16 text-center">
          <LayoutGrid className="h-8 w-8 text-muted-foreground" />
          <p className="text-sm text-muted-foreground">
            {editing ? '还没有显示任何小组件，点「组件库」添加' : previewing ? '当前没有可用卡片' : '仪表盘为空，点右上角「编辑仪表盘」添加小组件'}
          </p>
          {layoutMode === 'view' && <Button size="sm" variant="outline" onClick={() => startEdit()}>编辑仪表盘</Button>}
        </div>
      ) : editing ? (
        <div ref={gridRef} className="dashboard-grid grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {visible.map((w, index) => {
            const def = WIDGET_MAP[w.id]
            const Body = def.Component
            const isDropTarget = dragOverId === w.id && dragging !== w.id
            return (
              <div
                key={w.id}
                data-widget-id={w.id}
                data-widget-width={w.w}
                data-widget-sizing="content"
                className={cn(
                  SPAN[w.w] ?? SPAN[2],
                  'desktop-widget-editor card-base relative flex min-w-0 flex-col transition-shadow',
                  dragging === w.id && 'opacity-40',
                  isDropTarget && 'ring-2 ring-primary ring-offset-2',
                )}
                draggable
                onDragStart={() => { dragId.current = w.id; setDragging(w.id) }}
                onDragEnter={() => { if (dragId.current) { setDragOverId(w.id); reorder(dragId.current, w.id) } }}
                onDragOver={e => e.preventDefault()}
                onDragEnd={() => { dragId.current = null; setDragging(null); setDragOverId(null) }}
              >
                <div className="desktop-widget-controls flex shrink-0 flex-wrap items-center gap-0.5 px-2 py-1">
                  <span title="拖拽排序" className="mr-auto flex h-7 w-7 cursor-grab items-center justify-center rounded text-muted-foreground active:cursor-grabbing">
                    <GripVertical aria-hidden="true" className="h-3.5 w-3.5" />
                  </span>
                  <IconButton data-widget-move="up" label={'上移' + def.title} icon={ArrowUp} onClick={() => moveWidget(index, -1)} disabled={index === 0}
                    className="h-7 w-7 rounded-md text-muted-foreground disabled:opacity-30" />
                  <IconButton data-widget-move="down" label={'下移' + def.title} icon={ArrowDown} onClick={() => moveWidget(index, 1)} disabled={index === visible.length - 1}
                    className="h-7 w-7 rounded-md text-muted-foreground disabled:opacity-30" />
                  <IconButton label={`减小${def.title}宽度`} icon={Minus} onClick={() => resize(w.id, -1)} disabled={w.w <= 1}
                    className="h-7 w-7 rounded-md text-muted-foreground disabled:opacity-30" />
                  <span className="min-w-8 text-center text-xs font-medium tabular-nums text-muted-foreground" title={`当前占 ${w.w}/4 栏`}>
                    {WIDTH_LABEL[w.w] ?? `${w.w}/4`}
                  </span>
                  <IconButton label={`增大${def.title}宽度`} icon={Plus} onClick={() => resize(w.id, 1)} disabled={w.w >= 4}
                    className="h-7 w-7 rounded-md text-muted-foreground disabled:opacity-30" />
                  <IconButton label={`隐藏${def.title}`} icon={X} onClick={() => hide(w.id)}
                    className="h-7 w-7 rounded-md text-muted-foreground hover:bg-destructive/10 hover:text-destructive-ink" />
                </div>
                {/* Suspense：图表 widget 为 lazy（recharts 按需加载），fallback 占位避免白屏 */}
                <Suspense fallback={<div className="flex h-full items-center justify-center text-xs text-muted-foreground">加载中…</div>}>
                  <Body />
                </Suspense>
              </div>
            )
          })}
        </div>
      ) : (
        <div ref={gridRef} className="dashboard-grid grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {visible.map(widget => <ReadOnlyWidget key={widget.id} widget={widget} className={SPAN[widget.w] ?? SPAN[2]} />)}
        </div>
      )}

      {editing && <>
        <p role="status" className="sr-only">{moveAnnouncement}</p>
        <p className="flex items-center justify-center gap-1.5 text-xs text-muted-foreground">
          <Check className="h-3.5 w-3.5" /> 布局保存到你的账号，桌面端与网页端同步
        </p>
      </>}
    </div>
  )
}
