import { money } from '@/lib/format'
import { saleOrderNetAmount } from '@/lib/saleCommercialDisplay'
import { TabPathContext } from '@/components/layout/TabPathContext'
import { useContext } from 'react'
import { OrderStatusFilter } from '@/components/shared/OrderStatusFilter'
import { useEffect, useMemo, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { QueryChips } from '@/components/shared/QueryChips'
import { downloadExport } from '@/lib/exportDownload'
import PageHeader from '@/components/shared/PageHeader'
import DataTable from '@/components/shared/DataTable'
import ListSummary from '@/components/shared/ListSummary'
import { AppliedDateRange } from '@/components/shared/AppliedDateRange'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import { Button } from '@/components/ui/button'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { SaleRowActions } from './components/SaleRowActions'
import SaleCancelDialog from './components/SaleCancelDialog'
import SaleCancelRecoveryNotice from './components/SaleCancelRecoveryNotice'
import { useDirtyGuard } from '@/hooks/useDirtyGuard'
import StockShortageDialog, { type StockShortageItem } from './components/StockShortageDialog'
import ReserveAllocationDialog from './components/ReserveAllocationDialog'
import SaleQueryDialog, { type SaleQueryValues } from './SaleQueryDialog'
import { useSaleList, useCancelSale, useDeleteSale } from '@/hooks/useSale'
import { getSaleDetailApi } from '@/api/sale'
import { PrintPreviewOverlay } from '@/components/print/SaleOrderPrintTemplate'
import { PackingListOverlay } from '@/components/print/PackingListOverlay'
import { useWorkspaceStore } from '@/store/workspaceStore'
import { toast } from '@/lib/toast'
import { formatDisplayDate, formatDisplayDateTime, defaultRangeYmds } from '@/lib/dateTime'
import { readStringParam, upsertSearchParams } from '@/lib/urlSearchParams'
import { getSaleWorkflowStatus } from '@/lib/saleWorkflowStatus'
import { getReceivableStatus } from '@/lib/receivableStatus'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import type { SaleOrder } from '@/types/sale'
import type { TableColumn } from '@/types'
import { SALE_STATUS, SALE_STATUS_NAME } from '@/generated/status'


// ─── 二次确认 state 类型 ─────────────────────────────────────────────────────
interface ConfirmState {
  open: boolean
  title: string
  description: string
  onConfirm: () => void
}

const EMPTY_CONFIRM: ConfirmState = { open: false, title: '', description: '', onConfirm: () => {} }
// 状态文案唯一来源 = 后端常量生成的 `@/generated/status`（2026-09-18 审计 [30]）。
// 本页原先本地写死 {'1':'待占库','3':'执行中'}，与后端/生成物（草稿、拣货中）不一致——
// 同一张销售单在列表筛选、列表行、查询弹窗、详情里会显示成两个不同的状态名。
const statusName = (v: string): string => (SALE_STATUS_NAME as Record<string, string>)[v] ?? v
const STATUS_LABELS: Record<string, string> = SALE_STATUS_NAME
// 快捷筛选沿用既有口径与顺序：不含「已取消」，首项为「全部订单」；名字全部取自生成物
const QUICK_STATUSES = [
  { value: '', label: '全部订单' },
  ...[SALE_STATUS.DRAFT, SALE_STATUS.PARTIAL_RESERVED, SALE_STATUS.RESERVED, SALE_STATUS.PICKING, SALE_STATUS.SHIPPED]
    .map(v => ({ value: String(v), label: statusName(String(v)) })),
]

/** 首次打开销售页时默认筛选的天数窗口（最近一周） */
const DEFAULT_RANGE_DAYS = 7
// ─── 主页面 ───────────────────────────────────────────────────────────────────

export default function SalePage() {
  const tabPath = useContext(TabPathContext)
  const [locationParams, setSearchParams] = useSearchParams()
  const searchParams = tabPath ? new URLSearchParams(tabPath.split('?')[1] || '') : locationParams

  // ── 当前生效的筛选（全部存于 URL 参数，刷新/分享可保留） ──
  const focus = readStringParam(searchParams, 'focus')
  const keyword       = readStringParam(searchParams, 'keyword')
  const remark        = readStringParam(searchParams, 'remark')
  const operatorId    = Number(searchParams.get('operatorId') || '') || null
  const operatorName  = readStringParam(searchParams, 'operatorName')
  const statusFilter  = readStringParam(searchParams, 'status')
  const productId     = Number(searchParams.get('productId') || '') || null
  const productCode   = readStringParam(searchParams, 'productCode')
  const productName   = readStringParam(searchParams, 'productName')
  const customerId    = Number(searchParams.get('customerId') || '') || null
  const customerName  = readStringParam(searchParams, 'customerName')
  const warehouseId   = Number(searchParams.get('warehouseId') || '') || null
  const warehouseName = readStringParam(searchParams, 'warehouseName')
  const startDate     = readStringParam(searchParams, 'startDate')
  const endDate       = readStringParam(searchParams, 'endDate')
  // 用户没填日期时按默认窗口（最近一周）筛选。默认值在「构造查询」这一层兜底，
  // 而不是只靠下面那个只跑一次的 effect 去写 URL——否则"进入页面是否带默认窗口"取决于
  // 该页签是否已挂载过：首次打开是 7 天，之后从菜单切回来却是全部，同一个入口两种范围
  // （2026-09-16 用户确认 7 天是既定规则，这里让它在任何入口都稳定生效）。
  // range=all 是「清空」写下的显式意图（看全部），不再套默认。
  const rangeAll = searchParams.get('range') === 'all'
  const defaultRange = useMemo(() => defaultRangeYmds(DEFAULT_RANGE_DAYS), [])
  const useDefaultDates = !startDate && !endDate && !rangeAll
  const effectiveStartDate = useDefaultDates ? defaultRange.start : startDate
  const effectiveEndDate = useDefaultDates ? defaultRange.end : endDate

  const { can } = usePermission()
  const [queryOpen, setQueryOpen] = useState(false)
  const [confirmState, setConfirmState] = useState<ConfirmState>(EMPTY_CONFIRM)
  const [printOrder,   setPrintOrder]   = useState<SaleOrder | null>(null)
  const [packingListTarget, setPackingListTarget] = useState<{ orderId: number; orderNo: string } | null>(null)

  const PAGE_SIZE = 20
  const { data, isLoading, isFetching, refetch, error } = useSaleList({
    page: 1,
    pageSize: PAGE_SIZE,
    focus: focus || undefined,
    keyword,
    remark: remark || undefined,
    operatorId: operatorId || undefined,
    status: statusFilter || undefined,
    productId: productId || undefined,
    customerId: customerId || undefined,
    warehouseId: warehouseId || undefined,
    startDate: effectiveStartDate || undefined,
    endDate: effectiveEndDate || undefined,
  })
  const total = data?.pagination?.total ?? 0
  const [shortageDialog, setShortageDialog] = useState<{ orderId: number; shortages: StockShortageItem[] } | null>(null)
  const [reserveDialogOrderId, setReserveDialogOrderId] = useState<number | null>(null)
  const cancel        = useCancelSale('ordinary-sale-cancel:list')
  const [cancelOrder, setCancelOrder] = useState<SaleOrder | null>(null)
  const [cancelReason, setCancelReason] = useState('')
  useDirtyGuard(tabPath || '/sale',cancel.isPending || !!cancel.recovery?.blocked || !!cancelReason.trim())
  const deleteMutate  = useDeleteSale()
  const navigate  = useNavigate()
  const { addTab } = useWorkspaceStore()

  function updateParams(updates: Record<string, string | number | null | undefined>) {
    setSearchParams(upsertSearchParams(searchParams, updates))
  }

  // 首次打开：把默认窗口写进 URL（便于分享与回看）。这只是让 URL 反映筛选，
  // 真正的筛选兜底在构造查询处——所以即使这个 effect 没跑（页签已挂载），范围也一致。
  useEffect(() => {
    if (!startDate && !endDate && searchParams.get('range') !== 'all') {
      setSearchParams(upsertSearchParams(searchParams, { startDate: defaultRange.start, endDate: defaultRange.end }), { replace: true })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function goToNew() {
    addTab({ key: '/sale/new', title: '新建销售单', path: '/sale/new' })
    navigate('/sale/new')
  }

  function goToDetail(order: SaleOrder, edit = false) {
    const key = `/sale/${order.id}`
    const path = edit ? `${key}?edit=${order.status === 1 ? '1' : 'adjust'}` : key
    addTab({ key, title: order.orderNo, path })
    navigate(path)
  }

  function openConfirm(title: string, description: string, onConfirm: () => void) {
    setConfirmState({ open: true, title, description, onConfirm })
  }
  const closeConfirm = () => setConfirmState(s => ({ ...s, open: false }))

  async function handlePrint(id: number) {
    try {
      const res = await getSaleDetailApi(id)
      setPrintOrder(res)
    } catch {
      toast.error('获取订单详情失败，无法打印')
    }
  }

  // 导出参数（与列表当前筛选保持一致）
  const exportParams = {
    ...(focus ? {focus} : {}),
    ...(keyword ? { keyword } : {}),
    ...(remark ? { remark } : {}),
    ...(operatorId ? { operatorId: String(operatorId) } : {}),
    ...(statusFilter ? { status: statusFilter } : {}),
    ...(productId ? { productId: String(productId) } : {}),
    ...(customerId ? { customerId: String(customerId) } : {}),
    ...(warehouseId ? { warehouseId: String(warehouseId) } : {}),
    ...(effectiveStartDate ? { startDate: effectiveStartDate } : {}),
    ...(effectiveEndDate ? { endDate: effectiveEndDate } : {}),
  }

  // 查询弹窗初始值：日期用「当前实际生效」的范围（含默认窗口），用户打开就能看见
  const initialQuery = useMemo<SaleQueryValues>(() => ({
    keyword, remark, operatorId, operatorName, status: statusFilter,
    productId, productCode, productName,
    customerId, customerName,
    warehouseId, warehouseName,
    startDate: effectiveStartDate, endDate: effectiveEndDate,
  }), [keyword, remark, operatorId, operatorName, statusFilter, productId, productCode, productName, customerId, customerName, warehouseId, warehouseName, effectiveStartDate, effectiveEndDate])

  function applyQuery(v: SaleQueryValues) {
    updateParams({
      keyword: v.keyword || null,
      remark: v.remark || null,
      operatorId: v.operatorId || null,
      operatorName: v.operatorName || null,
      status: v.status || null,
      productId: v.productId || null,
      productCode: v.productCode || null,
      productName: v.productName || null,
      customerId: v.customerId || null,
      customerName: v.customerName || null,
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

  function clearOtherFilters() {
    updateParams({
      focus:null, keyword: null, remark: null, operatorId: null, operatorName: null, status: null,
      productId: null, productCode: null, productName: null,
      customerId: null, customerName: null,
      warehouseId: null, warehouseName: null,
      page: 1,
    })
  }

  // 当前生效筛选摘要（可逐项移除）
  const chips = [
    focus && {key:'focus',label:'优先待办排序',onRemove:()=>updateParams({focus:null,page:1})},
    keyword && { key: 'keyword', label: `单号或客户名称：${keyword}`, onRemove: () => updateParams({ keyword: null, page: 1 }) },
    remark && { key: 'remark', label: `备注：${remark}`, onRemove: () => updateParams({ remark: null, page: 1 }) },
    operatorId && { key: 'operator', label: `经办人：${operatorName || operatorId}`, onRemove: () => updateParams({ operatorId: null, operatorName: null, page: 1 }) },
    statusFilter && !QUICK_STATUSES.some(item => item.value === statusFilter) && { key: 'status', label: `状态：${STATUS_LABELS[statusFilter] ?? statusFilter}`, onRemove: () => updateParams({ status: null, page: 1 }) },
    customerId && { key: 'customer', label: `客户：${customerName || customerId}`, onRemove: () => updateParams({ customerId: null, customerName: null, page: 1 }) },
    warehouseId && { key: 'warehouse', label: `仓库：${warehouseName || warehouseId}`, onRemove: () => updateParams({ warehouseId: null, warehouseName: null, page: 1 }) },
    productId && { key: 'product', label: `商品：${productName || productId}`, onRemove: () => updateParams({ productId: null, productCode: null, productName: null, page: 1 }) },
  ].filter(Boolean) as { key: string; label: string; onRemove: () => void }[]

  // ── 列定义 ───────────────────────────────────────────────────────────────
  const columns: TableColumn<SaleOrder>[] = [
    { key: 'orderNo', title: '销售单号', width: 160, minWidth: 152, noWrap: true, render: (_, r) => (
      <div className="flex flex-wrap items-center gap-1.5">
        <button type="button" className="max-w-full whitespace-normal [overflow-wrap:anywhere] rounded text-left font-medium text-primary hover:underline focus-visible:outline focus-visible:outline-ring"
          onClick={() => goToDetail(r)}>{r.orderNo}</button>
        {r.isUrgent && <SoftStatusLabel label="加急" tone="danger" />}
      </div>
    ) },
    { key: 'customerName', title: '客户', width: 124, minWidth: 112 },
    { key: 'status', title: '状态', width: 104, minWidth: 104, render: (_, r) => { const ws = getSaleWorkflowStatus(r); return <SoftStatusLabel label={ws.label} tone={ws.tone} title={ws.detail} onClick={r.taskNo && r.taskId ? () => goToDetail(r) : undefined} /> } },
    { key: 'totalAmount', title: '折后金额', width: 108, minWidth: 108, noWrap: true, align: 'right', render: (_, r) => <span className="font-medium tabular-nums">{money(saleOrderNetAmount(r))}</span> },
    { key: 'receivableStatus', title: '回款状态', width: 100, minWidth: 100, render: (_, r) => { const rs = getReceivableStatus(r); return <SoftStatusLabel label={rs.label} tone={rs.tone} className="whitespace-nowrap" title={rs.dueDate ? `账期至 ${formatDisplayDate(rs.dueDate)}` : undefined} /> } },
    { key: 'warehouseName', title: '仓库', width: 112, minWidth: 112 },
    { key: 'operatorName', title: '经办人', width: 90, minWidth: 90, noWrap: true },
    { key: 'createdAt', title: '创建时间', width: 150, minWidth: 150, noWrap: true, render: v => <span className="tabular-nums">{formatDisplayDateTime(v)}</span> },
    { key: 'remark', title: '备注', expandableText: true, width: 92, minWidth: 80, render: v => (v as string) || '—' },
    { key:'id', title:'操作', width:144, minWidth:144, render:(_,r) => <SaleRowActions row={r} anyPending={cancel.isPending || deleteMutate.isPending || !!cancel.recovery?.blocked}
        onAsk={(title,desc,cb)=>openConfirm(title,desc,cb)}
        onReserveSale={setReserveDialogOrderId} onCancelSale={()=>setCancelOrder(r)} onDeleteSale={id=>deleteMutate.mutate(id, { onSettled: closeConfirm })}
        onViewTask={()=>goToDetail(r)} onDetail={()=>goToDetail(r)} onEdit={()=>goToDetail(r, true)} onPrint={()=>handlePrint(r.id)}
        onPackingList={()=>setPackingListTarget({ orderId: r.id, orderNo: r.orderNo })} /> },
  ]

  // ── 渲染 ─────────────────────────────────────────────────────────────────
  return (
    <div className="desktop-page-sample sale-list-sample space-y-4">
      {/* 页头 */}
      <PageHeader
        title="销售订单"
        description={!error && data?.truncated ? <span role="status">已显示 {data.list.length.toLocaleString()} / 共 {total.toLocaleString()} 单，请缩小查询范围。</span> : '核对销售明细、订单状态与回款。'}
        actions={
          <>
            <Button variant="outline"
              onClick={() => downloadExport('/export/sale', exportParams).catch(e => toast.error((e as Error).message))}>
              导出 Excel
            </Button>
            <Button variant="outline" onClick={() => setQueryOpen(true)}>查询</Button>
            {can(PERMISSIONS.SALE_ORDER_CREATE) && <Button onClick={goToNew}>新建销售</Button>}
          </>
        }
      />

      {cancel.recovery?.storageBlocked && <SaleCancelRecoveryNotice recovery={cancel.recovery} onConfirmed={()=>{setCancelOrder(null);setCancelReason('')}} />}
      <div className="fc-filter-bar">
        <div className="sample-status-strip"><OrderStatusFilter label="销售状态分类" value={statusFilter}
          options={QUICK_STATUSES}
          onChange={status => updateParams({status: status || null, page: 1})} /></div>
        <div className="fc-filter-bar-filters" aria-label="已应用筛选">
          <AppliedDateRange label="创建日期" startDate={effectiveStartDate} endDate={effectiveEndDate}
            onClear={() => updateParams({ startDate: null, endDate: null, range: 'all', page: 1 })} />
          <QueryChips
            inline
            chips={chips.map(c => ({ key: c.key, text: c.label, onClear: c.onRemove }))}
            onClearAll={clearOtherFilters}
            clearLabel="清空其他条件"
          />
        </div>
      </div>

      <section className="min-w-0" aria-label="销售订单列表">
      {error ? <QueryErrorState error={error} onRetry={()=>void refetch()} /> : <DataTable virtualized
        columns={columns}
        data={data?.list ?? []}
        loading={isLoading}
        isFetching={isFetching}
        retainFocusedRow={!!(confirmState.open || cancelOrder || printOrder || packingListTarget || shortageDialog || reserveDialogOrderId)}
        onRowDoubleClick={goToDetail}
        fluid
        scrollLabel="销售订单表格"
        pinOrderEdges
        columnStorageKey="sale:classic-v5"
      />}

      {!error && data && !data.truncated && <ListSummary total={total} unit="单" />}
      </section>

      {/* 二次确认弹窗 */}
      <ConfirmDialog
        open={confirmState.open}
        title={confirmState.title}
        description={confirmState.description}
        variant={confirmState.title.includes('取消') || confirmState.title.includes('删除') ? 'destructive' : 'default'}
        confirmText={confirmState.title.includes('取消') ? '确认取消' : confirmState.title.includes('删除') ? '确认删除' : '确认'}
        loading={deleteMutate.isPending}
        onConfirm={confirmState.onConfirm}
        onCancel={() => { if (!deleteMutate.isPending) closeConfirm() }}
      />
      <SaleCancelDialog open={!!cancelOrder || !!cancel.recovery?.pending} title={(cancelOrder?.shippedTotalQty ?? 0)>0 ? '关闭剩余未发' : '取消订单'}
        description={`${cancelOrder?.orderNo || `原订单 #${cancel.recovery?.pending?.resourceId}`}：${(cancelOrder?.shippedTotalQty ?? 0)>0 ? '保留已出库事实并关闭剩余未发部分。' : '按原流程取消订单。'}已拣实物仍需仓库在原任务扫码归还。`}
        reason={cancelReason} onReasonChange={setCancelReason} loading={cancel.isPending || !!cancel.recovery?.busy}
        frozen={!!cancel.recovery?.pending && !cancel.recovery.busy} error={cancel.recovery?.error || cancel.error?.message}
        confirmText="确认取消" onCancel={()=>{setCancelOrder(null);setCancelReason('')}}
        onConfirm={async()=>{
          if(!cancelOrder)return
          try {
            await cancel.mutateAsync({id:cancelOrder.id,changeReason:cancelReason})
            setCancelOrder(null); setCancelReason('')
          } catch { /* 失败保留原输入与请求。 */ }
        }}>
        <SaleCancelRecoveryNotice recovery={cancel.recovery} onConfirmed={()=>{setCancelOrder(null);setCancelReason('')}} />
      </SaleCancelDialog>

      {/* 打印预览全屏遮罩 */}
      {printOrder && (
        <PrintPreviewOverlay order={printOrder} onClose={() => setPrintOrder(null)} />
      )}

      {/* 发货清单预览遮罩 */}
      {packingListTarget && (
        <PackingListOverlay
          saleOrderId={packingListTarget.orderId}
          orderNo={packingListTarget.orderNo}
          onClose={() => setPackingListTarget(null)}
        />
      )}

      <SaleQueryDialog
        open={queryOpen}
        initial={initialQuery}
        resetValues={{ startDate: defaultRange.start, endDate: defaultRange.end }}
        onClose={() => setQueryOpen(false)}
        onApply={applyQuery}
      />

      <StockShortageDialog
        open={!!shortageDialog}
        onClose={() => setShortageDialog(null)}
        shortages={shortageDialog?.shortages ?? []}
      />

      <ReserveAllocationDialog
        open={!!reserveDialogOrderId}
        orderId={reserveDialogOrderId}
        onClose={() => setReserveDialogOrderId(null)}
        onShortage={(orderId, shortages) => setShortageDialog({ orderId, shortages })}
      />
    </div>
  )
}
