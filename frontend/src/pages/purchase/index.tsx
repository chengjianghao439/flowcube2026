import { useWorkspaceSearchParams } from '@/hooks/useWorkspaceSearchParams'
import { money } from '@/lib/format'
import { PURCHASE_STATUS_NAME } from '@/generated/status'
import { OrderStatusFilter } from '@/components/shared/OrderStatusFilter'
import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { QueryChips } from '@/components/shared/QueryChips'
import PageHeader from '@/components/shared/PageHeader'
import DataTable from '@/components/shared/DataTable'
import { AppliedDateRange } from '@/components/shared/AppliedDateRange'
import ListSummary from '@/components/shared/ListSummary'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { StatusBadge } from '@/components/shared/StatusBadge'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import TableActionsMenu from '@/components/shared/TableActionsMenu'
import { usePurchaseList, useConfirmPurchase, useWithdrawConfirmPurchase, useApprovePurchase, useRejectPurchase, useCancelPurchase, useClosePurchase, usePurchaseDetail } from '@/hooks/usePurchase'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { OrderPrintOverlay } from '@/components/print/OrderPrintOverlay'
import { mapPurchaseOrderToPrint } from '@/lib/orderPrintData'
import { downloadExport } from '@/lib/exportDownload'
import { formatDisplayDateTime, formatDisplayDate, todayYmd, defaultRangeYmds } from '@/lib/dateTime'
import { useWorkspaceStore } from '@/store/workspaceStore'
import { toast } from '@/lib/toast'
import { createInboundTaskApi } from '@/api/inbound-tasks'
import { createRequestKey } from '@/lib/requestKey'
import { isUncertainError } from '@/components/shared/payments/useIdempotentSubmit'
import { queryClient } from '@/lib/queryClient'
import { readStringParam, upsertSearchParams } from '@/lib/urlSearchParams'
import PurchaseQueryDialog, { type PurchaseQueryValues } from './PurchaseQueryDialog'
import type { PurchaseOrder } from '@/types/purchase'
import type { TableColumn } from '@/types'

const STATUS_LABELS: Record<string, string> = PURCHASE_STATUS_NAME

/** 首次打开采购页时默认筛选的天数窗口（最近一周） */
const DEFAULT_RANGE_DAYS = 7

type PurchaseListProps = {
  searchParams: URLSearchParams
  navigate: (path: string) => void
  setSearchParams: ReturnType<typeof useWorkspaceSearchParams>[1]
}

export default function PurchasePage() {
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useWorkspaceSearchParams()
  // 其他标签跳转也会更新 Router。只把本页筛选变化传给列表，点击时仍使用最新路由操作。
  const router = useRef({ navigate, setSearchParams })
  useLayoutEffect(() => { router.current = { navigate, setSearchParams } }, [navigate, setSearchParams])
  const actions = useMemo(() => ({
    navigate: (path: string) => router.current.navigate(path),
    setSearchParams: (...args: Parameters<typeof setSearchParams>) => router.current.setSearchParams(...args),
  }), [])
  return <PurchaseList searchParams={searchParams} {...actions} />
}

const PurchaseList = memo(function PurchaseList({ searchParams, navigate, setSearchParams }: PurchaseListProps) {
  const addTab = useWorkspaceStore(state => state.addTab)

  const [queryOpen, setQueryOpen] = useState(false)
  // 到货看板"逾期未到"跳转筛选：草稿/已确认且预计到货日已过
  const [overdueOnly, setOverdueOnly] = useState(false)
  const [printId, setPrintId]     = useState<number | null>(null)

  function goToNew() {
    if (!can(PERMISSIONS.PURCHASE_ORDER_CREATE)) return
    addTab({ key: '/purchase/new', title: '新建采购单', path: '/purchase/new' })
    navigate('/purchase/new')
  }

  function goToDetail(order: PurchaseOrder, edit = false) {
    const key = `/purchase/${order.id}`
    const path = edit ? `${key}?edit=1` : key
    addTab({ key, title: order.orderNo, path })
    navigate(path)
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
  const useDefaultDates = !startDate && !endDate && !rangeAll
  const effectiveStartDate = useDefaultDates ? defaultRange.start : startDate
  const effectiveEndDate = useDefaultDates ? defaultRange.end : endDate

  const [confirmState, setConfirmState] = useState<{
    open: boolean
    title: string
    description: string
    confirmText?: string
    variant?: 'default' | 'destructive'
    onConfirm: () => void
  }>({ open: false, title: '', description: '', onConfirm: () => {} })

  // 驳回弹窗（审计 4.7）：审批人驳回待审批采购单，需填写原因
  const rejectReasonId = useId()
  const [rejectTarget, setRejectTarget] = useState<PurchaseOrder | null>(null)
  const [rejectReason, setRejectReason] = useState('')

  const PAGE_SIZE = 20
  const { data, isLoading, isFetching, isError, error, refetch } = usePurchaseList({
    page: 1,
    pageSize: PAGE_SIZE,
    keyword,
    remark: remark || undefined,
    operatorId: operatorId || undefined,
    status: statusFilter || undefined,
    productId: productId || undefined,
    supplierId: supplierId || undefined,
    warehouseId: warehouseId || undefined,
    startDate: overdueOnly ? undefined : (effectiveStartDate || undefined),
    endDate: overdueOnly ? undefined : (effectiveEndDate || undefined),
    overdueOnly: overdueOnly || undefined,
  })
  const total = data?.pagination?.total ?? 0
  const confirm = useConfirmPurchase()
  const withdrawConfirm = useWithdrawConfirmPurchase()
  const approve = useApprovePurchase()
  const reject = useRejectPurchase()
  const cancel = useCancelPurchase()
  const close = useClosePurchase()
  const { can } = usePermission()
  const canApprove = can(PERMISSIONS.PURCHASE_ORDER_APPROVE)
  const canCreate = can(PERMISSIONS.PURCHASE_ORDER_CREATE)
  const canConfirm = can(PERMISSIONS.PURCHASE_ORDER_CONFIRM)
  const canCancel = can(PERMISSIONS.PURCHASE_ORDER_CANCEL)
  const canCreateInbound = can(PERMISSIONS.INBOUND_ORDER_CREATE)
  const [creatingInboundId, setCreatingInboundId] = useState<number | null>(null)
  const inboundReqRef = useRef<{ poId: number; key: string } | null>(null)
  const { data: printDetail } = usePurchaseDetail(printId || 0)

  async function handleQuickCreateInbound(order: PurchaseOrder) {
    if (creatingInboundId != null) return
    setCreatingInboundId(order.id)
    const requestKey = inboundReqRef.current?.poId === order.id
      ? inboundReqRef.current.key
      : createRequestKey('inbound-from-po')
    inboundReqRef.current = { poId: order.id, key: requestKey }
    try {
      const res = await createInboundTaskApi({ poId: order.id }, undefined, requestKey)
      inboundReqRef.current = null
      toast.success(`已创建收货订单 ${res.taskNo}`)
      void queryClient.invalidateQueries({ queryKey: ['purchase'] })
      void queryClient.invalidateQueries({ queryKey: ['inbound-tasks'] })
      const path = `/inbound-tasks/${res.taskId}`
      addTab({ key: path, path, title: res.taskNo })
      navigate(path)
    } catch (err) {
      if (!isUncertainError(err)) inboundReqRef.current = null
    } finally {
      setCreatingInboundId(null)
    }
  }

  function updateParams(updates: Record<string, string | number | null | undefined>) {
    setSearchParams(upsertSearchParams(searchParams, updates))
  }

  // 首次打开：把默认窗口写进 URL（便于分享与回看）。筛选兜底在构造查询处，
  // 所以即使这个 effect 没跑（页签已挂载），范围也一致。
  useEffect(() => {
    if (!startDate && !endDate && searchParams.get('range') !== 'all') {
      setSearchParams(upsertSearchParams(searchParams, { startDate: defaultRange.start, endDate: defaultRange.end }), { replace: true })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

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

  // 导出参数（与列表当前筛选保持一致）
  const exportParams = {
    ...(keyword ? { keyword } : {}),
    ...(remark ? { remark } : {}),
    ...(operatorId ? { operatorId: String(operatorId) } : {}),
    ...(statusFilter ? { status: statusFilter } : {}),
    ...(productId ? { productId: String(productId) } : {}),
    ...(supplierId ? { supplierId: String(supplierId) } : {}),
    ...(warehouseId ? { warehouseId: String(warehouseId) } : {}),
    ...(overdueOnly ? { overdueOnly: 'true' } : {}),
    ...(!overdueOnly && effectiveStartDate ? { startDate: effectiveStartDate } : {}),
    ...(!overdueOnly && effectiveEndDate ? { endDate: effectiveEndDate } : {}),
  }

  // 查询弹窗初始值：日期用「当前实际生效」的范围（含默认窗口），用户打开就能看见
  const initialQuery = useMemo<PurchaseQueryValues>(() => ({
    keyword, remark, operatorId, operatorName, status: statusFilter,
    productId, productCode, productName,
    supplierId, supplierName,
    warehouseId, warehouseName,
    startDate: effectiveStartDate, endDate: effectiveEndDate,
  }), [keyword, remark, operatorId, operatorName, statusFilter, productId, productCode, productName, supplierId, supplierName, warehouseId, warehouseName, effectiveStartDate, effectiveEndDate])

  function applyQuery(v: PurchaseQueryValues) {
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
    remark && { key: 'remark', label: `备注：${remark}`, onRemove: () => updateParams({ remark: null, page: 1 }) },
    operatorId && { key: 'operator', label: `经办人：${operatorName || operatorId}`, onRemove: () => updateParams({ operatorId: null, operatorName: null, page: 1 }) },
    supplierId && { key: 'supplier', label: `供应商：${supplierName || supplierId}`, onRemove: () => updateParams({ supplierId: null, supplierName: null, page: 1 }) },
    warehouseId && { key: 'warehouse', label: `仓库：${warehouseName || warehouseId}`, onRemove: () => updateParams({ warehouseId: null, warehouseName: null, page: 1 }) },
    productId && { key: 'product', label: `商品：${productName || productId}`, onRemove: () => updateParams({ productId: null, productCode: null, productName: null, page: 1 }) },
  ].filter(Boolean) as { key: string; label: string; onRemove: () => void }[]

  const columns: TableColumn<PurchaseOrder>[] = [
    { key: 'orderNo', title: '采购单号', width: 160, minWidth: 160, noWrap: true, render: (_, order) => (
      <button type="button" className="max-w-full whitespace-normal [overflow-wrap:anywhere] rounded text-left font-medium text-primary hover:underline focus-visible:outline focus-visible:outline-ring"
        onClick={() => goToDetail(order)}>{order.orderNo}</button>
    ) },
    { key: 'supplierName', title: '供应商', width: 128, minWidth: 112 },
    {
      key: 'status', title: '状态', width: 100, minWidth: 100,
      render: (v, row) => <StatusBadge type="purchase" status={v as number} aria-label={(row as PurchaseOrder).statusName} />
    },
    {
      key: 'receiptProgress', title: '收货进度', width: 96, minWidth: 92, noWrap: true,
      render: (_, row) => {
        const po = row as PurchaseOrder
        const ordered = Number(po.totalOrderedQty ?? 0)
        const assigned = Number(po.totalAssignedQty ?? 0)
        const received = Number(po.totalReceivedQty ?? 0)
        const putaway = Number(po.totalPutawayQty ?? 0)
        const avail = Number(po.availableToCreateQty ?? 0)
        if (po.status === 1 || po.status === 4 || po.status === 5 || ordered <= 0) {
          return <span className="text-muted-foreground">—</span>
        }
        if (po.status === 3) {
          return po.closedReason === 'short_close'
            ? <span className="text-xs font-medium text-muted-foreground">短装结案</span>
            : <span className="text-xs font-medium text-success-ink">全部入库</span>
        }
        if (putaway >= ordered) {
          return <span className="text-xs font-medium text-success-ink">全部入库</span>
        }
        if (received >= ordered) {
          return <span className="text-xs font-medium text-info-ink">待上架</span>
        }
        if (received > 0 || putaway > 0) {
          return <span className="text-xs font-medium text-info-ink">部分收货</span>
        }
        if (assigned > 0) {
          return <span className="text-xs font-medium text-info-ink">{avail > 0 ? '部分建单' : '已建收货'}</span>
        }
        return <span className="text-xs font-medium text-warning-ink">待建收货</span>
      },
    },
    { key: 'totalAmount', title: '金额', width: 108, minWidth: 108, noWrap: true, align: 'right', render: (v) => <span className="font-medium tabular-nums">{money(Number(v))}</span> },
    {
      key: 'expectedDate', title: '预计到货日', width: 104, minWidth: 104, noWrap: true,
      render: (v, row) => {
        const d = formatDisplayDate(v as string | null, '')
        if (!d) return <span className="text-muted-foreground">—</span>
        const po = row as PurchaseOrder
        const overdue = [1, 2, 5].includes(po.status) && d < todayYmd()
        return <span className={overdue ? 'font-medium text-destructive-ink tabular-nums' : 'tabular-nums'}>{d}</span>
      },
    },
    {
      key: 'waitingSaleCount', title: '等待销售', width: 92, minWidth: 92, noWrap: true, align: 'right',
      render: (v, row) => {
        const count = Number(v || 0)
        if (!count) return <span className="text-muted-foreground">—</span>
        const po = row as PurchaseOrder
        return (
          <button type="button" className="font-medium text-primary underline underline-offset-2 tabular-nums" onClick={() => goToDetail(po)}>
            {count} 单
          </button>
        )
      },
    },
    { key: 'warehouseName', title: '仓库', width: 90, minWidth: 90 },
    { key: 'operatorName', title: '经办人', width: 90, minWidth: 90, noWrap: true },
    { key: 'createdAt', title: '创建时间', width: 150, minWidth: 150, noWrap: true, render: (v) => <span className="tabular-nums">{formatDisplayDateTime(v)}</span> },
    {
      key: 'remark', title: '备注', expandableText: true, width: 92, minWidth: 80,
      render: (v) => v
        ? <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere] text-muted-foreground" title={String(v)}>{String(v)}</span>
        : <span className="text-muted-foreground">—</span>
    },
    {
      key: 'id', title: '操作', width: 136, minWidth: 136, render: (_, row) => {
        const r = row as PurchaseOrder
        return (
          <TableActionsMenu
            primaryLabel="详情"
            onPrimaryClick={() => goToDetail(r)}
            primaryVariant="outline"
            items={[
              ...(r.status === 1 && canCreate ? [{
                label: '编辑',
                onClick: () => goToDetail(r, true),
              }] : []),
              ...(r.status === 1 && canConfirm ? [{
                label: '提交',
                afterMenuClose: true,
                onClick: () => openConfirm(
                  '提交采购单',
                  `确认提交采购单 ${r.orderNo}？提交后将锁定草稿，按审批规则进入待审批或已提交状态。`,
                  () => confirm.mutate(r.id, { onSettled: closeConfirm }),
                  { confirmText: '确认提交' },
                ),
                disabled: confirm.isPending,
              }] : []),
              ...(r.status === 2 && canCreateInbound && (r.availableToCreateQty ?? 0) > 0 ? [{
                label: creatingInboundId === r.id ? '创建收货单中…' : '新建收货订单',
                onClick: () => { void handleQuickCreateInbound(r) },
                disabled: creatingInboundId != null,
              }] : []),
              {
                label: '打印',
                afterMenuClose: true,
                onClick: () => setPrintId(r.id),
              },
              ...((r.status === 2 || r.status === 5) && canConfirm ? [{
                label: '撤回确认',
                afterMenuClose: true,
                separatorBefore: true,
                onClick: () => openConfirm(
                  '撤回确认',
                  '撤回后采购单将恢复为草稿状态，可重新编辑后再次提交。若已创建收货订单，需先取消收货订单后才能撤回确认。',
                  () => withdrawConfirm.mutate(r.id, { onSettled: closeConfirm }),
                  { confirmText: '撤回确认' },
                ),
                disabled: withdrawConfirm.isPending,
              }] : []),
              // 待审批(5)单：审批通过/驳回（审计 4.7），需 purchase.order.approve 权限
              ...(r.status === 5 && canApprove ? [{
                label: '审批通过',
                afterMenuClose: true,
                onClick: () => openConfirm(
                  '审批通过',
                  '通过后该采购单可创建收货订单。',
                  () => approve.mutate(r.id, { onSettled: closeConfirm }),
                  { confirmText: '通过' },
                ),
                disabled: approve.isPending,
              }, {
                label: '驳回',
                afterMenuClose: true,
                destructive: true,
                onClick: () => setRejectTarget(r),
                disabled: reject.isPending,
              }] : []),
              // 关闭剩余只有在已经有实收数量、且相关收货订单都已上架完成时才可能成功
              // （对应后端 closeRemaining 的两条硬性前提），条件不满足就不展示，
              // 避免对必然失败的订单（如还没收过货）诱导点击。
              ...(r.status === 2 && r.canCloseRemaining && canConfirm ? [{
                label: '结束剩余采购',
                afterMenuClose: true,
                onClick: () => openConfirm(
                  '结束剩余采购',
                  '未收采购余量将取消，不再补收；已收数量、应付与付款记录保持。',
                  () => { void close.submit(r.id).then(result => { if (result) closeConfirm() }) },
                  { confirmText: '结束剩余采购', variant: 'destructive' },
                ),
                disabled: close.isPending || close.blocked,
              }] : []),
              ...([1, 2, 5].includes(r.status) && canCancel ? [{
                label: '取消',
                afterMenuClose: true,
                destructive: true,
                separatorBefore: true,
                onClick: () => openConfirm(
                  '取消采购单',
                  '取消后此采购单将无法恢复，请确认操作。',
                  () => cancel.mutate(r.id, { onSettled: closeConfirm }),
                  { variant: 'destructive', confirmText: '确认取消' },
                ),
                disabled: cancel.isPending,
              }] : []),
            ]}
          />
        )
      }
    },
  ]

  return (
    <div className="space-y-4">
      <PageHeader
        title="采购订单"
        description={!isError && !isLoading && data?.truncated ? <span role="status">已读取 {data.list.length.toLocaleString()} / 总匹配 {total.toLocaleString()} 单，请缩小查询范围。</span> : '核对采购明细、收货与付款进度。'}
        actions={
          <>
            <Button variant="outline"
              onClick={() => downloadExport('/export/purchase', exportParams).catch(e => toast.error((e as Error).message))}>
              导出 Excel
            </Button>
            <Button variant="outline" onClick={() => setQueryOpen(true)}>查询</Button>
            <Button
              variant="outline"
              aria-pressed={overdueOnly}
              className="aria-pressed:border-primary/40 aria-pressed:bg-accent aria-pressed:text-accent-foreground"
              onClick={() => setOverdueOnly(v => !v)}
            >{overdueOnly ? '仅看逾期未到' : '逾期未到'}</Button>
            {canCreate && <Button onClick={goToNew}>新建采购单</Button>}
          </>
        }
      />

      {close.error && <p role="alert" className="text-sm text-destructive-ink">{close.error}</p>}
      {close.pendingRecord && <div role="status" className="rounded-md border border-border px-3 py-2 text-sm space-y-2">
        <p>采购单 #{close.pendingRecord.resourceId} 结束剩余采购结果未确认，请先核对原提交。</p>
        <div className="flex gap-2">
          <Button size="sm" variant="outline" disabled={close.isPending} onClick={() => void close.check().then(result => { if (result) closeConfirm() })}>查询原提交结果</Button>
          <Button size="sm" variant="outline" disabled={close.isPending || !close.canRetry || !canConfirm} onClick={() => void close.retry().then(result => { if (result) closeConfirm() })}>按原请求重试</Button>
        </div>
      </div>}

      <div className="fc-filter-bar">
        <OrderStatusFilter label="采购状态分类" value={statusFilter}
          options={[{value: '', label: '全部订单'}, ...Object.entries(STATUS_LABELS).map(([value, label]) => ({value, label}))]}
          onChange={status => updateParams({status: status || null, page: 1})} />
        <div className="fc-filter-bar-filters" aria-label="已应用筛选">
          <AppliedDateRange label="创建日期" startDate={overdueOnly ? undefined : effectiveStartDate}
            endDate={overdueOnly ? undefined : effectiveEndDate}
            onClear={() => updateParams({ startDate: null, endDate: null, range: 'all', page: 1 })} />
          <QueryChips
            inline
            chips={chips.map(c => ({ key: c.key, text: c.label, onClear: c.onRemove }))}
            onClearAll={clearAll}
          />
        </div>
      </div>

      {isError && data && <div role="alert" className="flex items-center justify-between gap-3 rounded-md border border-warning/30 px-3 py-2 text-sm"><span>刷新失败，当前显示上次读取的数据。</span><Button size="sm" variant="outline" onClick={() => void refetch()}>重试</Button></div>}
      {isError && !data ? <QueryErrorState error={error} onRetry={() => void refetch()} /> : <DataTable
        columns={columns}
        data={data?.list || []}
        loading={isLoading}
        isFetching={isFetching}
        retainFocusedRow={!!(confirmState.open || rejectTarget || printId)}
        onRowDoubleClick={order => goToDetail(order)}
        virtualized
        fluid
        scrollLabel="采购订单表格"
        columnStorageKey="purchase:status-v3"
      />}

      {!isError && !isLoading && data && !data.truncated && <ListSummary total={total} unit="单" />}

      {printDetail && (
        <OrderPrintOverlay
          templateType={2}
          title={printDetail.orderNo}
          {...mapPurchaseOrderToPrint(printDetail)}
          onClose={() => setPrintId(null)}
        />
      )}

      <ConfirmDialog
        open={confirmState.open && !(confirmState.title === '结束剩余采购' && !!close.pendingRecord)}
        title={confirmState.title}
        description={confirmState.description}
        variant={confirmState.variant ?? 'default'}
        confirmText={confirmState.confirmText ?? '确认'}
        loading={withdrawConfirm.isPending || approve.isPending || close.isPending || cancel.isPending}
        onConfirm={confirmState.onConfirm}
        onCancel={closeConfirm}
      />

      <PurchaseQueryDialog
        open={queryOpen}
        initial={initialQuery}
        resetValues={{ startDate: defaultRange.start, endDate: defaultRange.end }}
        onClose={() => setQueryOpen(false)}
        onApply={applyQuery}
      />

      {/* 驳回弹窗（审计 4.7）：审批人驳回待审批采购单 */}
      <Dialog open={!!rejectTarget} onOpenChange={(v) => { if (!v && !reject.isPending) setRejectTarget(null) }}>
        <DialogContent className="fc-form-dialog sm:max-w-md">
          <DialogHeader><DialogTitle>驳回采购单 {rejectTarget?.orderNo}</DialogTitle></DialogHeader>
          <div className="fc-form-dialog-body space-y-2">
            <Label htmlFor={rejectReasonId}>驳回原因 *</Label>
            <Input
              id={rejectReasonId}
              value={rejectReason}
              onChange={(e) => setRejectReason(e.target.value)}
              maxLength={300}
              disabled={reject.isPending}
              placeholder="请填写驳回原因"
            />
          </div>
          <DialogFooter className="pt-2">
            <Button variant="outline" disabled={reject.isPending} onClick={() => setRejectTarget(null)}>取消</Button>
            <Button
              variant="destructive"
              disabled={reject.isPending || !rejectReason.trim()}
              onClick={() => rejectTarget && reject.mutate(
                { id: rejectTarget.id, reason: rejectReason.trim() },
                { onSettled: () => { setRejectTarget(null); setRejectReason('') } },
              )}
            >
              {reject.isPending ? '驳回中…' : '确认驳回'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
})
