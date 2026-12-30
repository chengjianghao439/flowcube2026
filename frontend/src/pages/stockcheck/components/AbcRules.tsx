import { useId, type ReactNode } from 'react'
import { EditModeBadge, UnsavedBadge } from '@/components/shared/EditModeBadge'
import { FilterCard } from '@/components/shared/FilterCard'
import { OrderFieldError } from '@/components/shared/OrderFieldError'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { ReportTable } from '@/components/shared/ReportTable'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { activeTone } from '@/lib/statusTone'
import { ABC_TONE, validPositiveInt } from '../abc.model'
import { changed, type RuleInput, type useCycleRules } from '../abc.rules'

type Editor = ReturnType<typeof useCycleRules>

function ruleSummary(row: RuleInput, local: boolean) {
  return `${row.intervalDays} 天 · ${row.batchLimit} 个 · ${row.enabled ? '启用' : '停用'}` +
    (local ? (row.isOverride ? ' · 本仓覆盖' : ' · 继承默认') : '')
}

function RuleConflict({ editor, local }: { editor: Editor; local: boolean }) {
  const { differences, original, reading, saving } = editor
  return <div role="alert" className="space-y-3 rounded-lg border border-warning/30 bg-warning/10 p-4 text-sm">
    <p className="font-medium text-warning-ink">盘点规则已更新</p>
    {differences.map(row => {
      const old = original.find(r => r.abcClass === row.abcClass)
      return <div key={row.abcClass} className="grid gap-1 sm:grid-cols-[4rem_1fr_1fr]">
        <span className="font-medium">{row.abcClass} 类</span>
        <span className="text-muted-foreground">原规则　{old ? ruleSummary(old, local) : '无'}</span>
        <span>最新规则　{ruleSummary(row, local)}</span>
      </div>
    })}
    <p>载入最新规则会丢弃本机草稿。保留修改时，未改字段采用最新值，核对后再保存。</p>
    <div className="flex flex-wrap gap-2">
      <Button size="sm" variant="outline" disabled={reading || saving} onClick={editor.cancel}>载入最新规则</Button>
      <Button size="sm" variant="outline" disabled={reading || saving} onClick={editor.rebase}>保留我的修改</Button>
    </div>
  </div>
}

export function AbcRules({ warehouseId, warehouseSelect, editor }: {
  warehouseId: number; warehouseSelect: ReactNode; editor: Editor
}) {
  const { query, globalPolicy, rows, original, editingNow, dirty, saving, invalid, patch } = editor
  const errorId = useId()
  const local = warehouseId > 0
  function numberCell(r: RuleInput, key: 'intervalDays' | 'batchLimit', label: string) {
    const bad = !validPositiveInt(r[key])
    return <td className="px-4 py-2 text-right tabular-nums">
      {editingNow ? <Input aria-label={`${r.abcClass} 类${label}`} type="number" inputMode="numeric" min={1} max={4294967295}
        aria-invalid={bad} aria-describedby={bad ? errorId : undefined} value={r[key]}
        onChange={event => patch(r.abcClass, { [key]: event.target.value })} className="ml-auto h-9 w-28 text-right tabular-nums" />
        : r[key]}
    </td>
  }
  return <div className="space-y-4">
    <FilterCard>
      {warehouseSelect}
      {!local && globalPolicy.isError && <Button size="sm" variant="outline" onClick={() => void globalPolicy.refetch()}>重试权限读取</Button>}
      {editingNow && <EditModeBadge />}
      <UnsavedBadge show={dirty} />
      <div className="ml-auto flex flex-wrap gap-2">
        {editingNow || dirty ? <>
          <Button variant="outline" disabled={saving} onClick={editor.cancel}>取消编辑</Button>
          {editingNow && <Button disabled={!editor.canSave} onClick={editor.submit}>{saving ? '保存中…' : '保存修改'}</Button>}
        </> : query.data && editor.canEdit && <Button variant="outline" disabled={editor.reading || !rows.length || saving} onClick={editor.start}>编辑规则</Button>}
      </div>
    </FilterCard>
    {query.isError && <div role="alert"><QueryErrorState
      title={query.data ? '分批盘点规则刷新失败，当前保留上次读取的规则与本地修改' : '分批盘点规则加载失败'}
      error={query.error} onRetry={() => void query.refetch()} compact
    /></div>}
    {query.isLoading && <p role="status" className="text-sm text-muted-foreground">正在加载分批盘点规则…</p>}
    {editingNow && editor.conflict && <RuleConflict editor={editor} local={local} />}
    {editingNow && invalid && <OrderFieldError id={errorId}>盘点周期和单次上限必须是有效的正整数</OrderFieldError>}
    {query.data && <div className="overflow-x-auto rounded-lg border border-border bg-card">
      <ReportTable className="w-full min-w-[620px] text-sm">
        <thead>
          <tr>
            <th className="px-4 py-2 text-left">档位</th>
            <th className="px-4 py-2 text-right">盘点周期（天）</th>
            <th className="px-4 py-2 text-right">单次上限（SKU）</th>
            <th className="px-4 py-2 text-center">启用</th>
            {local && <th className="px-4 py-2 text-left">来源</th>}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => {
            const willOverride = editingNow && !r.isOverride && changed(r, original[i])
            return <tr key={r.abcClass}>
              <td className="px-4 py-3"><SoftStatusLabel label={r.abcClass + ' 类'} tone={ABC_TONE[r.abcClass] ?? 'info'} /></td>
              {numberCell(r, 'intervalDays', '盘点周期（天）')}
              {numberCell(r, 'batchLimit', '单次上限（SKU）')}
              <td className="px-4 py-3 text-center">
                {editingNow
                  ? <input type="checkbox" checked={r.enabled} onChange={event => patch(r.abcClass, { enabled: event.target.checked })}
                    className="h-4 w-4 align-middle accent-primary" aria-label={r.abcClass + ' 类启用'} />
                  : <SoftStatusLabel label={r.enabled ? '启用' : '停用'} tone={activeTone(r.enabled)} />}
              </td>
              {local && <td className="px-4 py-3">
                <SoftStatusLabel label={willOverride ? '保存后覆盖' : r.isOverride ? '本仓覆盖' : '继承默认'}
                  tone={willOverride ? 'warning' : r.isOverride ? 'success' : 'draft'} />
              </td>}
            </tr>
          })}
        </tbody>
      </ReportTable>
    </div>}
  </div>
}
