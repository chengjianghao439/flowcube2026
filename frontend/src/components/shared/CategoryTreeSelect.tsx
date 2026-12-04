import { useId, useMemo, useState } from 'react'
import { Check, ChevronDown, ChevronRight, FolderTree } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { useCategoryTree } from '@/hooks/useCategories'
import { useSectionActive } from '@/components/layout/SectionVisibilityContext'
import type { Category } from '@/types/categories'

interface CategoryTreeSelectProps {
  value: number | null
  onChange: (value: number | null) => void
  placeholder?: string
  emptyLabel?: string
  className?: string
  contentClassName?: string
  allowClear?: boolean
  leafOnly?: boolean
  disabled?: boolean
}

function flattenTree(nodes: Category[], map = new Map<number, Category>()) {
  for (const node of nodes) {
    map.set(node.id, node)
    if (node.children?.length) flattenTree(node.children, map)
  }
  return map
}

function findPathToCategory(nodes: Category[], targetId: number, trail: Category[] = []): Category[] | null {
  for (const node of nodes) {
    const next = [...trail, node]
    if (node.id === targetId) return next
    if (node.children?.length) {
      const found = findPathToCategory(node.children, targetId, next)
      if (found) return found
    }
  }
  return null
}

function CategoryAccordionLevel({
  nodes,
  selectedId,
  expandedIds,
  onToggle,
  onSelect,
  leafOnly,
}: {
  nodes: Category[]
  selectedId: number | null
  expandedIds: Set<number>
  onToggle: (cat: Category) => void
  onSelect: (cat: Category) => void
  leafOnly: boolean
}) {
  return (
    <div className="fc-category-level space-y-2">
      {nodes.map(cat => {
        const hasChildren = !!cat.children?.length
        const selectable = !leafOnly || !hasChildren
        const selected = selectedId === cat.id
        const expanded = expandedIds.has(cat.id)
        return (
          <div key={cat.id} className="fc-category-branch space-y-2">
            <div className="flex items-stretch gap-1">
              <button
                type="button"
                aria-expanded={hasChildren ? expanded : undefined}
                aria-pressed={!hasChildren ? selected : undefined}
                className={cn(
                  'fc-category-row flex min-w-0 flex-1 items-center gap-2 rounded-lg border px-3 py-2.5 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  selected
                    ? 'border-primary/40 bg-accent text-accent-foreground'
                    : 'border-border/70 bg-muted/20 text-foreground hover:border-primary/30 hover:bg-primary/5',
                  !selectable && 'text-muted-foreground',
                  expanded && hasChildren && 'border-primary/30 bg-primary/5',
                )}
                onClick={() => {
                  if (hasChildren) {
                    onToggle(cat)
                    return
                  }
                  if (!selectable) return
                  onSelect(cat)
                }}
              >
                {hasChildren
                  ? expanded
                    ? <ChevronDown aria-hidden="true" className="h-4 w-4 shrink-0" />
                    : <ChevronRight aria-hidden="true" className="h-4 w-4 shrink-0" />
                  : <span className="h-4 w-4 shrink-0" />}
                <span className={cn('min-w-0 whitespace-normal [overflow-wrap:anywhere]', selected && 'font-medium')}>{cat.name}</span>
                {selected && <Check className="ml-auto h-4 w-4 shrink-0" aria-hidden="true" />}
                {cat.status === 0 && <span className="ml-auto shrink-0 text-xs text-muted-foreground">停用</span>}
              </button>
              {hasChildren && !leafOnly && (
                <button
                  type="button"
                  aria-label={`选择${cat.name}`}
                  aria-pressed={selected}
                  onClick={() => onSelect(cat)}
                  className={cn(
                    'shrink-0 rounded-lg border px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    selected
                      ? 'border-primary/40 bg-accent text-accent-foreground'
                      : 'border-border/70 bg-background text-muted-foreground hover:border-primary/30 hover:bg-primary/5 hover:text-accent-foreground',
                  )}
                >
                  {selected ? '已选' : '选择'}
                </button>
              )}
            </div>

            {hasChildren && expanded && (
              <div className="fc-category-children rounded-lg border border-border/60 bg-background/80 p-2">
                <CategoryAccordionLevel
                  nodes={cat.children!}
                  selectedId={selectedId}
                  expandedIds={expandedIds}
                  onToggle={onToggle}
                  onSelect={onSelect}
                  leafOnly={leafOnly}
                />
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

export default function CategoryTreeSelect({
  value,
  onChange,
  placeholder = '请选择分类',
  emptyLabel = '全部分类',
  className,
  contentClassName,
  allowClear = true,
  leafOnly = false,
  disabled = false,
}: CategoryTreeSelectProps) {
  const valueId = useId()
  const [open, setOpen] = useState(false)
  const active = useSectionActive()
  const { data: categoryTree = [], isLoading, isError, refetch } = useCategoryTree(undefined, active)

  const categoryMap = useMemo(() => flattenTree(categoryTree), [categoryTree])
  const selected = value == null ? null : categoryMap.get(value) ?? null
  const [expandedPath, setExpandedPath] = useState<number[]>([])
  const expandedIds = useMemo(() => new Set(expandedPath), [expandedPath])

  const breadcrumb = useMemo(() => {
    if (value == null) return []
    return findPathToCategory(categoryTree, value) ?? []
  }, [categoryTree, value])

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen)
    if (nextOpen && value != null) {
      const path = findPathToCategory(categoryTree, value)
      if (path && path.length > 1) {
        setExpandedPath(path.slice(0, -1).map(item => item.id))
      }
    }
  }

  return (
    <DropdownMenu open={open} onOpenChange={handleOpenChange}>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="outline"
          className={cn('min-h-9 !h-auto w-56 py-2 justify-between border-border/80 bg-background font-normal', className)}
          disabled={disabled}
          // 按钮文字来自 placeholder/选中项（运行时才知道），用 aria-label 保持稳定名称，并用 aria-describedby 向读屏播报当前选中项
          aria-label={placeholder}
          aria-describedby={selected ? valueId : undefined}
        >
          <span id={valueId} className={cn('min-w-0 whitespace-normal [overflow-wrap:anywhere] text-left', !selected && 'text-muted-foreground')}>
            {selected?.name ?? (value == null ? emptyLabel : placeholder)}
          </span>
          <FolderTree aria-hidden="true" className="ml-2 h-4 w-4 shrink-0 text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>

      <DropdownMenuContent
        align="start"
        collisionPadding={8}
        className={cn('fc-category-menu w-[var(--radix-dropdown-menu-trigger-width)] min-w-64 p-2', contentClassName)}
      >
        {allowClear && (
          <button
            type="button"
            aria-pressed={value == null}
            className={cn(
              'fc-category-row mb-1 flex w-full items-center rounded-md border border-border/70 bg-muted/20 px-3 py-1.5 text-left text-sm transition-colors hover:border-primary/30 hover:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              value == null && 'border-primary/40 bg-accent text-accent-foreground',
            )}
            onClick={() => {
              onChange(null)
              setExpandedPath([])
              setOpen(false)
            }}
            disabled={disabled}
          >
            {emptyLabel}
            {value == null && <Check className="ml-auto h-4 w-4 shrink-0" aria-hidden="true" />}
          </button>
        )}

        {breadcrumb.length > 0 && (
          <div className="fc-category-caption mb-2 rounded-md border border-border/60 bg-background/80 px-3 py-2 text-xs text-muted-foreground">
            当前路径：{breadcrumb.map(item => item.name).join(' / ')}
          </div>
        )}

        <div className="fc-category-caption mb-2 rounded-md border border-border/60 bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
          {leafOnly ? '默认显示一级分类，点击分类展开下级并选择末级分类' : '点击分类展开或收起下级，可直接点击右侧「选择」选中父分类'}
        </div>

        <div className="fc-category-options max-h-80 overflow-y-auto">
          {isLoading ? (
            <p className="px-3 py-4 text-center text-xs text-muted-foreground">正在加载分类…</p>
          ) : isError ? (
            <div className="flex items-center justify-between gap-2 px-3 py-3 text-xs text-destructive-ink">
              <span>分类加载失败</span>
              <Button type="button" size="sm" variant="ghost" onClick={() => void refetch()}>重试</Button>
            </div>
          ) : categoryTree.length === 0 ? (
            <p className="px-3 py-4 text-center text-xs text-muted-foreground">暂无分类</p>
          ) : (
            <CategoryAccordionLevel
              nodes={categoryTree}
              selectedId={value}
              leafOnly={leafOnly}
              expandedIds={expandedIds}
              onToggle={(cat) => {
                const path = findPathToCategory(categoryTree, cat.id)?.map(item => item.id) ?? [cat.id]
                setExpandedPath(prev =>
                  prev.length === path.length && prev.every((item, index) => item === path[index])
                    ? prev.slice(0, -1)
                    : path,
                )
              }}
              onSelect={(cat) => {
                onChange(cat.id)
                setOpen(false)
              }}
            />
          )}
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
