import { useMemo, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import TableActionsMenu from '@/components/shared/TableActionsMenu'
import { usePermission } from '@/hooks/usePermission'
import { approvalSource, approvalNavigationPath, pendingApprovalRowKey, pendingApprovalProgress, pendingApprovalTime, pendingApprovalAmountLabel, pendingApprovalAmount } from '@/lib/approvalBusiness'
import { useWorkspaceStore } from '@/store/workspaceStore'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { OrderStatusFilter } from '@/components/shared/OrderStatusFilter'
import { Button } from '@/components/ui/button'
import { useNavigate } from 'react-router-dom'
import PageHeader from '@/components/shared/PageHeader'
import DataTable from '@/components/shared/DataTable'
import ListSummary from '@/components/shared/ListSummary'
import { usePendingApprovals } from '@/hooks/useApprovals'
import { formatDisplayDateTime } from '@/lib/dateTime'
import type { PendingApproval } from '@/types/approval'
import type { TableColumn } from '@/types'

export default function ApprovalPendingPage() {
  const navigate = useNavigate()
  const { can } = usePermission()
  const [bizTypeFilter, setBizTypeFilter] = useState('')
  const { data, isLoading, isFetching, isError, error, refetch } = usePendingApprovals(1, 200, 'all')

  const list = useMemo(
    () => (data?.list ?? []).map(row => ({ ...row, entryKey: pendingApprovalRowKey(row) })),
    [data?.list],
  )
  const docTypeOptions = useMemo(() => {
    const counts = new Map<string, { label: string; count: number }>()
    for (const row of list) {
      const existing = counts.get(row.bizType)
      if (existing) existing.count += 1
      else counts.set(row.bizType, { label: approvalSource(row.bizType, row.bizId, can).label, count: 1 })
    }
    return [
      { value: '', label: `全部（${list.length}）` },
      ...Array.from(counts.entries()).map(([value, info]) => ({ value, label: `${info.label}（${info.count}）` })),
    ]
  }, [list, can])
  const effectiveFilter = bizTypeFilter && docTypeOptions.some(o => o.value === bizTypeFilter) ? bizTypeFilter : ''
  const filteredList = useMemo(
    () => (effectiveFilter ? list.filter(row => row.bizType === effectiveFilter) : list),
    [list, effectiveFilter],
  )
  const total = data?.pagination.total ?? 0
  function openSource(row: PendingApproval) {
    const source = approvalSource(row.bizType, row.bizId, can)
    if (!isFetching && !isError && source.path) navigate(approvalNavigationPath(source.path, useWorkspaceStore.getState().tabs))
  }

  const columns: TableColumn<PendingApproval>[] = [
    {
      key: 'bizType',
      title: '单据类型',
      width: 130,
      render: (_, row) => approvalSource(row.bizType, row.bizId, can).label,
    },
    {
      key: 'no',
      title: '单据号',
      width: 180,
      render: (_, row) => (
        <button
          type="button"
          className="rounded-sm text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:text-muted-foreground disabled:no-underline"
          disabled={isFetching || isError || !approvalSource(row.bizType, row.bizId, can).path}
          title={approvalSource(row.bizType, row.bizId, can).reason || undefined}
          onClick={() => openSource(row)}
        >
          {row.no || `#${row.bizId}`}
        </button>
      ),
    },
    { key: 'title', title: '事由', render: (v) => (v ? String(v) : '—') },
    {
      key: 'applicantName',
      title: '申请/制单人',
      width: 100,
    },
    {
      key: 'amount',
      title: '金额',
      width: 120,
      align: 'right',
      render: (_v, row) => <div className="text-right tabular-nums"><span className="font-medium">{pendingApprovalAmount(row)}</span><p className="text-xs text-muted-foreground">{pendingApprovalAmountLabel(row)}</p></div>,
    },
    {
      key: 'currentStep',
      title: '审批进度',
      width: 110,
      render: (_, row) => pendingApprovalProgress(row),
    },
    {
      key: 'createdAt',
      title: '时间',
      width: 160,
      render: (_, row) => { const time = pendingApprovalTime(row); return <div>{time.label}<p className="tabular-nums">{time.value ? formatDisplayDateTime(time.value) : '未记录'}</p></div> },
    },
    {
      key: 'id',
      title: '操作',
      width: 110,
      render: (_, row) => (
        <div className="space-y-1"><TableActionsMenu primaryVariant="outline" primaryLabel="去审批"
          primaryDisabled={isFetching || isError || !approvalSource(row.bizType, row.bizId, can).path}
          onPrimaryClick={() => openSource(row)} items={[]} />
        {approvalSource(row.bizType, row.bizId, can).reason && <p className="text-xs text-muted-foreground">{approvalSource(row.bizType, row.bizId, can).reason}</p>}
        </div>
      ),
    },
  ]

  return (
    <div className="space-y-4">
      <PageHeader
        title="待我审批"
        description={!isError && data && !isFetching && data.truncated ? <span role="status">仅显示前 {list.length.toLocaleString()} 条，共 {total.toLocaleString()} 条，待办未全部读取；请先处理现有待办后刷新。</span> : '核对待办申请并进入原单处理。'}
        actions={
          <Button variant="outline" disabled={isFetching} onClick={() => void refetch()} className="gap-1.5">
            <RefreshCw className={`h-3.5 w-3.5 ${isFetching ? 'motion-safe:animate-spin' : ''}`} aria-hidden />
            {isFetching ? '刷新中…' : '刷新'}
          </Button>
        }
      />
      {!isError && list.length > 0 && docTypeOptions.length > 1 && (
        <div className="fc-filter-bar">
          <div className="sample-status-strip">
            <OrderStatusFilter label="单据类型筛选" value={effectiveFilter} options={docTypeOptions} onChange={setBizTypeFilter} />
          </div>
        </div>
      )}
      {isError ? <QueryErrorState error={error} onRetry={() => void refetch()} title="审批待办读取失败" /> : <>
      <DataTable fluid columnStorageKey="approvals-pending" scrollLabel="审批待办表格"
        columns={columns}
        data={isError ? [] : filteredList}
        loading={isLoading}
        isFetching={isFetching}
        rowKey="entryKey"
        virtualized
        preserveFocus
        emptyText={filteredList.length === 0 && !isLoading ? (effectiveFilter ? '当前单据类型下没有待审批单据' : '没有待你审批的单据') : undefined}
      />
      {data && !isFetching && !data.truncated && <ListSummary total={effectiveFilter ? filteredList.length : total} />}
      </>}
    </div>
  )
}
