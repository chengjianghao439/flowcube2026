import { useState } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import type { Category } from '@/types/categories'

export interface FinderCategorySidebarProps {
  categories: Category[]
  selectedId: number | null
  onSelect: (category: { id: number; name: string } | null) => void
  compact?: boolean
  readable?: boolean
  loading?: boolean
  error?: boolean
  onRetry?: () => void
  showInactiveBadge?: boolean
}

function CategoryTreeNodes({
  nodes,
  selectedId,
  onSelect,
  depth = 0,
  compact = false,
  showInactiveBadge = false,
}: {
  nodes: Category[]
  selectedId: number | null
  onSelect: (category: { id: number; name: string }) => void
  depth?: number
  compact?: boolean
  showInactiveBadge?: boolean
}) {
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set())
  return (
    <div className="space-y-0.5">
      {nodes.map(node => {
        const isSelected = selectedId === node.id
        const isExpanded = expanded.has(node.id)
        return (
          <div key={node.id}>
            <div
              className={cn(
                'flex items-center rounded-md pr-2 transition-colors',
                isSelected ? 'bg-primary/[0.08] font-medium text-primary' : 'text-muted-foreground hover:bg-muted/70 hover:text-foreground',
              )}
              style={{ paddingLeft: depth * 12 }}
            >
              {node.children?.length ? (
                <button
                  type="button"
                  aria-label={`${isExpanded ? '收起' : '展开'}${node.name}`}
                  aria-expanded={isExpanded}
                  className="shrink-0 rounded p-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => setExpanded(prev => {
                    const next = new Set(prev)
                    if (next.has(node.id)) next.delete(node.id)
                    else next.add(node.id)
                    return next
                  })}
                >
                  {isExpanded
                    ? <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                    : <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />}
                </button>
              ) : (
                <span className="w-[26px] shrink-0" />
              )}
              <button
                type="button"
                aria-pressed={isSelected}
                title={node.name}
                className={cn(
                  'min-w-0 flex-1 whitespace-normal [overflow-wrap:anywhere] rounded text-left text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  compact ? 'py-1.5' : 'py-2',
                )}
                onClick={() => onSelect({ id: node.id, name: node.name })}
              >
                {node.name}
              </button>
              {showInactiveBadge && node.status === 0 && (
                <span className="ml-1 shrink-0 text-xs text-muted-foreground">停用分类</span>
              )}
            </div>
            {!!node.children?.length && isExpanded && (
              <CategoryTreeNodes
                nodes={node.children}
                selectedId={selectedId}
                onSelect={onSelect}
                depth={depth + 1}
                compact={compact}
                showInactiveBadge={showInactiveBadge}
              />
            )}
          </div>
        )
      })}
    </div>
  )
}

/** 商品/成套配件选品弹窗共用的左侧分类树筛选栏。 */
export function FinderCategorySidebar({
  categories,
  selectedId,
  onSelect,
  compact = false,
  readable = true,
  loading = false,
  error = false,
  onRetry,
  showInactiveBadge = false,
}: FinderCategorySidebarProps) {
  return (
    <aside
      aria-label="商品分类"
      className={cn(
        'shrink-0 overflow-y-auto border-r bg-muted/10',
        compact ? 'w-32 px-2 py-2 lg:w-44' : 'w-36 px-3 py-3 lg:w-52',
      )}
    >
      <p className="mb-2 px-2 text-xs font-medium text-muted-foreground">商品分类</p>
      <button
        type="button"
        aria-pressed={selectedId == null}
        className={cn(
          'mb-1 w-full rounded-md px-2.5 text-left text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
          compact ? 'py-1.5' : 'py-2',
          selectedId == null ? 'bg-primary/[0.08] text-primary' : 'text-foreground hover:bg-muted/70',
        )}
        onClick={() => onSelect(null)}
      >
        全部分类
      </button>
      {!readable ? (
        <p className="px-2 py-3 text-xs text-muted-foreground">当前没有分类查看权限</p>
      ) : error ? (
        <div className="px-2 py-3 text-xs text-destructive-ink">
          分类加载失败
          {onRetry && <Button size="sm" variant="ghost" onClick={onRetry}>重试分类</Button>}
        </div>
      ) : loading ? (
        <p className="px-2 py-3 text-xs text-muted-foreground">正在加载分类…</p>
      ) : categories.length > 0 ? (
        <CategoryTreeNodes
          nodes={categories}
          selectedId={selectedId}
          onSelect={cat => onSelect(cat)}
          compact={compact}
          showInactiveBadge={showInactiveBadge}
        />
      ) : (
        <p className="px-2 py-3 text-xs text-muted-foreground">暂无分类</p>
      )}
    </aside>
  )
}
