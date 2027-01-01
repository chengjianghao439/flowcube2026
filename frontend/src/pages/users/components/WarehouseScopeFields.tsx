import { useId, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { selectionIssue, type ScopeDraft, type WarehouseReview } from '@/lib/userWarehouseReview'
import type { Warehouse } from '@/types/warehouses'

interface Props {
  scope: WarehouseReview
  choices: Warehouse[]
  draft: ScopeDraft
  disabled: boolean
  onChange: (next: ScopeDraft) => void
}

export function WarehouseScopeFields({ scope, choices, draft, disabled, onChange }: Props) {
  const name = useId()
  const [search, setSearch] = useState('')
  const keyword = search.trim().toLowerCase()
  const visible = !keyword ? choices : choices.filter(w => [w.name, w.code].some(value => value?.toLowerCase().includes(keyword)))
  const removed = scope.warehouses.filter(w => w.deleted && draft.selected.has(w.warehouseId))
  const count = draft.selected.size - removed.length
  const hidden = keyword ? count - visible.filter(w => draft.selected.has(w.id)).length : 0
  const issue = selectionIssue(draft, choices)
  const setMode = (all: boolean) => onChange({ ...draft, all, confirmed: false })

  function toggle(id: number, checked: boolean) {
    const selected = new Set(draft.selected)
    if (checked) selected.add(id)
    else selected.delete(id)
    onChange({ ...draft, selected })
  }

  return (
    <fieldset disabled={disabled} className="min-w-0 space-y-3 text-sm">
      <legend className="sr-only">仓库范围</legend>
      <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
        <label className="flex cursor-pointer items-center gap-2">
          <input className="size-4 accent-primary" type="radio" name={name} checked={!draft.all} onChange={() => setMode(false)} />
          限定仓库
        </label>
        <label className="flex cursor-pointer items-center gap-2 has-[:disabled]:cursor-not-allowed has-[:disabled]:text-muted-foreground">
          <input className="size-4 accent-primary" type="radio" name={name} disabled={!scope.canGrantAll} checked={draft.all} onChange={() => setMode(true)} />
          不限仓
        </label>
        {!scope.canGrantAll && <span className="text-xs text-muted-foreground">只能分配自己可访问的仓库</span>}
        {!draft.all && <span className="ml-auto text-xs text-muted-foreground tabular-nums">已选 {count} 个仓库</span>}
      </div>
      {draft.all ? (
        scope.unrestricted ? (
          <p className="text-muted-foreground">当前账号可在岗位权限内访问全部仓库，包括以后新增的仓库。</p>
        ) : (
          <div className="space-y-3 rounded-md border border-warning/30 bg-warning/10 p-3 text-warning-ink">
            <p>保存后，此账号可在岗位权限内访问现有和以后新增的全部仓库。</p>
            <label className="flex cursor-pointer items-center gap-2 font-medium">
              <input className="size-4 accent-primary" type="checkbox" checked={draft.confirmed}
                onChange={e => onChange({ ...draft, confirmed: e.target.checked })} />
              我确认允许此账号访问全部仓库
            </label>
          </div>
        )
      ) : (
        <>
          {removed.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/30 bg-warning/10 p-3 text-warning-ink">
              <p className="min-w-0 flex-1 break-words">{removed.map(w => w.warehouseName).join('、')}</p>
              <Button variant="outline" size="sm" onClick={() => {
                const selected = new Set(draft.selected)
                removed.forEach(w => selected.delete(w.warehouseId))
                onChange({ ...draft, selected })
              }}>移除失效项</Button>
            </div>
          )}
          {(choices.length > 6 || search) && (
            <div className="space-y-2">
              <div className="flex items-center gap-2">
                <Input aria-label="搜索仓库名称或编码" placeholder="搜索仓库名称或编码" value={search} onChange={e => setSearch(e.target.value)} />
                {search && <Button variant="ghost" size="sm" onClick={() => setSearch('')}>清空搜索</Button>}
              </div>
              {hidden > 0 && <p role="status" className="text-xs text-muted-foreground">另有 {hidden} 个已选仓库未显示</p>}
            </div>
          )}
          {visible.length ? (
            <div className="grid max-h-[36vh] grid-cols-1 gap-2 overflow-y-auto p-0.5 sm:grid-cols-2">
              {visible.map(w => (
                <label key={w.id} className="flex min-w-0 cursor-pointer items-center gap-2 rounded-md border border-border px-3 py-2.5 has-[:checked]:border-primary/40 has-[:checked]:bg-accent">
                  <input type="checkbox" className="size-4 shrink-0 accent-primary" checked={draft.selected.has(w.id)}
                    onChange={e => toggle(w.id, e.target.checked)} />
                  <span className="min-w-0 flex-1 break-words">{w.name}</span>
                  {!w.isActive && <SoftStatusLabel tone="warning" label="已停用" />}
                  {w.code && <span className="max-w-[38%] break-all text-xs text-muted-foreground">{w.code}</span>}
                </label>
              ))}
            </div>
          ) : (
            <p className="text-muted-foreground">{keyword ? '没有匹配的仓库，原选择已保留。' : '暂无可分配的仓库。'}</p>
          )}
          {issue && !removed.length && <p role="status" className="text-sm text-warning-ink">{issue}</p>}
        </>
      )}
    </fieldset>
  )
}
