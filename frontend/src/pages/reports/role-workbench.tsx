import { activeWorkRead } from '@/lib/workQueryOptions'
import { ReportRefresh } from '@/components/shared/ReportRefresh'
import { DailyWork } from '@/components/shared/DailyWork'
import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router-dom'
import { useWorkspaceSearchParams } from '@/hooks/useWorkspaceSearchParams'
import { PERMISSIONS } from '@/lib/permission-codes'
import PageHeader from '@/components/shared/PageHeader'
import { Button } from '@/components/ui/button'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { useWorkspaceStore } from '@/store/workspaceStore'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import type { RoleWorkbenchData, WorkbenchCard } from '@/api/reports'
import { getNotificationsApi, type NotificationItem } from '@/api/notifications'
import { listFulfillmentIssuesApi, runFulfillmentCommand, type FulfillmentIssue, type FulfillmentType } from '@/api/fulfillment'
import { getNotificationCategoryLabel, getReminderNotifications } from '@/lib/notifications'
import { useRoleWorkbench } from '@/hooks/useDashboard'
import { useActiveWorkspaceTab } from '@/hooks/useActiveWorkspaceTab'
import { formatDisplayDate, formatDisplayDateTime } from '@/lib/dateTime'
import { createRequestKey } from '@/lib/requestKey'
import { toast } from '@/lib/toast'
import { usePermission } from '@/hooks/usePermission'
import { canOpenWorkbenchPath } from '@/lib/workbench'

type Open = (path: string, title: string) => void
type JobSection = RoleWorkbenchData['sections'][number]
type ReadState = {
  data: unknown
  dataUpdatedAt: number
  error: unknown
  isError: boolean
  isFetching: boolean
  isPaused: boolean
  refetch: () => Promise<unknown>
}

const cardUnits: Record<string, string> = {
  'warehouse-pending-receive': '张收货订单',
  'warehouse-putaway': '张库存条码',
  'warehouse-print': '条打印任务',
  'sale-pending-ship': '张销售单',
  'sale-below-cost': '张销售单',
}
const cardFrame = 'rounded-lg border border-border bg-card'

function ReadFeedback({ title, query }: { title: string; query: ReadState }) {
  const retry = () => { void query.refetch() }
  if (query.isPaused) {
    return <p role="status" className="px-4 py-3 text-sm text-muted-foreground">
      网络暂不可用，恢复后继续读取{title}。{query.data ? '当前显示上次读取的内容。' : ''}
    </p>
  }
  if (query.isError && !query.data) {
    return <QueryErrorState error={query.error} onRetry={retry} title={title + '加载失败'} compact />
  }
  if (query.isError) {
    const updatedAt = new Date(query.dataUpdatedAt).toISOString()
    return <div role="alert" className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm text-warning-ink">
      <p>{title}刷新失败，当前显示上次读取的内容。上次更新 <time dateTime={updatedAt}>{formatDisplayDateTime(updatedAt)}</time>。</p>
      <Button type="button" size="sm" variant="outline" aria-label={'重试' + title} onClick={retry} disabled={query.isFetching}>重试</Button>
    </div>
  }
  if (query.isFetching) {
    return <p role="status" className="px-4 py-3 text-sm text-muted-foreground">
      {query.data ? '正在更新' : '正在加载'}{title}…
    </p>
  }
  return null
}

function Count({ card }: { card: WorkbenchCard }) {
  return <SoftStatusLabel tone="draft" className="shrink-0 whitespace-nowrap tabular-nums" label={`${card.count} ${cardUnits[card.key] ?? '项待办'}`} />
}

function JobGroup({ section, onOpen }: { section: JobSection; onOpen: Open }) {
  return (
    <section aria-label={section.title} className={cardFrame}>
      <div className="border-b border-border px-4 py-3">
        <h2 className="text-section-title">{section.title}</h2>
        <p className="mt-1 text-xs text-muted-foreground">{section.description}</p>
      </div>
      <div className="divide-y divide-border px-4">
        {section.cards.map(card => (
          <div key={card.key} className="py-3">
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
              <div className="min-w-0">
                <h3 className="text-sm font-semibold">{card.title}</h3>
                <p className="mt-0.5 text-xs text-muted-foreground">{card.description}</p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Count card={card} />
                {!card.items.some(item => item.path === card.path) &&
                  <Button size="sm" variant="outline" onClick={() => onOpen(card.path, card.title)}>{card.actionLabel}</Button>}
              </div>
            </div>
            {card.count > card.items.length && <p className="mt-2 text-xs text-muted-foreground">当前显示 {card.items.length} 条</p>}
            {card.items.length > 0 && (
              <ul className="mt-2 divide-y divide-border/60">
                {card.items.map((item, index) => (
                  // 同一收货单的不同打印任务分别呈现。
                  <li key={`${card.key}-${item.id}-${index}`}>
                    <button
                      type="button"
                      onClick={() => onOpen(item.path, item.title)}
                      className="flex w-full flex-wrap items-start justify-between gap-x-4 gap-y-1 rounded-md px-2 py-2 text-left hover:bg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
                    >
                      <span className="min-w-0">
                        <span className="flex flex-wrap items-center gap-2">
                          <span className="break-words text-sm font-medium text-primary">{item.title}</span>
                          {item.badge && <SoftStatusLabel label={item.badge} tone="info" />}
                        </span>
                        {item.subtitle && <span className="mt-0.5 block break-words text-xs leading-5 text-muted-foreground">{item.subtitle}</span>}
                      </span>
                      <span className="text-xs text-muted-foreground">{item.hint || (item.createdAt ? formatDisplayDateTime(item.createdAt) : '待处理')}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ))}
      </div>
    </section>
  )
}

function ReminderBlock({ items, query, onOpen }: { items: NotificationItem[]; query: ReadState; onOpen: Open }) {
  return (
    <section aria-label="财务与系统提醒" className={cardFrame}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
        <h2 className="text-section-title">财务与系统提醒</h2>
        {items.length > 0 && <SoftStatusLabel label={`${items.length} 类提醒`} tone="info" />}
      </div>
      <ReadFeedback title="财务与系统提醒" query={query} />
      {items.length === 0 && !!query.data && !query.isError && !query.isPaused && !query.isFetching &&
        <p className="px-4 py-4 text-sm text-muted-foreground">暂无待提醒事项</p>}
      {items.length > 0 && <ul className="divide-y divide-border/60 px-4">
        {items.map(item => (
          <li key={item.dedupeKey}>
            <button
              type="button"
              onClick={() => onOpen(item.path, item.text)}
              className="flex w-full flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-md px-2 py-3 text-left hover:bg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
            >
              <span className="min-w-0">
                <span className="block break-words text-sm font-medium text-primary">{item.text}</span>
                <span className="mt-0.5 block text-xs text-muted-foreground">{getNotificationCategoryLabel(item.category)}提醒</span>
              </span>
              {item.type === 'danger' && <SoftStatusLabel label="优先处理" tone="danger" />}
              {item.type === 'warning' && <SoftStatusLabel label="需关注" tone="warning" />}
            </button>
          </li>
        ))}
      </ul>}
    </section>
  )
}

const FULFILLMENT_DOC_LABEL: Record<FulfillmentType, string> = {
  sale: '销售',
  purchase: '采购',
  inbound: '入库',
  transfer: '调拨',
}

const FULFILLMENT_WRITE_PERM = {
  sale: PERMISSIONS.SALE_ORDER_UPDATE,
  purchase: PERMISSIONS.PURCHASE_ORDER_CREATE,
  inbound: PERMISSIONS.INBOUND_ORDER_SUBMIT,
  transfer: PERMISSIONS.TRANSFER_ORDER_CREATE,
} as const

type IssueFilter = 'all' | 'unassigned' | 'overdue' | 'due_soon' | 'mine'

export default function RoleWorkbenchPage() {
  const navigate = useNavigate()
  const [searchParams] = useWorkspaceSearchParams()
  const queryClient = useQueryClient()
  const addTab = useWorkspaceStore(s => s.addTab)
  const isActiveTab = useActiveWorkspaceTab()
  const { can } = usePermission()
  const workbench = useRoleWorkbench()
  const [issueFilter, setIssueFilter] = useState<IssueFilter>('all')
  const [issueDocType, setIssueDocType] = useState<FulfillmentType | ''>('')
  const [claimingId, setClaimingId] = useState<number | null>(null)
  const fulfillmentSectionRef = useRef<HTMLElement | null>(null)
  const focusFulfillment = searchParams.get('tab') === 'fulfillment'

  const canReadNotifications = can(PERMISSIONS.DASHBOARD_VIEW)
  const pollNotifications = isActiveTab && canReadNotifications
  const notifications = useQuery({
    queryKey: ['notifications'],
    queryFn: getNotificationsApi,
    ...activeWorkRead,
    enabled: pollNotifications,
    refetchInterval: pollNotifications ? 60_000 : false,
  })
  const fulfillmentIssues = useQuery({
    queryKey: ['workbench-fulfillment-issues', issueFilter, issueDocType],
    queryFn: ({ signal }) => listFulfillmentIssuesApi({
      filter: issueFilter,
      documentType: issueDocType || undefined,
      page: 1,
      pageSize: 100,
    }, signal),
    ...activeWorkRead,
    enabled: isActiveTab,
    refetchInterval: isActiveTab ? 60_000 : false,
  })

  useEffect(() => {
    if (focusFulfillment && fulfillmentSectionRef.current) {
      fulfillmentSectionRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }
  }, [focusFulfillment])

  const sections = [...(workbench.data?.sections ?? [])].sort((a, b) => a.priorityRank - b.priorityRank)
  const activeSections = sections
    .map(section => ({ ...section, cards: section.cards.filter(card => card.count > 0).sort((a, b) => a.priorityRank - b.priorityRank) }))
    .filter(section => section.cards.length > 0)
  const quietCards = sections.flatMap(section =>
    section.cards.filter(card => card.count === 0).map(card => ({ card, sectionTitle: section.title })),
  )
  const reminderItems = canReadNotifications
    ? getReminderNotifications(notifications.data?.items ?? []).filter(item => canOpenWorkbenchPath(item.path, can))
    : []
  const issueList = (fulfillmentIssues.data?.list ?? []).filter(item => !item.action_path || canOpenWorkbenchPath(item.action_path, can))
  const noReminders = canReadNotifications && !!notifications.data && !notifications.isError
    && !notifications.isPaused && !notifications.isFetching && reminderItems.length === 0
  const combineEmpty = noReminders && !!workbench.data && !workbench.isError && !workbench.isPaused
    && !workbench.isFetching && activeSections.length === 0
  const refreshing = workbench.isFetching || (canReadNotifications && notifications.isFetching) || fulfillmentIssues.isFetching

  function refresh() {
    void workbench.refetch()
    if (pollNotifications) void notifications.refetch()
    void fulfillmentIssues.refetch()
  }

  function openPath(path: string, title: string) {
    if (canOpenWorkbenchPath(path, can) && addTab({ key: path, title, path })) navigate(path)
  }

  const claimKeysRef = useRef<Map<string, string>>(new Map())

  async function handleClaimIssue(issue: FulfillmentIssue) {
    const slot = `${issue.id}:${issue.version}`
    let reqKey = claimKeysRef.current.get(slot)
    if (!reqKey) {
      reqKey = createRequestKey(`fulfillment.issue.claim.${issue.id}`)
      claimKeysRef.current.set(slot, reqKey)
    }
    setClaimingId(issue.id)
    try {
      await runFulfillmentCommand(
        issue.document_type,
        issue.document_id,
        { action: 'issue', issueId: issue.id, operation: 'claim', version: issue.version },
        reqKey,
      )
      claimKeysRef.current.delete(slot)
      toast.success('已认领该履约卡点')
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['workbench-fulfillment-issues'] }),
        queryClient.invalidateQueries({ queryKey: ['fulfillment'] }),
        queryClient.invalidateQueries({ queryKey: ['document-activity'] }),
      ])
    } catch (e) {
      toast.error((e as { message?: string })?.message || '认领失败，请稍后重试')
    } finally {
      setClaimingId(null)
    }
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="待办中心"
        description="按岗位查看待办与需要关注的事项。"
        actions={<ReportRefresh busy={refreshing} disabled={!isActiveTab} onRefresh={refresh} />}
      />

      <section
        ref={fulfillmentSectionRef}
        aria-label="采销履约卡点池"
        className={`${cardFrame} ${focusFulfillment ? 'ring-2 ring-primary/40' : ''}`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div>
            <h2 className="text-section-title">采销履约卡点池</h2>
            <p className="mt-0.5 text-xs text-muted-foreground">跟踪缺货、逾期采购、待上架与超期交付。</p>
          </div>
          {fulfillmentIssues.data && (
            <SoftStatusLabel
              label={`共 ${fulfillmentIssues.data.pagination.total} 条`}
              tone={fulfillmentIssues.data.pagination.total > 0 ? 'warning' : 'success'}
            />
          )}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 px-4 py-2">
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="卡点状态筛选">
            {([
              { key: 'all', label: '全部未处理' },
              { key: 'unassigned', label: '待认领' },
              { key: 'overdue', label: '已超时' },
              { key: 'due_soon', label: '临期' },
              { key: 'mine', label: '我负责' },
            ] as const).map(opt => (
              <Button
                key={opt.key}
                type="button"
                size="sm"
                variant={issueFilter === opt.key ? 'default' : 'outline'}
                onClick={() => setIssueFilter(opt.key)}
              >
                {opt.label}
              </Button>
            ))}
          </div>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="单据类型筛选">
            {([
              { key: '', label: '全部单据' },
              { key: 'sale', label: '销售' },
              { key: 'purchase', label: '采购' },
              { key: 'inbound', label: '入库' },
              { key: 'transfer', label: '调拨' },
            ] as const).map(opt => (
              <Button
                key={opt.key || 'all-doc'}
                type="button"
                size="sm"
                variant={issueDocType === opt.key ? 'secondary' : 'ghost'}
                onClick={() => setIssueDocType(opt.key)}
              >
                {opt.label}
              </Button>
            ))}
          </div>
        </div>
        <ReadFeedback title="采销履约卡点" query={fulfillmentIssues} />
        {issueList.length === 0 && !!fulfillmentIssues.data && !fulfillmentIssues.isError && !fulfillmentIssues.isFetching && (
          <p className="px-4 py-4 text-sm text-muted-foreground">当前筛选下暂无未处理履约卡点。</p>
        )}
        {issueList.length > 0 && (
          <ul className="divide-y divide-border/60 px-4">
            {issueList.map(issue => (
              <li key={issue.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <SoftStatusLabel label={FULFILLMENT_DOC_LABEL[issue.document_type] ?? issue.document_type} tone="info" />
                    <span className="text-sm font-medium text-foreground">{issue.title}</span>
                    {issue.documentNo && <span className="font-mono text-xs text-muted-foreground">{issue.documentNo}</span>}
                    {issue.overdue === 1 && <SoftStatusLabel label="已超时" tone="danger" />}
                    {issue.overdue !== 1 && issue.dueSoon === 1 && <SoftStatusLabel label="临期" tone="warning" />}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {issue.reason}
                    {issue.partyName ? ` · ${issue.partyName}` : ''}
                    {issue.warehouseName ? ` · ${issue.warehouseName}` : ''}
                    {issue.ownerName ? ` · 负责人：${issue.ownerName}` : ' · 待认领'}
                    {issue.due_at ? ` · 截止：${formatDisplayDate(issue.due_at)}` : ''}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {!issue.owner_id && can(FULFILLMENT_WRITE_PERM[issue.document_type]) && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={claimingId === issue.id}
                      onClick={() => void handleClaimIssue(issue)}
                    >
                      {claimingId === issue.id ? '认领中…' : '认领'}
                    </Button>
                  )}
                  {issue.action_path && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => openPath(issue.action_path, issue.documentNo || issue.title)}
                    >
                      前往处理
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
        {fulfillmentIssues.data && fulfillmentIssues.data.pagination.total > issueList.length && issueList.length > 0 && (
          <p className="border-t border-border/60 px-4 py-2 text-xs text-muted-foreground">
            当前展示前 {issueList.length} 条（总计 {fulfillmentIssues.data.pagination.total} 条），可按单据类型或状态进一步筛选。
          </p>
        )}
      </section>

      <div aria-label="岗位待办" className="space-y-3">
        {(workbench.isError || workbench.isPaused || workbench.isFetching) &&
          <div className={cardFrame}><ReadFeedback title="岗位待办" query={workbench} /></div>}
        {activeSections.map(section => <JobGroup key={section.key} section={section} onOpen={openPath} />)}
        {!activeSections.length && workbench.data && !workbench.isError && !workbench.isPaused && !workbench.isFetching &&
          <p className={cardFrame + ' px-4 py-4 text-sm text-muted-foreground'}>暂无岗位待办{combineEmpty && '，暂无财务与系统提醒'}</p>}
      </div>

      {canReadNotifications && !combineEmpty && <ReminderBlock items={reminderItems} query={notifications} onOpen={openPath} />}

      {quietCards.length > 0 && (
        <details className={cardFrame}>
          <summary className="cursor-pointer rounded-lg px-4 py-3 text-sm font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring">零待办类别（{quietCards.length} 类）</summary>
          <ul className="divide-y divide-border/60 border-t border-border px-4">
            {quietCards.map(({ card, sectionTitle }) => (
              <li key={card.key} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                <span><strong>{card.title}</strong><span className="ml-2 text-xs text-muted-foreground">{sectionTitle}</span></span>
                <div className="flex flex-wrap items-center gap-2"><Count card={card} /><Button size="sm" variant="outline" onClick={() => openPath(card.path, card.title)}>{card.actionLabel}</Button></div>
              </li>
            ))}
          </ul>
        </details>
      )}

      <DailyWork />
    </div>
  )
}
