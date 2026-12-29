import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { IconButton } from '@/components/shared/IconButton'
import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useNavigate } from 'react-router-dom'
import { Bell, AlertTriangle, AlertCircle, Info, CheckCircle2, ChevronRight } from 'lucide-react'
import { getNotificationsApi } from '@/api/notifications'
import { getNotificationCategoryLabel, normalizeNotifications, type NotificationEntry } from '@/lib/notifications'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { Button } from '@/components/ui/button'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { resolveRoutePermission } from '@/router/routeDefinitions'

/** 按 type 映射 lucide 图标（后端 icon 字段是 emoji，前端统一改用图标） */
const TYPE_ICON: Record<string, React.ComponentType<{ className?: string }>> = {
  danger: AlertTriangle,
  warning: AlertCircle,
  info: Info,
}
/** 语义色：danger 红 / warning 琥珀 / info 蓝 —— 表达通知的严重程度（行底色 + 图标） */
const TYPE_STYLE: Record<string, { icon: string; row: string }> = {
  danger:  { icon: 'text-destructive-ink', row: 'bg-destructive/5 hover:bg-destructive/10' },
  warning: { icon: 'text-warning-ink', row: 'bg-warning/5 hover:bg-warning/10' },
  info:    { icon: 'text-primary', row: 'bg-primary/5 hover:bg-primary/10' },
}

export default function NotificationBell() {
  const [open, setOpen] = useState(false)
  const navigate = useNavigate()
  const { can } = usePermission()
  const canView = can(PERMISSIONS.DASHBOARD_VIEW)

  const { data, isError, isPending, isFetching, refetch } = useQuery({
    queryKey: ['notifications'],
    queryFn: getNotificationsApi,
    enabled: canView,
    refetchInterval: 60000, // 每分钟刷新
  })

  if (!canView) return null

  const items = normalizeNotifications(data?.items ?? [])
    .map(item => item.path === '/approvals' ? { ...item, path: '/approvals/pending' } : item)
    .filter(item => {
      const required = resolveRoutePermission(item.path.split('?')[0])
      return required !== undefined && can(required)
    })
  const total = items.length
  // 按优先级分组：危险（type=danger）优先展示，其次 warning，最后 info
  const sorted = [...items].sort((a, b) => {
    const rank = { danger: 0, warning: 1, info: 2 } as Record<string, number>
    return (rank[a.type] ?? 3) - (rank[b.type] ?? 3)
  })

  const renderItem = (item: NotificationEntry) => {
    const Icon = TYPE_ICON[item.type] || Info
    const style = TYPE_STYLE[item.type] || TYPE_STYLE.info
    return (
      <button
        key={item.dedupeKey}
        type="button"
        onClick={() => { setOpen(false); navigate(item.path) }}
        className={`w-full text-left px-4 py-3 transition-colors flex items-start gap-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [@media(max-height:640px)]:py-2 ${style.row}`}
      >
        <Icon className={`size-4 shrink-0 mt-0.5 ${style.icon}`} aria-hidden="true" />
        <span className="min-w-0 flex-1">
          <span className="text-sm font-medium text-foreground leading-snug block">{item.text}</span>
          {item.category && (
            <SoftStatusLabel
              label={getNotificationCategoryLabel(item.category)}
              tone="info"
              className="mt-1"
            />
          )}
        </span>
        <ChevronRight className="size-3.5 text-muted-foreground shrink-0 mt-1" aria-hidden="true" />
      </button>
    )
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
      <IconButton
        icon={Bell}
        label={`通知中心${total > 0 ? `，${total} 条待处理` : ''}${isError ? '，通知未更新' : ''}`}
        className="relative h-9 w-9 rounded-[8px] text-muted-foreground hover:text-foreground"
        badge={total > 0 ? (
          <span className="absolute -top-0.5 -right-0.5 min-w-[18px] h-[18px] bg-destructive text-destructive-foreground text-xs rounded-[6px] flex items-center justify-center px-1 font-bold leading-none tabular-nums">
            {total > 99 ? '99+' : total}
          </span>
        ) : undefined}
      />

      </PopoverTrigger>
      <PopoverContent align="end" className="flex max-h-[var(--radix-popover-content-available-height)] w-[420px] max-w-[calc(100vw-2rem)] flex-col overflow-hidden rounded-lg p-0" aria-label="通知中心">
            {/* 头部 */}
            <div className="flex shrink-0 items-center justify-between px-4 py-3 border-b bg-muted/20">
              <div className="flex items-center gap-2">
                <Bell className="size-4 text-muted-foreground" aria-hidden="true" />
                <h3 className="font-semibold text-sm">通知中心</h3>
              </div>
              {total > 0 && (
                <span className="text-xs text-muted-foreground">
                  <span className="font-semibold text-destructive-ink tabular-nums">{total}</span> 条待处理
                </span>
              )}
            </div>

            {isError && sorted.length > 0 && (
              <div role="alert" className="flex shrink-0 items-center justify-between gap-2 border-b bg-warning/10 px-4 py-2 text-sm text-warning-ink">
                <span>刷新失败，显示上次读取的事项</span>
                <Button type="button" variant="outline" size="sm" disabled={isFetching} onClick={() => void refetch()}>
                  {isFetching ? '刷新中' : '重试'}
                </Button>
              </div>
            )}
            {/* 内容 */}
            {isError && sorted.length === 0 ? (
              <div role="alert" className="space-y-2 py-8 text-center">
                <p className="text-sm text-destructive-ink">通知读取失败</p>
                <Button type="button" variant="outline" size="sm" disabled={isFetching} onClick={() => void refetch()}>{isFetching ? '刷新中' : '重试'}</Button>
              </div>
            ) : isPending ? (
              <p className="py-8 text-center text-sm text-muted-foreground" role="status">正在加载通知…</p>
            ) : sorted.length === 0 ? (
              <div className="py-12 text-center">
                <CheckCircle2 className="mx-auto size-8 text-success-ink mb-2" aria-hidden="true" />
                <p className="text-sm font-medium text-foreground">暂无待处理事项</p>
                <p className="mt-0.5 text-xs text-muted-foreground">此处仅显示你有权限查看的事项。</p>
              </div>
            ) : (
              <div role="region" aria-label="待处理通知" tabIndex={0} className="min-h-0 max-h-[60vh] divide-y divide-border/60 overflow-y-auto overscroll-contain [scrollbar-gutter:stable] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                {sorted.map(renderItem)}
              </div>
            )}

            {/* 尾部 */}
            <div className="flex shrink-0 items-center justify-center gap-1.5 px-4 py-2 border-t text-xs text-muted-foreground">
              <span className="inline-block size-1.5 rounded-full bg-success" />
              每分钟自动刷新
            </div>
      </PopoverContent>
    </Popover>
  )
}
