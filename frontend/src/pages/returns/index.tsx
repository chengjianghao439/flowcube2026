import { DocumentNumberLink } from '@/components/shared/DocumentNumberLink'
import { OrderStatusFilter } from '@/components/shared/OrderStatusFilter'
import { RETURN_STATUS_OPTIONS } from './constants'
import { useWorkspaceSearchParams, useWorkspacePath } from '@/hooks/useWorkspaceSearchParams'
import { money } from '@/lib/format'
import { returnNet } from './sale/form/returnSourcePresentation'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useActiveWorkspaceTab } from '@/hooks/useActiveWorkspaceTab'
import { useLocation, useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useSectionActive } from '@/components/layout/SectionVisibilityContext'
import { captureKitReadOwner, assertKitReadOwner } from '@/hooks/useKits'
import { commercialReadConfig } from '@/api/sale-commercial'
import { QueryChips } from '@/components/shared/QueryChips'
import PageHeader from '@/components/shared/PageHeader'
import DataTable from '@/components/shared/DataTable'
import ListSummary from '@/components/shared/ListSummary'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { EmptyState } from '@/components/shared/EmptyState'
import { AppliedDateRange } from '@/components/shared/AppliedDateRange'
import { Button } from '@/components/ui/button'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import TableActionsMenu from '@/components/shared/TableActionsMenu'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { getPurchaseReturnsApi, getPurchaseReturnDetailApi, confirmPurchaseReturnApi, cancelPurchaseReturnApi, getSaleReturnsApi, getSaleReturnDetailApi, confirmSaleReturnApi, cancelSaleReturnApi } from '@/api/returns'
import { ApiClientError } from '@/api/client'
import { downloadExport } from '@/lib/exportDownload'
import { OrderPrintOverlay } from '@/components/print/OrderPrintOverlay'
import { mapReturnOrderToPrint } from '@/lib/orderPrintData'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import { toast } from '@/lib/toast'
import { useWorkspaceStore } from '@/store/workspaceStore'
import { formatDisplayDateTime, defaultRangeYmds } from '@/lib/dateTime'
import { readStringParam, upsertSearchParams } from '@/lib/urlSearchParams'
import ReturnQueryDialog, { type ReturnQueryValues } from './ReturnQueryDialog'
import type { PurchaseReturn, SaleReturn, SaleReturnCancelResult } from '@/api/returns'
import type { TableColumn } from '@/types'

type RowType = PurchaseReturn | SaleReturn
type ReturnType = 'purchase' | 'sale'

/** 列表行没有商品明细。预览必须使用本次读取的同一张退货单，不能把摘要当空明细打印。 */
function ReturnPrintPreview({ target, type, onClose }: { target: RowType; type: ReturnType; onClose: () => void }) {
  const [owner] = useState(captureKitReadOwner)
  const { data, isError, isFetching } = useQuery({
    queryKey: ['return-print', type, target.id, target.returnNo, owner.baseURL, owner.userId, owner.sessionGeneration],
    queryFn: async ({ signal }) => {
      assertKitReadOwner(owner)
      const detail = type === 'purchase'
        ? await getPurchaseReturnDetailApi(target.id)
        : await getSaleReturnDetailApi(target.id, { ...commercialReadConfig(owner), signal })
      assertKitReadOwner(owner)
      if (detail.id !== target.id || detail.returnNo !== target.returnNo || !detail.items?.length) {
        throw new Error('退货单明细缺失或与所选退货单不符')
      }
      return mapReturnOrderToPrint({ ...detail, type })
    },
    retry: false, gcTime: 0, refetchOnMount: 'always', refetchOnWindowFocus: false,
  })
  useEffect(() => {
    if (!isError) return
    toast.error('未能读取这张退货单的完整明细，请刷新后重试。')
    onClose()
  }, [isError, onClose])
  if (isError) return null
  if (!data || isFetching) return <span role="status" className="text-sm text-muted-foreground">正在加载退货明细…</span>
  return <OrderPrintOverlay templateType={3} title={target.returnNo} {...data} onClose={onClose} />
}

/** 默认筛选的天数窗口（最近一周，含今天），口径与销售/采购/收货/调拨一致 */
const DEFAULT_RANGE_DAYS = 7

const QUICK_STATUSES = [
  { value: '', label: '全部退货单' },
  ...RETURN_STATUS_OPTIONS,
]

export default function ReturnsPage() {
  const active = useSectionActive()
  const { can } = usePermission()
  const canView = can(PERMISSIONS.RETURN_ORDER_VIEW)
  const canPrint = can(PERMISSIONS.PRINT_TEMPLATE_VIEW)
  const permissionRef = useRef(can)
  permissionRef.current = can
  const qc = useQueryClient()
  const navigate = useNavigate()
  const ownPath = useWorkspacePath()
  const { addTab } = useWorkspaceStore()
  const [searchParams, setSearchParams] = useWorkspaceSearchParams()

  /**
   * 退货类型由路由决定：/returns/purchase 与 /returns/sale 分别挂在「采购」「销售」菜单下，
   * 各自是独立的工作区标签（筛选互不干扰）。旧地址 /returns 经 alias 落到采购退货。
   */
  const type: ReturnType = ownPath.startsWith('/returns/sale') ? 'sale' : 'purchase'
  const partyLabel = type === 'purchase' ? '供应商' : '客户'

  const [queryOpen, setQueryOpen] = useState(false)
  const [confirmState, setConfirmState] = useState<{ open: boolean; title: string; description: string; onConfirm: () => void }>({ open: false, title: '', description: '', onConfirm: () => {} })
  const openConfirm = (title: string, description: string, onConfirm: () => void) => setConfirmState({ open: true, title, description, onConfirm })
  const closeConfirm = () => setConfirmState(s => ({ ...s, open: false }))
  const [pendingId, setPendingId] = useState<number | null>(null)
  const [printTarget, setPrintTarget] = useState<RowType | null>(null)

  // ── 当前生效的筛选（全部存于 URL 参数，刷新/分享可保留） ──
  const keyword       = readStringParam(searchParams, 'keyword')
  const remark        = readStringParam(searchParams, 'remark')
  const operatorId    = Number(searchParams.get('operatorId') || '') || null
  const operatorName  = readStringParam(searchParams, 'operatorName')
  const statusFilter  = readStringParam(searchParams, 'status')
  const productId     = Number(searchParams.get('productId') || '') || null
  const productCode   = readStringParam(searchParams, 'productCode')
  const productName   = readStringParam(searchParams, 'productName')
  const partyId       = Number(searchParams.get('partyId') || '') || null
  const partyName     = readStringParam(searchParams, 'partyName')
  const warehouseId   = Number(searchParams.get('warehouseId') || '') || null
  const warehouseName = readStringParam(searchParams, 'warehouseName')
  const startDate     = readStringParam(searchParams, 'startDate')
  const endDate       = readStringParam(searchParams, 'endDate')

  const apiList   = type === 'purchase' ? getPurchaseReturnsApi : getSaleReturnsApi
  const confirmFn = type === 'purchase' ? confirmPurchaseReturnApi : confirmSaleReturnApi
  const cancelFn  = type === 'purchase' ? cancelPurchaseReturnApi : cancelSaleReturnApi
  const partyParamKey = type === 'purchase' ? 'supplierId' : 'customerId'

  const PAGE_SIZE = 20

  // 默认窗口在「构造查询参数处」兜底（与销售/采购/收货/调拨同一写法）：不依赖那个只跑一次的
  // effect，因此首次打开与从菜单切回已挂载页签的范围一致。range=all 是「清空」的显式意图（看全部）。
  const rangeAll = searchParams.get('range') === 'all'
  const defaultRange = useMemo(() => defaultRangeYmds(DEFAULT_RANGE_DAYS), [])
  const useDefaultRange = !rangeAll && !startDate && !endDate
  const effectiveStartDate = useDefaultRange ? defaultRange.start : startDate
  const effectiveEndDate = useDefaultRange ? defaultRange.end : endDate

  const { data, isLoading, isFetching, isError, error, refetch } = useQuery({
    queryKey: ['returns', type, { keyword, remark, operatorId, statusFilter, productId, partyId, warehouseId, effectiveStartDate, effectiveEndDate }],
    enabled: canView,
    queryFn: () => apiList({
      page: 1,
      pageSize: PAGE_SIZE,
      keyword,
      remark: remark || undefined,
      operatorId: operatorId || undefined,
      status: statusFilter || undefined,
      productId: productId || undefined,
      [partyParamKey]: partyId || undefined,
      warehouseId: warehouseId || undefined,
      startDate: effectiveStartDate || undefined,
      endDate: effectiveEndDate || undefined,
    }).then(r => r!),
  })
  const total = data?.pagination?.total ?? 0
  const inv = () => qc.invalidateQueries({ queryKey: ['returns', type] })
  const partyKey = type === 'purchase' ? 'supplierName' : 'customerName'

  const mut = (fn: () => Promise<unknown>, id?: number) => {
    if (!permissionRef.current(PERMISSIONS.RETURN_ORDER_CONFIRM)) return
    if (id) setPendingId(id)
    fn()
      .then(inv)
      .catch(() => { /* 失败已由全局拦截器弹 toast，这里吞掉避免 unhandledrejection */ })
      .finally(() => { if (id) setPendingId(null) })
  }

  // 取消销售退货：已有合格品入库时后端不会直接取消，而是生成返货出库单（202），
  // 货要等仓库按出库流程退回客户后这张退货单才真正取消。必须把单号告诉用户，
  // 否则用户以为已经取消、仓库那边却还挂着一张待出库任务。
  const cancelReturn = (row: RowType, onSettled?: () => void) => {
    if (!permissionRef.current(PERMISSIONS.RETURN_ORDER_CANCEL)) return
    setPendingId(row.id)
    cancelFn(row.id)
      .then((res) => {
        const reverse = res as SaleReturnCancelResult | null
        if (reverse?.pendingReverse) {
          toast.success(
            reverse.alreadyRequested
              ? `该退货单已有进行中的返货出库单 ${reverse.taskNo}，无需重复申请`
              : `退货单已有合格品入库，已生成返货出库单 ${reverse.taskNo}；请到仓库任务中完成返货出库，出库后退货单自动取消`,
            8000,
          )
        } else {
          toast.success('已取消')
        }
        return inv()
      })
      .catch(() => { /* 失败已由全局拦截器弹 toast */ })
      .finally(() => { setPendingId(null); onSettled?.() })
  }

  function updateParams(updates: Record<string, string | number | null | undefined>) {
    setSearchParams(upsertSearchParams(searchParams, updates))
  }

  const activeTab = useActiveWorkspaceTab()
  const { hash } = useLocation()
  // 首次打开：把默认窗口写进 URL（便于分享与回看）。这只是让 URL 反映筛选，
  // 真正的筛选兜底在构造查询处——所以即使这个 effect 没跑（页签已挂载），范围也一致。
  useEffect(() => {
    if (!startDate && !endDate && searchParams.get('range') !== 'all') {
      if (!activeTab) return
      const params = upsertSearchParams(searchParams, { startDate: defaultRange.start, endDate: defaultRange.end })
      navigate({ search: params.toString(), hash }, { replace: true })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function goToNew() {
    if (!can(PERMISSIONS.RETURN_ORDER_CREATE)) return
    const path = `/returns/${type}/new`
    addTab({ key: path, title: type === 'purchase' ? '新建采购退货单' : '新建销售退货单', path })
    navigate(path)
  }
  function goToDetail(row: RowType) {
    const path = `/returns/${type}/${row.id}`
    addTab({ key: path, title: row.returnNo, path })
    navigate(path)
  }

  // 导出参数（与列表当前筛选保持一致）
  const exportParams = {
    ...(keyword ? { keyword } : {}),
    ...(remark ? { remark } : {}),
    ...(operatorId ? { operatorId: String(operatorId) } : {}),
    ...(statusFilter ? { status: statusFilter } : {}),
    ...(productId ? { productId: String(productId) } : {}),
    ...(partyId ? { [partyParamKey]: String(partyId) } : {}),
    ...(warehouseId ? { warehouseId: String(warehouseId) } : {}),
    ...(effectiveStartDate ? { startDate: effectiveStartDate } : {}),
    ...(effectiveEndDate ? { endDate: effectiveEndDate } : {}),
  }

  // 查询弹窗初始值：日期用「当前实际生效」的范围（含默认窗口），用户打开就能看见
  const initialQuery = useMemo<ReturnQueryValues>(() => ({
    keyword, remark, operatorId, operatorName, status: statusFilter,
    productId, productCode, productName,
    partyId, partyName,
    warehouseId, warehouseName,
    startDate: effectiveStartDate, endDate: effectiveEndDate,
  }), [keyword, remark, operatorId, operatorName, statusFilter, productId, productCode, productName, partyId, partyName, warehouseId, warehouseName, effectiveStartDate, effectiveEndDate])

  function applyQuery(v: ReturnQueryValues) {
    updateParams({
      keyword: v.keyword || null,
      remark: v.remark || null,
      operatorId: v.operatorId || null,
      operatorName: v.operatorName || null,
      status: v.status || null,
      productId: v.productId || null,
      productCode: v.productCode || null,
      productName: v.productName || null,
      partyId: v.partyId || null,
      partyName: v.partyName || null,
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
      partyId: null, partyName: null,
      warehouseId: null, warehouseName: null,
      startDate: null, endDate: null,
      // 显式声明「看全部」：否则「没有日期」会被默认窗口接管，清空之后又只剩最近一周
      range: 'all',
      page: 1,
    })
  }
  function clearDateRange() {
    updateParams({ startDate: null, endDate: null, range: 'all', page: 1 })
  }

  // 当前生效筛选摘要（可逐项移除）
  const chips = [
    keyword && { key: 'keyword', label: `单号：${keyword}`, onRemove: () => updateParams({ keyword: null, page: 1 }) },
    remark && { key: 'remark', label: `备注：${remark}`, onRemove: () => updateParams({ remark: null, page: 1 }) },
    operatorId && { key: 'operator', label: `经办人：${operatorName || operatorId}`, onRemove: () => updateParams({ operatorId: null, operatorName: null, page: 1 }) },
    statusFilter && !QUICK_STATUSES.some(option => option.value === statusFilter) && { key: 'status', label: `状态：${statusFilter}`, onRemove: () => updateParams({ status: null, page: 1 }) },
    partyId && { key: 'party', label: `${partyLabel}：${partyName || partyId}`, onRemove: () => updateParams({ partyId: null, partyName: null, page: 1 }) },
    warehouseId && { key: 'warehouse', label: `仓库：${warehouseName || warehouseId}`, onRemove: () => updateParams({ warehouseId: null, warehouseName: null, page: 1 }) },
    productId && { key: 'product', label: `商品：${productName || productId}`, onRemove: () => updateParams({ productId: null, productCode: null, productName: null, page: 1 }) },
  ].filter(Boolean) as { key: string; label: string; onRemove: () => void }[]

  const columns: TableColumn<RowType>[] = [
    { key: 'returnNo', title: '退货单号', width: 156, minWidth: 148, render: (_, row) => (
      <DocumentNumberLink value={row.returnNo} onOpen={() => goToDetail(row)} />
    ) },
    { key: partyKey, title: partyLabel, width: 140 },
    { key: 'warehouseName', title: '仓库', width: 124 },
    { key: 'totalAmount', title: '金额', width: 140, align: 'right', render: (v, row) => {
      const isSourceReturn = type === 'sale' && (row as SaleReturn).commercialModel === 'kit-v1'
      const meaning = row.status === 3 ? '本单实际净冲减' : row.status === 4 ? '已取消退货单原金额' : '预计最多冲减；合格入仓完成后确定实际净额'
      return <span className="tabular-nums" title={isSourceReturn ? meaning : undefined}>{isSourceReturn ? `¥${returnNet(Number(v))}` : money(Number(v))}</span>
    } },
    { key: 'status', title: '状态', width: 90, render: (v, row) => {
      const status = v as number
      const tone = status === 3 ? 'success' : status === 4 ? 'danger' : status === 1 ? 'draft' : 'active'
      return <SoftStatusLabel label={(row as RowType).statusName} tone={tone} />
    } },
    { key: 'operatorName', title: '经办人', width: 112, minWidth: 112 },
    { key: 'createdAt', title: '创建时间', width: 150, minWidth: 150, render: v => <span className="tabular-nums text-muted-foreground">{formatDisplayDateTime(String(v))}</span> },
    {
      key: 'remark', title: '备注', expandableText: true, width: 172,
      render: (v) => v
        ? <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere] text-muted-foreground" title={String(v)}>{String(v)}</span>
        : <span className="text-muted-foreground">—</span>
    },
    { key: 'id', title: '操作', width: 140, render: (_, row) => {
      const r = row as RowType
      return (
        <TableActionsMenu menuHeading={r.returnNo}
          primaryLabel="详情"
          primaryVariant="outline"
          onPrimaryClick={() => goToDetail(r)}
          items={[
            ...(r.status === 1 && can(PERMISSIONS.RETURN_ORDER_CONFIRM) ? [{
              label: pendingId === r.id ? '处理中…' : '确认',
              onClick: () => mut(() => confirmFn(r.id), r.id),
              disabled: pendingId === r.id,
            }] : []),
            ...(canPrint ? [{ label: '打印', afterMenuClose: true, onClick: () => setPrintTarget(r) }] : []),
            ...((r.status === 1 || r.status === 2) && can(PERMISSIONS.RETURN_ORDER_CANCEL) ? [{
              label: pendingId === r.id ? '处理中…' : '取消退货单',
              afterMenuClose: true,
              onClick: () => openConfirm(
                '取消退货单',
                type === 'sale'
                  ? '确认取消此退货单？若该退货单已有合格品入库，系统不会直接取消，而是生成一张返货出库单，等仓库把这批货退回客户后自动取消。'
                  : '确认取消此退货单？',
                () => cancelReturn(r, closeConfirm),
              ),
              disabled: pendingId === r.id,
              destructive: true,
              separatorBefore: true,
            }] : []),
          ]}
        />
      )
    } },
  ]

  const title = type === 'purchase' ? '采购退货' : '销售退货'
  const description = type === 'purchase' ? '退回供应商，出库减少库存。' : '查看退货单、收货与质检进度；上架完成后更新库存和应收。'
  if (!canView || (error instanceof ApiClientError && error.status === 403)) {
    return (
      <div className="space-y-4">
        <PageHeader title={title} description={description} />
        <EmptyState variant="no-permission" description="当前账号无权查看退货单。" />
      </div>
    )
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title={title}
        description={description}
        actions={
          <>
            <Button variant="outline"
              onClick={() => downloadExport(type === 'purchase' ? '/export/purchase-returns' : '/export/sale-returns', exportParams).catch(e => toast.error((e as Error).message))}>
              导出 Excel
            </Button>
            <Button variant="outline" onClick={() => setQueryOpen(true)}>查询</Button>
            {can(PERMISSIONS.RETURN_ORDER_CREATE) && <Button onClick={goToNew}>新建{type === 'purchase' ? '采购' : '销售'}退货单</Button>}
          </>
        }
      />

      <div className="fc-filter-bar">
        <div className="sample-status-strip">
          <OrderStatusFilter label={type === 'purchase' ? '采购退货状态分类' : '销售退货状态分类'} value={statusFilter} options={QUICK_STATUSES}
            onChange={status => updateParams({ status: status || null, page: 1 })} />
        </div>
        <div className="fc-filter-bar-filters" aria-label="已应用筛选">
          <AppliedDateRange label="创建日期" startDate={effectiveStartDate} endDate={effectiveEndDate} onClear={clearDateRange} />
          <QueryChips
            inline
            chips={chips.map(c => ({ key: c.key, text: c.label, onClear: c.onRemove }))}
            onClearAll={clearAll}
            showClearAll={chips.length > 0 || Boolean(statusFilter || effectiveStartDate || effectiveEndDate)}
          />
        </div>
      </div>

      {isError ? <QueryErrorState error={error} onRetry={() => void refetch()} /> : (
        <DataTable fluid virtualized scrollLabel={type === 'purchase' ? '采购退货单表格' : '销售退货单表格'} columnStorageKey={`returns:${type}:v2`} columns={columns} data={(data?.list || []) as RowType[]} loading={isLoading} isFetching={isFetching} retainFocusedRow={!!(confirmState.open || printTarget)} onRowDoubleClick={goToDetail}
          emptyText={chips.length || statusFilter || effectiveStartDate || effectiveEndDate ? '没有符合条件的退货单' : '暂无退货单'} />
      )}

      {!isError && !isLoading && data && <ListSummary total={total} unit="单" loaded={data.list.length} truncated={Boolean((data as { truncated?: boolean }).truncated)} />}

      <ConfirmDialog
        open={confirmState.open}
        title={confirmState.title}
        description={confirmState.description}
        variant={confirmState.title.includes('取消') ? 'destructive' : 'default'}
        confirmText={confirmState.title.includes('取消') ? '确认取消' : '确认'}
        loading={pendingId !== null}
        onConfirm={confirmState.onConfirm}
        onCancel={() => { if (pendingId === null) closeConfirm() }}
      />

      {active && canPrint && printTarget && (
        <ReturnPrintPreview key={printTarget.id} target={printTarget} type={type} onClose={() => setPrintTarget(null)} />
      )}

      <ReturnQueryDialog
        open={queryOpen}
        type={type}
        initial={initialQuery}
        resetValues={{ startDate: defaultRange.start, endDate: defaultRange.end }}
        onClose={() => setQueryOpen(false)}
        onApply={applyQuery}
      />
    </div>
  )
}
