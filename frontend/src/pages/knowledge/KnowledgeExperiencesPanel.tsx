import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Plus } from 'lucide-react'
import {
  createGlobalExperienceApi,
  deleteExperienceApi,
  listExperiencesApi,
  listFeedbackQueueApi,
  reviewFeedbackApi,
  toggleExperienceStatusApi,
} from '@/api/assistant'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import { EmptyState } from '@/components/shared/EmptyState'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import TableActionsMenu, { type TableActionItem } from '@/components/shared/TableActionsMenu'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { formatDisplayDateTime } from '@/lib/dateTime'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'

interface Props {
  enabled: boolean
  canManage: boolean
}

export function KnowledgeExperiencesPanel({ enabled, canManage }: Props) {
  const qc = useQueryClient()
  const [newExpKeywords, setNewExpKeywords] = useState('')
  const [newExpLesson, setNewExpLesson] = useState('')
  const [pendingDelete, setPendingDelete] = useState<{ id: number; label: string } | null>(null)

  const feedbackQueueQuery = useQuery({
    queryKey: ['knowledge', 'feedback-queue'],
    queryFn: () => listFeedbackQueueApi({ status: 'pending', rating: 'down', limit: 50 }),
    enabled: canManage,
  })

  const globalExperiencesQuery = useQuery({
    queryKey: ['knowledge', 'global-experiences'],
    queryFn: async () => (await listExperiencesApi()).filter(r => r.scope === 'global'),
    enabled: enabled && canManage,
  })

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

  if (!canManage) return null

  const pendingFeedbackCount = (feedbackQueueQuery.data ?? []).length

  return (
    <div className="space-y-6">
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
                    忽略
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
                    采纳为全员经验
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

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
            <Plus className="h-3.5 w-3.5" />
            新增全局经验
          </Button>
        </form>

        {globalExperiencesQuery.isError ? (
          <QueryErrorState
            error={globalExperiencesQuery.error}
            onRetry={() => void globalExperiencesQuery.refetch()}
            title="经验库读取失败"
            compact
          />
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
            <table className="fc-report-table w-full min-w-[640px] border-collapse text-left">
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
            </table>
          </div>
        )}
      </section>

      <ConfirmDialog
        open={pendingDelete != null}
        title="删除公司经验规则"
        description={
          pendingDelete
            ? `确定删除「${pendingDelete.label}」吗？删除后将同时移除检索索引，且无法恢复。`
            : ''
        }
        confirmText="确认删除"
        variant="destructive"
        loading={deleteExpMutation.isPending}
        onConfirm={() => {
          if (pendingDelete) deleteExpMutation.mutate(pendingDelete.id)
        }}
        onCancel={() => {
          if (!deleteExpMutation.isPending) setPendingDelete(null)
        }}
      />
    </div>
  )
}
