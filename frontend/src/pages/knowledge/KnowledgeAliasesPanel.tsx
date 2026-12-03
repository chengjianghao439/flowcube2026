import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Plus } from 'lucide-react'
import {
  createKnowledgeAliasApi,
  deleteKnowledgeAliasApi,
  listKnowledgeAliasesApi,
} from '@/api/knowledge'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import { EmptyState } from '@/components/shared/EmptyState'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import TableActionsMenu from '@/components/shared/TableActionsMenu'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { toast } from '@/lib/toast'
import type { FlatCategoryOption } from './knowledgeMeta'

interface Props {
  enabled: boolean
  canManage: boolean
  selectedCategoryId: number | null
  flatCategories: FlatCategoryOption[]
}

export function KnowledgeAliasesPanel({
  enabled,
  canManage,
  selectedCategoryId,
  flatCategories,
}: Props) {
  const qc = useQueryClient()
  const [aliasTerm, setAliasTerm] = useState('')
  const [canonicalTerm, setCanonicalTerm] = useState('')
  const [aliasCategoryId, setAliasCategoryId] = useState<string>('__all__')
  const [aliasNotes, setAliasNotes] = useState('')
  const [pendingDelete, setPendingDelete] = useState<{ id: number; label: string } | null>(null)

  const aliasesQuery = useQuery({
    queryKey: ['knowledge', 'aliases', selectedCategoryId],
    queryFn: () => listKnowledgeAliasesApi({ categoryId: selectedCategoryId }),
    enabled,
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

  return (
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
            <Label className="fc-field-label">关联分类（可选）</Label>
            <Select value={aliasCategoryId} onValueChange={setAliasCategoryId}>
              <SelectTrigger aria-label="简称映射关联分类">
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
            <Plus className="h-3.5 w-3.5" />
            新增映射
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
            <div key={i} className="h-10 animate-pulse rounded-[8px] bg-muted/60" />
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
          <table className="fc-report-table w-full min-w-[640px] border-collapse text-left">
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
                      <span className="inline-flex items-center whitespace-nowrap rounded-[5px] bg-accent px-1.5 py-0.5 text-[11.5px] font-medium text-accent-foreground">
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
          </table>
        </div>
      )}

      <ConfirmDialog
        open={pendingDelete != null}
        title="删除行业简称映射"
        description={
          pendingDelete
            ? `确定删除「${pendingDelete.label}」吗？删除后将同时移除检索索引，且无法恢复。`
            : ''
        }
        confirmText="确认删除"
        variant="destructive"
        loading={deleteAliasMutation.isPending}
        onConfirm={() => {
          if (pendingDelete) deleteAliasMutation.mutate(pendingDelete.id)
        }}
        onCancel={() => {
          if (!deleteAliasMutation.isPending) setPendingDelete(null)
        }}
      />
    </div>
  )
}
