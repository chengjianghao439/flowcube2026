import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Activity,
  CheckCircle2,
  Filter,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  ThumbsDown,
  XCircle,
} from 'lucide-react'
import {
  listAssistantAuditLogsApi,
  listFeedbackQueueApi,
  reviewFeedbackApi,
  type AssistantFeedbackRecord,
} from '@/api/assistant'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { EmptyState } from '@/components/shared/EmptyState'
import { QueryChips } from '@/components/shared/QueryChips'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { ReportTable } from '@/components/shared/ReportTable'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import type { StatusTone } from '@/lib/statusTone'
import { formatDisplayDateTime } from '@/lib/dateTime'
import { toast } from '@/lib/toast'

const STATUS_BADGE: Record<string, { label: string; tone: StatusTone }> = {
  ok: { label: '成功', tone: 'success' },
  proposed: { label: '生成确认卡', tone: 'info' },
  recovered: { label: '结果恢复', tone: 'info' },
  rejected: { label: '已取消', tone: 'draft' },
  denied: { label: '权限拦截', tone: 'warning' },
  error: { label: '报错', tone: 'danger' },
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}

export function AgentAuditLogsPanel({ enabled }: { enabled: boolean }) {
  const queryClient = useQueryClient()
  const [statusFilter, setStatusFilter] = useState<string>('all')
  const [toolFilter, setToolFilter] = useState('')
  const [sessionFilter, setSessionFilter] = useState<string>('')
  const [days, setDays] = useState<number>(7)

  const auditQuery = useQuery({
    queryKey: ['assistant', 'audit-logs', statusFilter, toolFilter, sessionFilter, days],
    queryFn: () => listAssistantAuditLogsApi({
      status: statusFilter === 'all' ? undefined : statusFilter,
      toolName: toolFilter.trim() || undefined,
      sessionId: sessionFilter || undefined,
      days,
      limit: 120,
    }),
    enabled,
  })

  const feedbackQuery = useQuery({
    queryKey: ['knowledge', 'feedback-queue', 'pending-down'],
    queryFn: () => listFeedbackQueueApi({ status: 'pending', rating: 'down', limit: 8 }),
    enabled,
  })

  const reviewMutation = useMutation({
    mutationFn: ({ id, action, lessonContent }: { id: number; action: 'adopt_global' | 'dismiss'; lessonContent?: string }) =>
      reviewFeedbackApi(id, { action, lessonContent }),
    onSuccess: (_data, vars) => {
      toast.success(vars.action === 'adopt_global' ? '已沉淀为全局业务经验提示' : '已忽略该条反馈')
      void queryClient.invalidateQueries({ queryKey: ['knowledge', 'feedback-queue'] })
      if (vars.action === 'adopt_global') {
        void queryClient.invalidateQueries({ queryKey: ['knowledge', 'global-experiences'] })
      }
    },
    onError: (err: Error) => {
      toast.error(err.message || '操作失败')
    },
  })

  const logs = useMemo(() => auditQuery.data?.logs ?? [], [auditQuery.data])
  const summary = auditQuery.data?.summary ?? null
  const pendingDownList = useMemo<AssistantFeedbackRecord[]>(
    () => (Array.isArray(feedbackQuery.data) ? feedbackQuery.data : []),
    [feedbackQuery.data],
  )

  const kpi = useMemo(() => {
    if (summary) {
      return {
        totalCalls: summary.totalCalls,
        successRate: summary.successRate != null ? `${summary.successRate}%` : '—',
        deniedCount: summary.deniedCount,
        errorCount: summary.errorCount,
        avgMs: summary.avgDurationMs,
        p95Ms: summary.p95DurationMs,
        totalTokens: summary.totalInputTokens + summary.totalOutputTokens,
        inputTokens: summary.totalInputTokens,
        outputTokens: summary.totalOutputTokens,
        totalSessions: summary.totalSessions,
      }
    }
    const total = logs.length
    const okCount = logs.filter(l => ['ok', 'proposed', 'recovered'].includes(l.status)).length
    const durs = logs.map(l => Number(l.durationMs || 0)).sort((a, b) => a - b)
    return {
      totalCalls: total,
      successRate: total ? `${((okCount / total) * 100).toFixed(1)}%` : '—',
      deniedCount: logs.filter(l => l.status === 'denied').length,
      errorCount: logs.filter(l => l.status === 'error').length,
      avgMs: total ? Math.round(durs.reduce((s, d) => s + d, 0) / total) : 0,
      p95Ms: durs.length ? durs[Math.min(durs.length - 1, Math.floor(durs.length * 0.95))] : 0,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalSessions: 0,
    }
  }, [logs, summary])

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="rounded-lg border border-border bg-card p-3">
          <div className="text-xs text-muted-foreground">近 {days} 天工具调用 · 成功率</div>
          <div className="flex items-baseline gap-2 mt-0.5">
            <span className="text-lg font-semibold tabular-nums text-foreground">{kpi.totalCalls}</span>
            <span className="text-xs font-medium text-success-ink tabular-nums">{kpi.successRate}</span>
          </div>
          {kpi.totalSessions > 0 && (
            <div className="text-xs text-muted-foreground mt-0.5 tabular-nums">活跃对话 {kpi.totalSessions} 个</div>
          )}
        </div>

        <div className="rounded-lg border border-border bg-card p-3">
          <div className="text-xs text-muted-foreground">工具响应耗时（均值 / P95）</div>
          <div className="text-lg font-semibold tabular-nums text-foreground mt-0.5">
            {kpi.avgMs} ms
            <span className="text-xs font-normal text-muted-foreground ml-1.5">/ P95 {kpi.p95Ms} ms</span>
          </div>
        </div>

        <div className="rounded-lg border border-border bg-card p-3">
          <div className="text-xs text-muted-foreground">近 {days} 天 Token 消耗</div>
          <div className="text-lg font-semibold tabular-nums text-foreground mt-0.5">{formatTokens(kpi.totalTokens)}</div>
          <div className="text-xs text-muted-foreground mt-0.5 tabular-nums">
            输入 {formatTokens(kpi.inputTokens)} · 输出 {formatTokens(kpi.outputTokens)}
          </div>
        </div>

        <div className="rounded-lg border border-border bg-card p-3">
          <div className="text-xs text-muted-foreground">权限拦截 / 异常报错</div>
          <div className="text-lg font-semibold tabular-nums mt-0.5">
            <span className="text-warning-ink">{kpi.deniedCount}</span>
            <span className="text-muted-foreground mx-1">/</span>
            <span className="text-destructive-ink">{kpi.errorCount}</span>
          </div>
        </div>
      </div>

      {/* 高频工具分布快捷筛选 */}
      {summary?.topTools && summary.topTools.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <span className="text-muted-foreground mr-1">高频工具：</span>
          {summary.topTools.map(t => {
            const active = toolFilter === t.toolName
            return (
              <button
                key={t.toolName}
                type="button"
                aria-pressed={active}
                onClick={() => setToolFilter(active ? '' : t.toolName)}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  active
                    ? 'bg-primary text-primary-foreground border-primary'
                    : 'bg-card hover:bg-muted/60 text-foreground border-border'
                }`}
              >
                <span className="font-mono text-xs">{t.toolName}</span>
                <span className="tabular-nums opacity-80">{t.calls}次 · {t.avgMs}ms</span>
                {t.errorCount > 0 && (
                  <span className={active ? 'text-primary-foreground underline font-medium' : 'text-destructive-ink font-medium'}>
                    ({t.errorCount}错)
                  </span>
                )}
              </button>
            )
          })}
        </div>
      )}

      {/* 点踩反馈 → 轨迹排查与一键沉淀全局经验 */}
      {feedbackQuery.isError ? (
        <QueryErrorState
          compact
          title="员工点踩反馈加载失败"
          error={feedbackQuery.error}
          onRetry={() => void feedbackQuery.refetch()}
        />
      ) : pendingDownList.length > 0 && (
        <div className="rounded-lg border border-warning/30 bg-warning/10 p-3 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-warning-ink">
              <ThumbsDown className="h-3.5 w-3.5" aria-hidden="true" />
              <span>待处理员工点踩反馈（{pendingDownList.length} 条）— 可直查对话工具轨迹或一键沉淀为全局经验</span>
            </div>
          </div>
          <div className="space-y-1.5">
            {pendingDownList.map(fb => (
              <div
                key={fb.id}
                className="rounded-md border border-warning/25 bg-card px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    <span className="font-medium text-foreground">{fb.userName || `员工#${fb.userId}`}</span>
                    <span>·</span>
                    <span className="tabular-nums">{formatDisplayDateTime(fb.createdAt)}</span>
                    {fb.issueType && (
                      <SoftStatusLabel tone="warning" className="px-1.5 py-0.5 text-xs">
                        {fb.issueType}
                      </SoftStatusLabel>
                    )}
                  </div>
                  <div className="text-foreground break-words" title={fb.userQuery || ''}>
                    问：{fb.userQuery || '（未记录原提问）'}
                  </div>
                  {fb.correctionNote && (
                    <div className="text-warning-ink font-medium">纠偏：{fb.correctionNote}</div>
                  )}
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  {fb.conversationId && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-7 text-xs"
                      onClick={() => setSessionFilter(fb.conversationId || '')}
                    >
                      <Filter className="h-3 w-3 mr-1" aria-hidden="true" />
                      查对话轨迹
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant="default"
                    className="h-7 text-xs"
                    disabled={reviewMutation.isPending || !fb.correctionNote?.trim()}
                    title={!fb.correctionNote?.trim() ? '该反馈未填写纠偏说明，请到「反馈与经验」页补充后再采纳' : undefined}
                    onClick={() => reviewMutation.mutate({
                      id: fb.id,
                      action: 'adopt_global',
                      lessonContent: fb.correctionNote || undefined,
                    })}
                  >
                    <Sparkles className="h-3 w-3 mr-1" aria-hidden="true" />
                    {reviewMutation.isPending && reviewMutation.variables?.id === fb.id && reviewMutation.variables?.action === 'adopt_global'
                      ? '采纳中…'
                      : '采纳为全局经验'}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-7 text-xs text-muted-foreground"
                    disabled={reviewMutation.isPending}
                    onClick={() => reviewMutation.mutate({ id: fb.id, action: 'dismiss' })}
                  >
                    {reviewMutation.isPending && reviewMutation.variables?.id === fb.id && reviewMutation.variables?.action === 'dismiss'
                      ? '忽略中…'
                      : '忽略'}
                  </Button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Input
          value={toolFilter}
          onChange={e => setToolFilter(e.target.value)}
          placeholder="按工具名筛选（如 sale.create_draft）"
          aria-label="按工具名筛选"
          className="h-9 w-64"
        />
        <Select value={statusFilter} onValueChange={setStatusFilter}>
          <SelectTrigger className="h-9 w-36" aria-label="调用状态">
            <SelectValue placeholder="状态" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">全部状态</SelectItem>
            <SelectItem value="ok">成功</SelectItem>
            <SelectItem value="proposed">生成确认卡</SelectItem>
            <SelectItem value="rejected">已取消</SelectItem>
            <SelectItem value="denied">权限拦截</SelectItem>
            <SelectItem value="error">报错</SelectItem>
            <SelectItem value="recovered">结果恢复</SelectItem>
          </SelectContent>
        </Select>
        <Select value={String(days)} onValueChange={v => setDays(Number(v))}>
          <SelectTrigger className="h-9 w-28" aria-label="统计天数">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="1">近 1 天</SelectItem>
            <SelectItem value="7">近 7 天</SelectItem>
            <SelectItem value="30">近 30 天</SelectItem>
          </SelectContent>
        </Select>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => {
            void auditQuery.refetch()
            void feedbackQuery.refetch()
          }}
          disabled={auditQuery.isFetching}
          className="h-9"
        >
          <RefreshCw className={`h-3.5 w-3.5 mr-1.5 ${auditQuery.isFetching ? 'motion-safe:animate-spin' : ''}`} aria-hidden="true" />
          刷新
        </Button>
      </div>

      {sessionFilter && (
        <QueryChips
          chips={[{ key: 'session', text: `对话：${sessionFilter.slice(0, 8)}…`, onClear: () => setSessionFilter('') }]}
          onClearAll={() => setSessionFilter('')}
        />
      )}

      {auditQuery.isError ? (
        <QueryErrorState error={auditQuery.error} onRetry={() => void auditQuery.refetch()} />
      ) : auditQuery.isLoading ? (
        <div className="rounded-lg border border-border bg-card p-4 space-y-2.5">
          {Array.from({ length: 6 }).map((_, idx) => (
            <div key={idx} className="h-8 rounded bg-muted/60 motion-safe:animate-pulse" />
          ))}
        </div>
      ) : logs.length === 0 ? (
        <EmptyState
          icon={<Activity className="h-8 w-8" aria-hidden="true" />}
          title="暂无小满工具调用审计记录"
          description="员工与小满对话调用业务工具后，将在此实时展示耗时、权限拦截与报错明细。"
        />
      ) : (
        <div className="rounded-lg border border-border bg-card overflow-x-auto">
          <ReportTable className="text-xs">
            <thead>
              <tr>
                <th className="px-3 py-2 text-left">时间</th>
                <th className="px-3 py-2 text-left">员工</th>
                <th className="px-3 py-2 text-left">工具</th>
                <th className="px-3 py-2 text-left">级别</th>
                <th className="px-3 py-2 text-left">状态</th>
                <th className="px-3 py-2 text-right">耗时</th>
                <th className="px-3 py-2 text-left">错误/备注</th>
              </tr>
            </thead>
            <tbody>
              {logs.map(row => {
                const badge = STATUS_BADGE[row.status] || { label: row.status, tone: 'draft' as StatusTone }
                return (
                  <tr key={row.id}>
                    <td className="px-3 py-2 whitespace-nowrap text-muted-foreground tabular-nums">
                      {formatDisplayDateTime(row.createdAt)}
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap text-foreground">{row.userName || `#${row.userId}`}</td>
                    <td className="px-3 py-2 font-mono text-xs text-foreground">{row.toolName}</td>
                    <td className="px-3 py-2 text-foreground">{row.riskTier}</td>
                    <td className="px-3 py-2">
                      <SoftStatusLabel tone={badge.tone} className="inline-flex items-center gap-1">
                        {row.status === 'ok' && <CheckCircle2 className="h-3 w-3" aria-hidden="true" />}
                        {row.status === 'denied' && <ShieldAlert className="h-3 w-3" aria-hidden="true" />}
                        {row.status === 'error' && <XCircle className="h-3 w-3" aria-hidden="true" />}
                        {badge.label}
                      </SoftStatusLabel>
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums text-muted-foreground">{row.durationMs}ms</td>
                    <td className="px-3 py-2 max-w-xs break-words text-muted-foreground" title={row.errorMessage || ''}>
                      {row.errorCode ? `[${row.errorCode}] ` : ''}{row.errorMessage || '—'}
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
}
