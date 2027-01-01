import { activeWorkRead } from '@/lib/workQueryOptions'
import { AppliedDateRange } from '@/components/shared/AppliedDateRange'
import { isInboundDraftEditable } from './inboundDraftEditable'
import { useContext } from 'react'
import { TabPathContext } from '@/components/layout/TabPathContext'
import { useVisibleQuery } from '@/hooks/useVisibleQuery'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { blocksInboundRead, inboundReadTitle } from './readState'
import { OrderStatusFilter } from '@/components/shared/OrderStatusFilter'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
/**
 * 收货订单列表（采购入库 / inbound_tasks）
 * 路由：/inbound-tasks
 */
import { useEffect, useMemo, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { QueryChips } from '@/components/shared/QueryChips'
import PageHeader from '@/components/shared/PageHeader'
import { Button } from '@/components/ui/button'
import TableActionsMenu from '@/components/shared/TableActionsMenu'
import { InboundTaskStatus } from './InboundTaskStatus'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import { getInboundTasksApi } from '@/api/inbound-tasks'
import {
  INBOUND_STATUS_LABEL,
  type InboundTask,
} from '@/types/inbound-tasks'
import DataTable from '@/components/shared/DataTable'
import ListSummary from '@/components/shared/ListSummary'
import type { TableColumn } from '@/types'
import { useWorkspaceStore } from '@/store/workspaceStore'
import { useSubmitInboundTask, useCancelInbound, useVoidInboundReceipt } from '@/hooks/useInboundTasks'
import { useActiveWorkspaceTab } from '@/hooks/useActiveWorkspaceTab'
import { toast } from '@/lib/toast'
import { formatDisplayDateTime, defaultRangeYmds } from '@/lib/dateTime'
import { downloadExport } from '@/lib/exportDownload'
import { readStringParam, upsertSearchParams } from '@/lib/urlSearchParams'
import CloseReceivingDialog from './CloseReceivingDialog'
import InboundTaskQueryDialog, { type InboundTaskQueryValues } from './InboundTaskQueryDialog'

const STATUS_LABELS: Record<string, string> = INBOUND_STATUS_LABEL as unknown as Record<string, string>

/** 首次打开收货订单页时默认筛选的天数窗口（最近一周） */
const DEFAULT_RANGE_DAYS = 7


export default function InboundTasksPage() {
  // 2026-09-17 验收修复（G-10）：新建收货订单按钮按权限渲染
  const { can } = usePermission()
  const navigate = useNavigate()
  const addTab = useWorkspaceStore(s => s.addTab)
  const tabPath = useContext(TabPathContext)
  const [locationParams, setSearchParams] = useSearchParams()
  const searchParams = tabPath ? new URLSearchParams(tabPath.split('?')[1] || '') : locationParams
  const [queryOpen, setQueryOpen] = useState(false)
  const submitMut = useSubmitInboundTask()
  const cancelMut = useCancelInbound()
  const voidReceiptMut = useVoidInboundReceipt()
  const [closeTargetId, setCloseTargetId] = useState<number | null>(null)

  const [confirmState, setConfirmState] = useState<{
    open: boolean
    title: string
    description: string
    confirmText?: string
    variant?: 'default' | 'destructive'
    onConfirm: () => void
  }>({ open: false, title: '', description: '', onConfirm: () => {} })

  function openConfirm(
    title: string,
    description: string,
    onConfirm: () => void,
    options?: { confirmText?: string; variant?: 'default' | 'destructive' },
  ) {
    setConfirmState({ open: true, title, description, onConfirm, confirmText: options?.confirmText, variant: options?.variant })
  }
  function closeConfirm() {
    setConfirmState(s => ({ ...s, open: false }))
  }

  // ── 当前生效的筛选（全部存于 URL 参数，刷新/分享可保留） ──
  const keyword       = readStringParam(searchParams, 'keyword')
  const remark        = readStringParam(searchParams, 'remark')
  const operatorId    = Number(searchParams.get('operatorId') || '') || null
  const operatorName  = readStringParam(searchParams, 'operatorName')
  const statusFilter  = readStringParam(searchParams, 'status')
  const productId     = Number(searchParams.get('productId') || '') || null
  const productCode   = readStringParam(searchParams, 'productCode')
  const productName   = readStringParam(searchParams, 'productName')
  const supplierId    = Number(searchParams.get('supplierId') || '') || null
  const supplierName  = readStringParam(searchParams, 'supplierName')
  const warehouseId   = Number(searchParams.get('warehouseId') || '') || null
  const warehouseName = readStringParam(searchParams, 'warehouseName')
  const startDate     = readStringParam(searchParams, 'startDate')
  const endDate       = readStringParam(searchParams, 'endDate')
  // 用户没填日期时按默认窗口（最近一周）筛选。默认值在「构造查询」这一层兜底，
  // 不依赖下面那个只跑一次的 effect——否则是否带默认窗口取决于页签是否已挂载过，
  // 同一入口两次打开范围不同（2026-09-16 用户确认 7 天是既定规则，任何入口都要一致）。
  // range=all 是「清空」写下的显式意图（看全部），不再套默认。
  const rangeAll = searchParams.get('range') === 'all'
  const defaultRange = useMemo(() => defaultRangeYmds(DEFAULT_RANGE_DAYS), [])
  const effectiveStartDate = startDate || (rangeAll ? '' : defaultRange.start)
  const effectiveEndDate = endDate || (rangeAll ? '' : defaultRange.end)

  const isActiveTab = useActiveWorkspaceTab()
  const PAGE_SIZE = 200
  // 收货现场变化频繁，标签页常驻挂载时若不轮询容易停留在打开时的陈旧进度
  const { data, isLoading, error, refetch } = useVisibleQuery({
    queryKey: ['inbound-tasks', { keyword, remark, operatorId, statusFilter, productId, supplierId, warehouseId, startDate: effectiveStartDate, endDate: effectiveEndDate }],
    queryFn: ({ signal }) => getInboundTasksApi({
      page: 1,
      pageSize: PAGE_SIZE,
      keyword,
      remark: remark || undefined,
      operatorId: operatorId || undefined,
      status: statusFilter ? +statusFilter : undefined,
      productId: productId || undefined,
      supplierId: supplierId || undefined,
      warehouseId: warehouseId || undefined,
      startDate: effectiveStartDate || undefined,
      endDate: effectiveEndDate || undefined,
    }, { signal, skipGlobalError: true }),
    ...activeWorkRead,
    enabled: isActiveTab,
    refetchInterval: isActiveTab ? 20_000 : false,
  })
  const total = data?.pagination?.total ?? 0

  function updateParams(updates: Record<string, string | number | null | undefined>) {
    setSearchParams(upsertSearchParams(searchParams, updates))
  }

  // 首次打开：把默认窗口写进 URL（便于分享与回看）。筛选兜底在构造查询处，
  // 所以即使这个 effect 没跑（页签已挂载），范围也一致。
  useEffect(() => {
    if (isActiveTab && !startDate && !endDate && searchParams.get('range') !== 'all') {
      setSearchParams(upsertSearchParams(searchParams, { startDate: defaultRange.start, endDate: defaultRange.end }), { replace: true })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 默认日期仅在列表首次激活写入；刷新不重置已应用条件。
  }, [])

  function openDetail(row: InboundTask) {
    const path = `/inbound-tasks/${row.id}`
    addTab({ key: path, title: row.taskNo, path })
    navigate(path)
  }

  function openPurchase(purchaseOrderId: number, purchaseOrderNo: string) {
    const path = `/purchase/${purchaseOrderId}`
    addTab({ key: path, title: purchaseOrderNo, path })
    navigate(path)
  }

  // 导出参数（与列表当前筛选保持一致）
  const exportParams = {
    ...(keyword ? { keyword } : {}),
    ...(remark ? { remark } : {}),
    ...(operatorId ? { operatorId: String(operatorId) } : {}),
    ...(statusFilter ? { status: statusFilter } : {}),
    ...(productId ? { productId: String(productId) } : {}),
    ...(supplierId ? { supplierId: String(supplierId) } : {}),
    ...(warehouseId ? { warehouseId: String(warehouseId) } : {}),
    ...(effectiveStartDate ? { startDate: effectiveStartDate } : {}),
    ...(effectiveEndDate ? { endDate: effectiveEndDate } : {}),
  }

  // 查询弹窗初始值
  const initialQuery: InboundTaskQueryValues = {
    keyword, remark, operatorId, operatorName, status: statusFilter,
    productId, productCode, productName,
    supplierId, supplierName,
    warehouseId, warehouseName,
    startDate: effectiveStartDate, endDate: effectiveEndDate,
  }

  function applyQuery(v: InboundTaskQueryValues) {
    updateParams({
      keyword: v.keyword || null,
      remark: v.remark || null,
      operatorId: v.operatorId || null,
      operatorName: v.operatorName || null,
      status: v.status || null,
      productId: v.productId || null,
      productCode: v.productCode || null,
      productName: v.productName || null,
      supplierId: v.supplierId || null,
      supplierName: v.supplierName || null,
      warehouseId: v.warehouseId || null,
      warehouseName: v.warehouseName || null,
      startDate: v.startDate || null,
      endDate: v.endDate || null,
      // 弹窗里清空日期＝明确要看全部；设了日期则清掉 range 标记
      range: (!v.startDate && !v.endDate) ? 'all' : null,
      page: 1, // 筛选变化回到第一页
    })
    setQueryOpen(false)
  }

  function clearAll() {
    updateParams({
      keyword: null, remark: null, operatorId: null, operatorName: null, status: null,
      productId: null, productCode: null, productName: null,
      supplierId: null, supplierName: null,
      warehouseId: null, warehouseName: null,
      startDate: null, endDate: null,
      // 显式声明「看全部」：否则「没有日期」会被默认窗口接管，清空之后又只剩最近一周
      range: 'all',
      page: 1,
    })
  }

  // 当前生效筛选摘要（可逐项移除）
  const chips = [
    keyword && { key: 'keyword', label: `单号：${keyword}`, onRemove: () => updateParams({ keyword: null, page: 1 }) },
    supplierId && { key: 'supplier', label: `供应商：${supplierName || supplierId}`, onRemove: () => updateParams({ supplierId: null, supplierName: null, page: 1 }) },
    remark && { key: 'remark', label: `备注：${remark}`, onRemove: () => updateParams({ remark: null, page: 1 }) },
    operatorId && { key: 'operator', label: `操作人：${operatorName || operatorId}`, onRemove: () => updateParams({ operatorId: null, operatorName: null, page: 1 }) },
    warehouseId && { key: 'warehouse', label: `仓库：${warehouseName || warehouseId}`, onRemove: () => updateParams({ warehouseId: null, warehouseName: null, page: 1 }) },
    productId && { key: 'product', label: `商品：${productName || productId}`, onRemove: () => updateParams({ productId: null, productCode: null, productName: null, page: 1 }) },
  ].filter(Boolean) as { key: string; label: string; onRemove: () => void }[]

  const columns: TableColumn<InboundTask>[] = [
    {
      key: 'taskNo',
      title: '收货单号',
      width: 142,
      minWidth: 142,
      noWrap: true,
      render: (_, task) => (
        <button type="button" className="max-w-full whitespace-normal [overflow-wrap:anywhere] rounded text-left font-medium text-primary hover:underline focus-visible:outline focus-visible:outline-ring"
          onClick={() => openDetail(task)}>{task.taskNo}</button>
      ),
    },
    {
      key: 'purchaseOrderNo',
      title: '采购来源',
      width: 144,
      minWidth: 132,
      noWrap: true,
      render: (_, task) => {
        if (task.purchaseOrderId && task.purchaseOrderNo && can(PERMISSIONS.PURCHASE_ORDER_VIEW)) {
          return (
            <button
              type="button"
              className="max-w-full whitespace-normal [overflow-wrap:anywhere] rounded text-left font-mono text-xs text-primary hover:underline focus-visible:outline focus-visible:outline-ring"
              onClick={() => openPurchase(task.purchaseOrderId!, task.purchaseOrderNo!)}
            >
              {task.purchaseOrderNo}
            </button>
          )
        }
        if (task.purchaseOrderNo) {
          return <span className="font-mono text-xs text-muted-foreground">{task.purchaseOrderNo}</span>
        }
        return <span className="text-muted-foreground">—</span>
      },
    },
    {
      key: 'supplierName',
      title: '供应商',
      width: 128,
      minWidth: 112,
      render: v => {
        const text = String(v ?? '')
        return text
          ? <span className="block min-w-0 whitespace-normal [overflow-wrap:anywhere] " title={text}>{text}</span>
          : <span className="whitespace-nowrap text-muted-foreground">—</span>
      },
    },
    {
      key: 'status',
      title: '状态',
      width: 112,
      minWidth: 112,
      render: (_, row) => <InboundTaskStatus task={row} onView={() => openDetail(row)} />,
    },
    {
      key: 'warehouseName',
      title: '仓库',
      width: 90,
      minWidth: 90,
      render: v => {
        const text = String(v ?? '')
        return text
          ? <span className="block min-w-0 whitespace-normal [overflow-wrap:anywhere] " title={text}>{text}</span>
          : <span className="whitespace-nowrap text-muted-foreground">—</span>
      },
    },
    {
      key: 'operatorName',
      title: '经办人',
      width: 90,
      minWidth: 90,
      noWrap: true,
      render: v => String(v ?? '') || '—',
    },
    {
      key: 'createdAt',
      title: '创建时间',
      width: 150,
      minWidth: 150,
      noWrap: true,
      render: v => <span className="tabular-nums">{formatDisplayDateTime(v)}</span>,
    },
    {
      key: 'remark',
      title: '备注', expandableText: true,
      width: 92,
      minWidth: 80,
      render: v => v
        ? <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere] text-muted-foreground" title={String(v)}>{v as string}</span>
        : <span className="text-muted-foreground">—</span>,
    },
    {
      key: 'id',
      title: '操作',
      width: 136,
      minWidth: 136,
      render: (_, row) => {
        const task = row as InboundTask
        const items = []
        if (!error && isActiveTab && can(PERMISSIONS.INBOUND_ORDER_UPDATE) && isInboundDraftEditable(task)) {
          items.push({ label: '编辑', onClick: () => {
            if (!isInboundDraftEditable(task) || !can(PERMISSIONS.INBOUND_ORDER_UPDATE)) return
            const path = `/inbound-tasks/${task.id}/edit`
            addTab({ key: path, title: `编辑 ${task.taskNo}`, path }); navigate(path)
          } })
        }
        if (can(PERMISSIONS.INBOUND_ORDER_SUBMIT) && task.receiptStatus?.key === 'draft') {
          items.push({
            label: '提交到 PDA',
            onClick: () => {
              submitMut.mutate(task.id, {
                onSuccess: () => toast.success('已提交到 PDA'),
                onError: (error: unknown) => toast.error((error as { response?: { data?: { message?: string } } })?.response?.data?.message ?? '提交失败'),
              })
            },
          })
        }
        if (can(PERMISSIONS.PRINT_JOB_VIEW)) items.push({
          label: can(PERMISSIONS.PRINT_JOB_REPRINT) ? '查看打印 / 补打' : '查看打印记录',
          onClick: () => {
            const path = `/settings/barcode-print-query?category=inbound&inboundTaskId=${task.id}`
            addTab({ key: path, title: '条码打印查询', path })
            navigate(path)
          },
        })
        if (can(PERMISSIONS.INBOUND_ORDER_CANCEL) && task.status === 2) {
          items.push({
            label: '结束本次收货',
            separatorBefore: true,
            afterMenuClose: true,
            onClick: () => setCloseTargetId(task.id),
          })
        }
        if (can(PERMISSIONS.INBOUND_ORDER_VOID_RECEIPT) && (task.status === 2 || task.status === 3 || task.status === 4)) {
          items.push({
            label: '撤回收货',
            destructive: true,
            separatorBefore: task.status !== 2,
            afterMenuClose: true,
            onClick: () => openConfirm(
              '撤回收货',
              '整单撤回后：已扫码的库存条码将全部作废、恢复为待收货状态，可重新扫码收货。'
              + (task.status === 4
                ? '该收货订单已完成并自动结算过应付，撤回后会一并反冲已入库的库存、冲销已生成的应付记录，若关联采购单因此已自动完成，也会退回"已提交"状态。'
                : '')
              + '若库存条码已被后续拣货、拆分或调拨等动作动过，将无法撤回，请改用库存盘点处理差异。此操作请谨慎确认。',
              () => voidReceiptMut.mutate(task.id, {
                onSuccess: () => { toast.success('已撤回收货，恢复为待收货'); closeConfirm() },
                onError: (error: unknown) => toast.error((error as { response?: { data?: { message?: string } } })?.response?.data?.message ?? '撤回失败'),
              }),
              { confirmText: '确定撤回', variant: 'destructive' },
            ),
            disabled: voidReceiptMut.isPending,
          })
        }
        if (can(PERMISSIONS.INBOUND_ORDER_CANCEL) && task.status === 1) {
          items.push({
            label: '取消',
            destructive: true,
            separatorBefore: true,
            afterMenuClose: true,
            onClick: () => openConfirm(
              '取消收货订单',
              '确定取消该收货订单？取消后需重新创建收货订单才能继续收货。',
              () => cancelMut.mutate(task.id, {
                onSuccess: () => { toast.success('已取消'); closeConfirm() },
                onError: () => toast.error('取消失败'),
              }),
              { confirmText: '确定取消', variant: 'destructive' },
            ),
            disabled: cancelMut.isPending,
          })
        }
        return (
          <div className="flex justify-start whitespace-nowrap">
            <TableActionsMenu menuHeading={task.taskNo}
              primaryLabel="详情"
              onPrimaryClick={() => openDetail(task)}
              primaryVariant="outline"
              items={items.map(item => ({ ...item, disabled: !!error || ('disabled' in item && item.disabled) }))}
            />
          </div>
        )
      },
    },
  ]

  return (
    <div className="space-y-4">
      <PageHeader
        title="收货订单"
        description="核对到货、收货与上架进度。"
        actions={
          <>
            <Button
              variant="outline"
              onClick={() => downloadExport('/export/inbound-tasks', exportParams).catch(e => toast.error((e as Error).message))}
            >
              导出 Excel
            </Button>
            <Button variant="outline" onClick={() => setQueryOpen(true)}>查询</Button>
            {can(PERMISSIONS.INBOUND_ORDER_CREATE) && <Button
              onClick={() => {
                const path = '/inbound-tasks/new'
                addTab({ key: path, title: '新建收货订单', path })
                navigate(path)
              }}
            >
              新建收货订单
            </Button>}
          </>
        }
      />

      <div className="fc-filter-bar">
        <div className="sample-status-strip">
          <OrderStatusFilter label="收货状态分类" value={statusFilter}
            options={[{ value: '', label: '全部订单' }, ...Object.entries(STATUS_LABELS).map(([value, label]) => ({ value, label }))]}
            onChange={status => updateParams({ status: status || null, page: 1 })} />
        </div>
        <div className="fc-filter-bar-filters" aria-label="已应用筛选">
          <AppliedDateRange label="创建日期" startDate={effectiveStartDate} endDate={effectiveEndDate}
            onClear={() => updateParams({ startDate: null, endDate: null, range: 'all', page: 1 })} />
          <QueryChips
            inline
            chips={chips.map(c => ({ key: c.key, text: c.label, onClear: c.onRemove }))}
            onClearAll={clearAll}
            showClearAll={chips.length > 0 || Boolean(statusFilter || effectiveStartDate || effectiveEndDate)}
          />
        </div>
      </div>

      {error && <QueryErrorState error={error} onRetry={() => { void refetch() }} title={inboundReadTitle(error, data ? '刷新失败，当前显示上次读取的数据' : '收货列表读取失败')} />}
      {(!error || (!!data && !blocksInboundRead(error))) && <DataTable
        columns={columns}
        data={data?.list ?? []}
        loading={isLoading}
        rowKey="id"
        fluid
        scrollLabel="收货订单表格"
        virtualized
        columnStorageKey="inbound-tasks:v5"
        onRowDoubleClick={openDetail}
      />}

      {!error && data?.truncated && <p role="status" className="text-sm text-warning-ink">已读取 {data.list.length.toLocaleString()} / 总匹配 {total.toLocaleString()} 单，数据未全部加载；请用查询缩小范围。</p>}
      {!error && data && !data.truncated && <ListSummary total={total} unit="单" />}

      <InboundTaskQueryDialog
        open={queryOpen}
        initial={initialQuery}
        resetValues={{ startDate: defaultRange.start, endDate: defaultRange.end }}
        onClose={() => setQueryOpen(false)}
        onApply={applyQuery}
      />

      <CloseReceivingDialog taskId={closeTargetId} onClose={() => setCloseTargetId(null)} />
      <ConfirmDialog
        open={confirmState.open}
        title={confirmState.title}
        description={confirmState.description}
        variant={confirmState.variant ?? 'default'}
        confirmText={confirmState.confirmText ?? '确认'}
        loading={cancelMut.isPending || voidReceiptMut.isPending}
        onConfirm={confirmState.onConfirm}
        onCancel={closeConfirm}
      />
    </div>
  )
}
