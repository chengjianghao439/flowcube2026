import TableActionsMenu from '@/components/shared/TableActionsMenu'
import { ResizableTable } from '@/components/shared/ResizableTable'
import { TableScrollArea } from '@/components/shared/TableScrollArea'
import { inventoryLogQuantity } from '@/lib/inventoryLogQuantity'
import { qty as formatQty } from '@/lib/format'
import { VirtualTableBody, VIRTUAL_TABLE_THRESHOLD } from '@/components/shared/VirtualTableBody'
import { ContentTabs } from '@/components/shared/ContentTabs'
import { TabPathContext } from '@/components/layout/TabPathContext'
import { useActiveWorkspaceTab } from '@/hooks/useActiveWorkspaceTab'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { ProductIdentitySummary } from '@/components/shared/ProductIdentitySummary'
import { SummaryStrip } from '@/components/shared/SummaryStrip'
import { productIdentityColumns } from '@/components/shared/productIdentityColumns'
import { useProductQtyPolicies } from '@/hooks/useProductQtyPolicies'
import { qtyStep, quantityInputError } from '@/lib/qtyStep'
import { ImportSteps } from '@/components/shared/ImportSteps'
import { useEffect, useState, useRef, useContext, useId, useMemo } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { useWorkspaceStore } from '@/store/workspaceStore'
import { QueryChips } from '@/components/shared/QueryChips'
import { downloadExport } from '@/lib/exportDownload'
import { toast } from '@/lib/toast'
import PageHeader from '@/components/shared/PageHeader'
import DataTable from '@/components/shared/DataTable'
import { AppliedDateRange } from '@/components/shared/AppliedDateRange'
import ListSummary from '@/components/shared/ListSummary'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { InventoryQuantitySummary } from './InventoryQuantitySummary'
import { summarizeInventoryQuantities } from './inventoryQuantities'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import type { StatusTone } from '@/lib/statusTone'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { useLogs, useOutbound, useInventoryOverview } from '@/hooks/useInventory'
import { createStockOutboundOrderApi, type StockOutboundReasonType } from '@/api/stock-outbound'
import { createRequestKey } from '@/lib/requestKey'
import { useWarehousesActive } from '@/hooks/useWarehouses'
import { ProductFinder } from '@/components/finder'
import { PickerField } from '@/components/shared/PickerField'
import { WarehouseSelect } from '@/components/shared/WarehouseSelect'
import ContainerDrawer from '@/components/shared/ContainerDrawer'
import ReservationDetailsDialog from './ReservationDetailsDialog'
import CategoryPathDisplay from '@/components/shared/CategoryPathDisplay'
import { useCategoryTree } from '@/hooks/useCategories'
import { formatDisplayDateTime, defaultRangeYmds } from '@/lib/dateTime'
import InventoryOverviewQueryDialog, { type InventoryOverviewQueryValues } from './InventoryOverviewQueryDialog'
import InventoryLogsQueryDialog, { type InventoryLogsQueryValues } from './InventoryLogsQueryDialog'
import type { InventoryLog, InventoryOverviewItem } from '@/types/inventory'
import type { TableColumn } from '@/types'
import type { Category } from '@/types/categories'
import { readNullableIntParam, readStringParam, upsertSearchParams } from '@/lib/urlSearchParams'
import { getStockImportStatusApi, importStockApi, stockImportRequestKey, type ImportStockResult } from '@/api/inventory'
import { StockInitApprovalDialog } from './components/StockInitApprovalDialog'

const inventoryColumns: (TableColumn<object> & { headerTitle?: string })[] = [
  { key: 'productName', title: '商品', width: 290 },
  { key: 'warehouseName', title: '仓库', width: 136 },
  { key: 'onHand', title: '在库数量', width: 94, align: 'right' },
  { key: 'reserved', title: '已预占', width: 88, align: 'right' },
  { key: 'available', title: '可用库存', headerTitle: '按商品、仓库扣减预占，最低显示为 0', width: 94, align: 'right' },
  { key: 'inTransitQty', title: '在途', headerTitle: '含待审批及已下单采购的未上架量、调拨在途量。以销售占库时的可承诺量为准', width: 84, align: 'right' },
  { key: 'unit', title: '单位', width: 60 },
  { key: 'categoryPath', title: '分类路径', width: 116 },
  { key: 'updatedAt', title: '最近更新', headerTitle: '本商品在该仓的库存记录更新时间', width: 148 },
  { key: 'actions', title: '操作', width: 112 },
]

const inventoryRowKey = (row: InventoryOverviewItem) => row.id

type Tab = 'overview' | 'logs'

const emptyOp = {
  productId: '',  productName: '',
  warehouseId: '', warehouseName: '',
  quantity: '', unitPrice: '', remark: '',
}

function AvailableBadge({ available, onHand }: { available: number; onHand: number }) {
  if (available <= 0) return <span className="font-semibold text-destructive-ink">0</span>
  const ratio = onHand > 0 ? available / onHand : 1
  const cls = ratio < 0.2 ? 'text-warning-ink font-medium' : 'text-success-ink font-medium'
  return <span className={cls}>{formatQty(available)}</span>
}

function findCatName(nodes: Category[], id: number): string | null {
  for (const n of nodes) {
    if (n.id === id) return n.name
    if (n.children?.length) {
      const found = findCatName(n.children, id)
      if (found) return found
    }
  }
  return null
}

/** 出入库记录默认筛选的天数窗口（最近一周，含今天），口径与单据列表一致 */
const LOG_DEFAULT_RANGE_DAYS = 7

// ─── 主页面 ───────────────────────────────────────────────────────────────────

export default function InventoryPage() {
  const { can } = usePermission()
  const navigate = useNavigate()
  const addTab = useWorkspaceStore(s => s.addTab)
  const active = useActiveWorkspaceTab()
  const tabPath = useContext(TabPathContext)
  const [locationSearchParams, setSearchParams] = useSearchParams()
  const searchParams = tabPath ? new URLSearchParams(tabPath.split('?')[1] || '') : locationSearchParams
  const tab = (searchParams.get('tab') === 'logs' ? 'logs' : 'overview') as Tab

  // 总览参数
  const keyword = readStringParam(searchParams, 'keyword')
  const warehouseId = readNullableIntParam(searchParams, 'warehouseId')
  const warehouseName = readStringParam(searchParams, 'warehouseName')
  const categoryId = readNullableIntParam(searchParams, 'categoryId')

  // 日志参数
  const rawLogType = Number(searchParams.get('logType') || '')
  const logType = Number.isInteger(rawLogType) && rawLogType > 0 ? rawLogType : null
  const logProductId = readNullableIntParam(searchParams, 'logProductId')
  const logProductName = readStringParam(searchParams, 'logProductName')
  const logWarehouseId = readNullableIntParam(searchParams, 'logWarehouseId')
  const logWarehouseName = readStringParam(searchParams, 'logWarehouseName')
  const logStartDate = readStringParam(searchParams, 'logStartDate')
  const logEndDate = readStringParam(searchParams, 'logEndDate')

  // 总览和流水分别按当前筛选条件读取完整列表。

  // 容器侧滑
  const [drawerItem, setDrawerItem] = useState<InventoryOverviewItem | null>(null)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [reservationItem, setReservationItem] = useState<InventoryOverviewItem | null>(null)

  // 查询弹窗
  const [overviewQueryOpen, setOverviewQueryOpen] = useState(false)
  const [logsQueryOpen, setLogsQueryOpen] = useState(false)

  // 库存导入弹窗与期初待确认弹窗
  const [importOpen, setImportOpen] = useState(false)
  const [stockInitApprovalOpen, setStockInitApprovalOpen] = useState(false)
  const [importing, setImporting] = useState(false)
  const [importResult, setImportResult] = useState<ImportStockResult | null>(null)
  const importFileRef = useRef<HTMLInputElement>(null)

  // 出库弹窗
  const [opOpen, setOpOpen] = useState(false)
  const [form, setForm] = useState(emptyOp)
  const outboundQuantityId = useId()
  const [outboundQuantityBadInput, setOutboundQuantityBadInput] = useState(false)
  const outboundProductId = Number(form.productId) || 0
  const allowDecimalOf = useProductQtyPolicies([outboundProductId])
  const outboundAllowsDecimal = allowDecimalOf(outboundProductId)
  const outboundQuantity = Number(form.quantity)
  const outboundQuantityError = outboundQuantityBadInput ? '请输入有效数量' : form.quantity
    ? quantityInputError(form.quantity, !outboundAllowsDecimal) || (outboundQuantity <= 0 ? '数量必须大于 0' : null)
    : null
  const [productFinderOpen,  setProductFinderOpen]  = useState(false)

  const PAGE_SIZE = 20

  // 出入库记录按天累积（每次库存动作一条），默认窗口在「构造查询参数处」兜底，不依赖 effect：
  // 首次打开与切回已挂载页签范围一致。logRange=all 是「清空」写下的显式意图（看全部）。
  const logRangeAll = searchParams.get('logRange') === 'all'
  const defaultLogRange = useMemo(() => defaultRangeYmds(LOG_DEFAULT_RANGE_DAYS), [])
  const useDefaultLogDates = !logStartDate && !logEndDate && !logRangeAll
  const effectiveLogStartDate = useDefaultLogDates ? defaultLogRange.start : logStartDate
  const effectiveLogEndDate = useDefaultLogDates ? defaultLogRange.end : logEndDate

  const { data: overview, isLoading: overviewLoading, isFetching: overviewFetching, isPlaceholderData: overviewPlaceholder,
    isPaused: overviewPaused, error: overviewError, refetch: retryOverview } = useInventoryOverview({
    page: 1, pageSize: PAGE_SIZE, keyword, warehouseId, categoryId,
  }, active && tab === 'overview')
  const { data: logs, isLoading: logLoading, isFetching: logFetching, isPaused: logPaused,
    error: logError, refetch: retryLogs } = useLogs({
    page: 1, pageSize: PAGE_SIZE, type: logType,
    productId: logProductId ?? undefined, warehouseId: logWarehouseId ?? undefined,
    startDate: effectiveLogStartDate || undefined, endDate: effectiveLogEndDate || undefined,
  }, active && tab === 'logs')
  const overviewTotal = overview?.pagination?.total ?? 0
  const logsTotal = logs?.pagination?.total ?? 0
  const logReadState = logPaused ? 'paused' : logFetching || logLoading ? 'loading'
    : logError ? 'failed' : logs ? 'ready' : 'loading'
  const { data: warehouses } = useWarehousesActive()
  const canViewCategory = can(PERMISSIONS.CATEGORY_VIEW)
  const { data: categoryTree = [] } = useCategoryTree(undefined, active && tab === 'overview' && canViewCategory && categoryId != null)
  const { isPending: legacyPending, recovery } = useOutbound({ productName: form.productName, warehouseName: form.warehouseName || (warehouses ?? []).find(w => w.id === Number(form.warehouseId))?.name || '' })
  const [submittingOtherOut, setSubmittingOtherOut] = useState(false)
  const [reasonType, setReasonType] = useState<StockOutboundReasonType>('other')
  const isPending = submittingOtherOut || legacyPending
  const opFrozen = isPending || !!recovery?.blocked
  const outboundDisabled = opFrozen || !form.productId || !form.warehouseId || !form.quantity || !!outboundQuantityError
  const outboundOutcomeKey = recovery?.lastOutcome?.requestKey
  useEffect(() => {
    if (recovery?.lastOutcome?.phase === 'success') { setForm(emptyOp); setOpOpen(false) }
  }, [outboundOutcomeKey, recovery?.lastOutcome?.phase])
  const setF = (k: string, v: string) => {
    if (!opFrozen) {
      outboundCreateKeyRef.current = null
      setForm(f => ({ ...f, [k]: v }))
    }
  }
  const outboundCreateKeyRef = useRef<string | null>(null)

  function updateParams(updates: Record<string, string | number | null | undefined>) {
    setSearchParams(upsertSearchParams(searchParams, updates))
  }

  function openOp() {
    if (!can(PERMISSIONS.INVENTORY_ADJUST)) return
    outboundCreateKeyRef.current = null
    setForm(emptyOp)
    setReasonType('other')
    setOutboundQuantityBadInput(false)
    setOpOpen(true)
  }
  async function handleOp(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (outboundDisabled || !can(PERMISSIONS.INVENTORY_ADJUST)) return
    setSubmittingOtherOut(true)
    if (!outboundCreateKeyRef.current) {
      outboundCreateKeyRef.current = createRequestKey('stock_outbound.create')
    }
    try {
      const created = await createStockOutboundOrderApi({
        warehouseId: +form.warehouseId,
        reasonType,
        remark: form.remark || undefined,
        submit: true,
        items: [{
          productId: outboundProductId,
          quantity: outboundQuantity,
          unitPrice: form.unitPrice ? +form.unitPrice : null,
        }],
      }, outboundCreateKeyRef.current)
      toast.success(`已提交其他出库申请 ${created.orderNo}，请仓库在 PDA「其他报废出库」扫码来源箱完成出库`)
      outboundCreateKeyRef.current = null
      setForm(emptyOp)
      setOpOpen(false)
    } catch (err) {
      toast.error((err as Error).message || '提交其他出库申请失败')
    } finally {
      setSubmittingOtherOut(false)
    }
  }

  const quantitySummary = useMemo(() => summarizeInventoryQuantities(overview), [overview])
  const quantityReadState = overviewError ? 'failed' : overviewPaused ? 'paused'
    : overviewLoading || overviewFetching || overviewPlaceholder || !overview ? 'loading' : 'ready'
  // 同条件后台刷新保留滚动位置。切换筛选、读取失败或离线时，不再显示旧仓库的可操作行。
  const refreshingOverview = quantityReadState === 'loading' && overview && !overviewPlaceholder && !overviewLoading
  const showOverviewRows = quantityReadState === 'ready' || refreshingOverview
  const list = showOverviewRows && overview ? overview.list : []
  const skuCount = quantityReadState === 'ready' ? overview?.stats?.totalSkus : undefined
  const explainNet = quantityReadState === 'ready' && quantitySummary.state === 'ready' && overviewTotal > 1
    && quantitySummary.groups.some(group => group.reserved > 0)
  /** 库存增减按财务直觉取色：入库=增(绿) · 出库=减(红) · 调整=中性标识 */
  const TYPE_TONE: Record<number, StatusTone> = { 1: 'success', 2: 'danger', 3: 'info' }
  const TYPE_NAMES: Record<number, string> = { 1: '入库', 2: '出库', 3: '调整' }

  const catName = canViewCategory && categoryId ? findCatName(categoryTree, categoryId) : null
  const overviewWarehouseName = warehouseId ? (warehouseName || (warehouses ?? []).find((w: { id: number; name: string }) => w.id === warehouseId)?.name) || null : null
  const logsWarehouseName = logWarehouseId ? (warehouses ?? []).find((w: { id: number; name: string }) => w.id === logWarehouseId)?.name ?? null : null
  // ── 查询弹窗初始值 / 应用 ──
  const initialOverviewQuery = useMemo<InventoryOverviewQueryValues>(() => ({ keyword, categoryId, warehouseId, warehouseName: warehouseName || '' }), [keyword, categoryId, warehouseId, warehouseName])
  function applyOverviewQuery(v: InventoryOverviewQueryValues) {
    updateParams({
      keyword: v.keyword || null,
      categoryId: v.categoryId || null,
      warehouseId: v.warehouseId || null,
      warehouseName: v.warehouseName || null,
      page: 1,
    })
    setOverviewQueryOpen(false)
  }

  const initialLogsQuery = useMemo<InventoryLogsQueryValues>(() => ({
    type: logType,
    productId: logProductId, productCode: '', productName: logProductName,
    warehouseId: logWarehouseId, warehouseName: logWarehouseName || logsWarehouseName || '',
    // 日期用「当前实际生效」的范围（含默认窗口），用户打开就能看见
    startDate: effectiveLogStartDate, endDate: effectiveLogEndDate,
  }), [logType, logProductId, logProductName, logWarehouseId, logWarehouseName, logsWarehouseName, effectiveLogStartDate, effectiveLogEndDate])
  function applyLogsQuery(v: InventoryLogsQueryValues) {
    updateParams({
      logType: v.type || null,
      logProductId: v.productId || null,
      logProductName: v.productName || null,
      logWarehouseId: v.warehouseId || null,
      logWarehouseName: v.warehouseName || null,
      logStartDate: v.startDate || null,
      logEndDate: v.endDate || null,
      // 弹窗里清空日期＝明确要看全部；设了日期则清掉 range 标记
      logRange: (!v.startDate && !v.endDate) ? 'all' : null,
      logPage: 1,
    })
    setLogsQueryOpen(false)
  }

  // 当前生效筛选摘要（可逐项移除）
  const chips = (tab === 'overview'
    ? [
        keyword && { key: 'keyword', label: `关键字：${keyword}`, onRemove: () => updateParams({ keyword: null, page: 1 }) },
        categoryId && { key: 'category', label: `分类：${catName ?? categoryId}`, onRemove: () => updateParams({ categoryId: null, page: 1 }) },
        warehouseId && { key: 'warehouse', label: `仓库：${overviewWarehouseName ?? warehouseId}`, onRemove: () => updateParams({ warehouseId: null, warehouseName: null, page: 1 }) },
      ]
    : [
        logType && { key: 'logType', label: `类型：${TYPE_NAMES[logType] ?? logType}`, onRemove: () => updateParams({ logType: null, logPage: 1 }) },
        logProductId && { key: 'logProduct', label: `商品：${logProductName || logProductId}`, onRemove: () => updateParams({ logProductId: null, logProductName: null, logPage: 1 }) },
        logWarehouseId && { key: 'logWarehouse', label: `仓库：${logsWarehouseName ?? logWarehouseId}`, onRemove: () => updateParams({ logWarehouseId: null, logWarehouseName: null, logPage: 1 }) },
      ]
  ).filter(Boolean) as { key: string; label: string; onRemove: () => void }[]

  function clearAll() {
    if (tab === 'overview') {
      updateParams({ keyword: null, categoryId: null, warehouseId: null, warehouseName: null, page: 1 })
    } else {
      updateParams({ logType: null, logProductId: null, logProductName: null, logWarehouseId: null, logWarehouseName: null, logStartDate: null, logEndDate: null, logRange: 'all', logPage: 1 })
    }
  }

  const logCols: TableColumn<InventoryLog>[] = [
    { key: 'createdAt', title: '时间', width: 186, noWrap: true, render: v => <span className="tabular-nums">{formatDisplayDateTime(v, '—', 'second')}</span> },
    { key: 'typeName', title: '类型', width: 76, render: (_, r) => <SoftStatusLabel label={TYPE_NAMES[r.type] ?? r.typeName ?? '其他'} tone={TYPE_TONE[r.type] ?? 'info'} /> },
    { ...productIdentityColumns({ compact: true })[0], width: 238 },
    { key: 'warehouseName', title: '仓库', width: 136 },
    { key: 'quantity', title: '作业数量', width: 126, align: 'right', render: (_, r) => (
      <span className="font-medium tabular-nums">
        {formatQty(inventoryLogQuantity(r.type, r.quantity))} {r.unit?.trim() || <span className="text-xs text-warning-ink">单位待核</span>}
      </span>
    ) },
    { key: 'beforeQty', title: '变动前', width: 90, align: 'right', render: (_, r) => <span className="tabular-nums text-muted-foreground">{formatQty(r.beforeQty)}</span> },
    { key: 'afterQty', title: '变动后', width: 90, align: 'right', render: (_, r) => <span className="tabular-nums">{formatQty(r.afterQty)}</span> },
    { key: 'supplierName', title: '供应商', width: 112, render: v => (v as string) || '—' },
    { key: 'operatorName', title: '操作人', width: 112, minWidth: 112 },
    { key: 'remark', title: '备注', width: 132, expandableText: true, render: v => (v as string) || '—' },
  ]

  // 库存初始化导入：下载模板 → 填数上传 → 后端逐行建容器/落库（POST /import/stock）
  async function handleImportStock(file: File) {
    if (!can(PERMISSIONS.IMPORT_STOCK_EXECUTE)) return
    if (file.size > 5 * 1024 * 1024) {
      toast.error('导入文件不能超过 5 MB')
      return
    }
    setImporting(true)
    setImportResult(null)
    let requestKey: string | undefined
    try {
      requestKey = await stockImportRequestKey(file)
      const result = await importStockApi(file, requestKey)
      setImportResult(result)
      if (result.success === result.totalRows) toast.success(`导入完成：${result.success} 条`)
      else toast.warning(`已完成 ${result.success} 条，可用原文件继续`)
    } catch (e) {
      const progress = requestKey ? await getStockImportStatusApi(requestKey).catch(() => null) : null
      if (progress) {
        setImportResult(progress)
        if (progress.success === progress.totalRows) toast.success(`导入完成：${progress.success} 条`)
        else toast.warning(`已完成 ${progress.success} 条，可用原文件继续`)
      } else {
        const err = e as { message?: string }
        toast.error(err?.message || '导入结果暂不可查，请重新选择原文件')
      }
    } finally {
      setImporting(false)
    }
  }

  const renderInventoryRow = (row: InventoryOverviewItem) => (
    <tr key={row.id} data-selected={drawerItem?.id === row.id && drawerOpen || undefined} className={`border-b border-border/40 transition-colors hover:bg-muted/20 ${drawerItem?.id === row.id && drawerOpen ? 'bg-primary/5' : ''}`}>
      <td className="px-4 py-3"><ProductIdentitySummary product={row} /></td>
      <td className="px-4 py-3 text-muted-foreground [overflow-wrap:anywhere]">{row.warehouseName}</td>
      <td className="px-4 py-3 text-right tabular-nums"><span className="font-medium">{formatQty(row.onHand)}</span></td>
      <td className="px-4 py-3 text-right tabular-nums"><Button variant="link" size="sm" className="h-auto p-0 tabular-nums" aria-label={`查看${row.productName}在${row.warehouseName}的预占明细`} onClick={() => setReservationItem(row)}>{formatQty(row.reserved)}</Button></td>
      <td className="px-4 py-3 text-right tabular-nums"><AvailableBadge available={row.available} onHand={row.onHand} /></td>
      <td className="px-4 py-3 text-right tabular-nums">
        {(row.inTransitQty ?? 0) > 0 ? (
          can(PERMISSIONS.PURCHASE_ORDER_VIEW) && (row.poInTransitQty ?? 0) > 0 ? (
            <Button
              variant="link"
              size="sm"
              className="h-auto p-0 tabular-nums text-primary"
              title={`采购在途 ${formatQty(row.poInTransitQty ?? 0)}，调拨在途 ${formatQty(row.transferInTransitQty ?? 0)}`}
              onClick={() => {
                const path = `/purchase?productId=${row.productId}&productCode=${encodeURIComponent(row.productCode)}&productName=${encodeURIComponent(row.productName)}&warehouseId=${row.warehouseId}&warehouseName=${encodeURIComponent(row.warehouseName)}&range=all`
                if (addTab({ key: path, title: `在途采购·${row.productName}`, path })) navigate(path)
              }}
            >
              +{formatQty(row.inTransitQty ?? 0)}
            </Button>
          ) : (
            <span
              className="tabular-nums text-muted-foreground"
              title={`采购在途 ${formatQty(row.poInTransitQty ?? 0)}，调拨在途 ${formatQty(row.transferInTransitQty ?? 0)}`}
            >
              +{formatQty(row.inTransitQty ?? 0)}
            </span>
          )
        ) : <span className="text-muted-foreground">0</span>}
      </td>
      <td className="px-4 py-3">{row.unit || '—'}</td>
      <td className="px-4 py-3 text-xs text-muted-foreground"><CategoryPathDisplay path={row.categoryPath} /></td>
      <td className="px-4 py-3 text-left text-xs text-muted-foreground"><div className="whitespace-normal [overflow-wrap:anywhere] tabular-nums" title={formatDisplayDateTime(row.updatedAt)}>{formatDisplayDateTime(row.updatedAt)}</div></td>
      <td className="px-4 py-3 text-left">
        <TableActionsMenu primaryVariant="outline" primaryLabel="查看条码" rowLabel={`${row.productName} ${row.warehouseName}`} items={[]}
          onPrimaryClick={() => { setDrawerItem(row); setDrawerOpen(true) }} />
      </td>
    </tr>
  )

  return (
    <div className="desktop-inventory-page space-y-4">
      <PageHeader title="库存管理"
        description={tab === 'logs' ? '出库显示负数，调整保留原符号。库存变化请对照变动前后的数量。' : '查看库存总览与出入库流水。'}
        actions={<>
        <div role="group" aria-label="查看与查询库存" className="flex flex-wrap items-center gap-2">
          <Button variant="outline" onClick={() => downloadExport(
            tab === 'logs' ? '/export/inventory-logs' : '/export/stock',
            tab === 'logs' ? {
              ...(logType ? { type: String(logType) } : {}),
              ...(logProductId ? { productId: String(logProductId) } : {}),
              ...(logWarehouseId ? { warehouseId: String(logWarehouseId) } : {}),
              ...(effectiveLogStartDate ? { startDate: effectiveLogStartDate } : {}),
              ...(effectiveLogEndDate ? { endDate: effectiveLogEndDate } : {}),
            } : {
              ...(keyword ? { keyword } : {}),
              ...(warehouseId ? { warehouseId: String(warehouseId) } : {}),
              ...(categoryId ? { categoryId: String(categoryId) } : {}),
            },
          ).catch(e => toast.error((e as Error).message))}>{tab === 'logs' ? '导出流水 Excel' : '导出当前库存'}</Button>
          <Button variant="outline" onClick={() => tab === 'logs' ? setLogsQueryOpen(true) : setOverviewQueryOpen(true)}>查询</Button>
          {can(PERMISSIONS.STOCKCHECK_VIEW) && <Button variant="outline" asChild><Link to="/stockcheck">查看盘点</Link></Button>}
        </div>
        {(can(PERMISSIONS.IMPORT_STOCK_EXECUTE) || can(PERMISSIONS.STOCK_INIT_APPROVE) || can(PERMISSIONS.INVENTORY_ADJUST)) &&
          <div role="group" aria-label="库存录入操作" className="flex flex-wrap items-center gap-2 sm:border-l sm:border-border sm:pl-2">
            {can(PERMISSIONS.IMPORT_STOCK_EXECUTE) && (
              <Button variant="outline" onClick={() => setImportOpen(true)} disabled={tab !== 'overview'}>导入库存</Button>
            )}
            {(can(PERMISSIONS.IMPORT_STOCK_EXECUTE) || can(PERMISSIONS.STOCK_INIT_APPROVE)) && (
              <Button variant="outline" onClick={() => setStockInitApprovalOpen(true)} disabled={tab !== 'overview'}>期初待确认</Button>
            )}
            {can(PERMISSIONS.INVENTORY_ADJUST) && <Button onClick={() => openOp()}>其他出库申请</Button>}
          </div>}
      </>} />


      {/* 标签切换 */}
      <ContentTabs<Tab>
        variant="underline"
        label="库存管理视图"
        value={tab}
        onValueChange={next => updateParams({ tab: next })}
        rightSlot={(tab === 'logs' || chips.length > 0) ? (
          <>
            {tab === 'logs' && <AppliedDateRange label="流水日期" startDate={effectiveLogStartDate} endDate={effectiveLogEndDate}
              onClear={() => updateParams({ logStartDate: null, logEndDate: null, logRange: 'all', logPage: 1 })} />}
            <QueryChips
              inline
              chips={chips.map(c => ({ key: c.key, text: c.label, onClear: c.onRemove }))}
              onClearAll={clearAll}
            />
          </>
        ) : undefined}
        tabs={[
          {
            value: 'overview',
            label: '库存总览',
            content: (
              <div className="space-y-4">
                {overviewError && <QueryErrorState error={overviewError} title="库存数量读取失败" compact onRetry={() => { if (active && tab === 'overview') void retryOverview() }} />}
                <SummaryStrip items={[
                  { label: '商品 SKU 数', value: skuCount?.toLocaleString() ?? '—' },
                  { label: '在库数量', tone: 'text-primary', value: <InventoryQuantitySummary summary={quantitySummary} field="onHand" label="在库数量" readState={quantityReadState} /> },
                  { label: '已预占', tone: 'text-warning-ink', value: <InventoryQuantitySummary summary={quantitySummary} field="reserved" label="已预占" readState={quantityReadState} /> },
                  { label: '可用库存', tone: 'text-success-ink', value: <>
                    <InventoryQuantitySummary summary={quantitySummary} field="available" label="可用库存" readState={quantityReadState} />
                    {explainNet && <span className="block text-xs font-normal text-muted-foreground">同单位汇总后扣减预占</span>}
                  </> },
                ]} />

                {refreshingOverview && <p role="status" className="text-sm text-muted-foreground">正在刷新库存，明细为上次查询结果。</p>}
                {/* 库存表格 */}
                <div className="desktop-table desktop-inventory-table card-base overflow-hidden">
                  <TableScrollArea showColumnControls className="overflow-x-auto" aria-label="库存总览表格，可横向滚动" tabIndex={0} data-table-scroll>
                    <ResizableTable columns={inventoryColumns} columnStorageKey="inventory-overview-v2" aria-rowcount={list.length + 1}>
                      {showOverviewRows && list.length >= VIRTUAL_TABLE_THRESHOLD ? <VirtualTableBody data={list} columns={inventoryColumns.length} getRowKey={inventoryRowKey} renderRow={renderInventoryRow} /> : <tbody>
                        {!showOverviewRows ? (
                          <tr><td colSpan={inventoryColumns.length} className="py-16 text-center text-sm text-muted-foreground">
                            <span role="status">{quantityReadState === 'failed' ? '本次库存明细未载入' : quantityReadState === 'paused' ? '已暂停读取，联网后将重新获取库存' : '加载中…'}</span>
                          </td></tr>
                        ) : list.length === 0 ? (
                          <tr><td colSpan={inventoryColumns.length} className="py-16 text-center text-sm text-muted-foreground">暂无库存数据</td></tr>
                        ) : (
                          list.map(renderInventoryRow)
                        )}
                      </tbody>}
                    </ResizableTable>
                  </TableScrollArea>
                </div>

                {quantityReadState === 'ready' && overview && (overview.truncated || list.length !== overviewTotal)
                  ? <div className="px-1 py-3 text-xs text-warning-ink" role="status">已读取 {list.length.toLocaleString()} / 匹配 {overviewTotal.toLocaleString()} 条；请缩小筛选范围后核对完整数量。</div>
                  : quantityReadState === 'ready' && <ListSummary total={overviewTotal} unit="条" />}

                <ContainerDrawer open={drawerOpen} onClose={() => setDrawerOpen(false)} item={drawerItem} />
                <ReservationDetailsDialog open={reservationItem != null} onClose={() => setReservationItem(null)} item={reservationItem} />
              </div>
            ),
          },
          {
            value: 'logs',
            label: '出入库记录',
            content: (
              <div className="space-y-4">
                {logReadState === 'failed' ? <QueryErrorState error={logError} title="库存流水读取失败" compact onRetry={() => { if (active && tab === 'logs') void retryLogs() }} />
                  : logReadState === 'paused' ? <div className="px-1 py-3 text-sm text-muted-foreground" role="status">网络已暂停，联网后继续读取流水。</div>
                    : <DataTable fluid columnStorageKey="inventory-logs" virtualized columns={logCols} data={logReadState === 'ready' ? logs?.list ?? [] : []} loading={logReadState === 'loading'} emptyText="暂无流水" rowKey="id" scrollLabel="出入库记录表格" />}

                {logReadState === 'ready' && (logs?.truncated || logs?.list.length !== logsTotal
                  ? <div className="px-1 py-3 text-xs text-warning-ink" role="status">流水未取齐：显示前 {logs?.list.length.toLocaleString()} 条 / 匹配 {logsTotal.toLocaleString()} 条，请缩小筛选范围。</div>
                  : <ListSummary total={logsTotal} unit="条" />)}
              </div>
            ),
          },
        ]}
      />

      {recovery?.blocked && <div className="rounded-md border border-warning/30 bg-warning/10 p-3 text-sm text-warning-ink space-y-2" role="status">
        <p>{recovery.error || recovery.message || '上次出库结果待确认，请先核对；暂勿另发出库。'}</p>
        {recovery.record && <p className="text-xs text-muted-foreground tabular-nums">{recovery.record.display?.productName || `商品 #${recovery.record.body.productId}`} · {recovery.record.display?.warehouseName || `仓库 #${recovery.record.body.warehouseId}`} · 数量 {formatQty(recovery.record.body.quantity)}{recovery.record.body.remark ? ` · ${recovery.record.body.remark}` : ''}</p>}
        <div className="flex gap-2">
          <Button size="sm" variant="outline" loading={recovery.busy} disabled={recovery.busy} onClick={() => { void recovery.query().then(r => { if (r?.status === 'success') setOpOpen(false) }).catch(e => toast.error(e.message)) }}>{recovery.busy ? '查询中…' : '查询上次结果'}</Button>
          {can(PERMISSIONS.INVENTORY_ADJUST) && recovery.record?.phase === 'pending' && <Button size="sm" variant="outline" loading={recovery.busy} disabled={recovery.busy || !!recovery.error} onClick={() => { if (!can(PERMISSIONS.INVENTORY_ADJUST)) return; void recovery.retry().then(r => { if (r?.status === 'success') setOpOpen(false) }).catch(e => toast.error(e.message)) }}>{recovery.busy ? '重试中…' : '按原内容重试'}</Button>}
        </div>
      </div>}

      {/* 其他出库申请弹窗（ERP 仅提交申请，不直接扣减容器；实物由 PDA 扫码来源箱扣减） */}
      <Dialog open={opOpen} onOpenChange={v => { if (!v && !isPending) setOpOpen(false) }}>
        <DialogContent className="fc-form-dialog sm:max-w-2xl">
          <DialogHeader description="提交后不直接改动现货库存，需由仓库在 PDA「其他报废出库」扫描实际来源箱码后落账。"><DialogTitle>新建其他出库申请</DialogTitle></DialogHeader>
          <form onSubmit={handleOp} className="flex min-h-0 flex-1 flex-col">
            <div className="fc-form-dialog-body space-y-4">
              <div className="space-y-2"><Label htmlFor={`${outboundQuantityId}-product`}>商品 *</Label><PickerField id={`${outboundQuantityId}-product`} value={form.productName} placeholder="点击选择商品…" onOpen={() => setProductFinderOpen(true)} disabled={opFrozen} /></div>
              <div className="space-y-2">
                <Label htmlFor={`${outboundQuantityId}-warehouse`}>仓库 *</Label>
                <WarehouseSelect
                  id={`${outboundQuantityId}-warehouse`}
                  value={form.warehouseId ? +form.warehouseId : null}
                  onChange={(id, name) => { if (!opFrozen) setForm(f => ({ ...f, warehouseId: id ? String(id) : '', warehouseName: name })) }}
                  placeholder="选择仓库"
                  disabled={opFrozen}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor={`${outboundQuantityId}-reason`}>出库原因</Label>
                <select
                  id={`${outboundQuantityId}-reason`}
                  value={reasonType}
                  disabled={opFrozen}
                  onChange={(e) => setReasonType(e.target.value as StockOutboundReasonType)}
                  className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
                >
                  <option value="other">其他出库</option>
                  <option value="sample">样品领用</option>
                  <option value="internal_use">内部领用</option>
                  <option value="damage">损耗核销</option>
                </select>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label htmlFor={outboundQuantityId}>数量 <span aria-hidden="true" className="text-destructive-ink">*</span></Label>
                  {/* 在此保留用户输入，由字段错误和提交处理使用同一份数量校验。 */}
                  <Input id={outboundQuantityId} required type="number" step={qtyStep(outboundAllowsDecimal)} min="0"
                    value={form.quantity} disabled={opFrozen} aria-invalid={!!outboundQuantityError}
                    aria-describedby={`${outboundQuantityId}-hint`}
                    onChange={e => {
                      if (opFrozen) return
                      setOutboundQuantityBadInput(e.target.validity.badInput)
                      setF('quantity', e.target.value)
                    }} />
                  <div id={`${outboundQuantityId}-hint`} role="status" className="space-y-1 text-xs">
                    <p className="text-muted-foreground">{outboundAllowsDecimal ? '请输入大于 0 的数量，最多两位小数。' : '请输入大于 0 的整数。'}</p>
                    {outboundQuantityError && <p className="text-destructive-ink">{outboundQuantityError}</p>}
                  </div>
                </div>
                <div className="space-y-2"><Label htmlFor={`${outboundQuantityId}-unit-price`}>单价</Label><Input id={`${outboundQuantityId}-unit-price`} type="number" step="0.01" min="0" value={form.unitPrice} onChange={e => setF('unitPrice', e.target.value)} disabled={opFrozen} placeholder="选填" /></div>
              </div>
              <div className="space-y-2"><Label htmlFor={`${outboundQuantityId}-remark`}>备注</Label><Input id={`${outboundQuantityId}-remark`} value={form.remark} onChange={e => setF('remark', e.target.value)} disabled={opFrozen} placeholder="选填" /></div>
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setOpOpen(false)} disabled={isPending}>取消</Button>
              {can(PERMISSIONS.INVENTORY_ADJUST) && <Button type="submit" loading={isPending} disabled={outboundDisabled}>{isPending ? '提交中…' : '提交至 PDA 执行'}</Button>}
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* 库存导入弹窗：下载模板 → 填数上传 → 后端逐行建容器 */}
      <Dialog open={importOpen} onOpenChange={v => { if (!v && importing) return; setImportOpen(v); if (!v) setImportResult(null) }}>
        <DialogContent className="fc-form-dialog max-w-3xl">
          <DialogHeader description={<>{<>请先下载模板，按照格式填写后上传。模板用于初始化各仓库的商品期初库存。</>}</>}><DialogTitle>批量导入库存</DialogTitle></DialogHeader>
          <div className="fc-form-dialog-body space-y-4">
            <div className="space-y-4 py-2">

              <ImportSteps template={
                <div className="flex gap-2">
                <Button variant="outline" size="sm" onClick={() => downloadExport('/import/stock/template').catch(e => toast.error((e as Error).message))}>下载导入模板</Button>
              </div>
              } upload={
                <div className="space-y-1">
                <Label htmlFor={`${outboundQuantityId}-import-file`}>选择文件（.xlsx）</Label>
                <input id={`${outboundQuantityId}-import-file`} ref={importFileRef} type="file" accept=".xlsx,.xls" className="hidden"
                  onChange={e => { const f = e.target.files?.[0]; if (f) void handleImportStock(f); e.target.value = '' }} />
                {can(PERMISSIONS.IMPORT_STOCK_EXECUTE) && <Button variant="outline" className="w-full" loading={importing} onClick={() => importFileRef.current?.click()} disabled={importing}>
                  {importing ? '导入中…' : '选择文件并上传'}
                </Button>}
              </div>
              } />
              {importResult && (
                <div role="status" className="rounded-lg border p-3 text-sm space-y-1 tabular-nums">
                  <p className="font-medium">批次 IMP{importResult.batchId}，已完成 {importResult.success}/{importResult.totalRows} 条</p>
                  {importResult.success < importResult.totalRows && <p>重新选择原文件将继续处理未完成的行。</p>}
                  {importResult.errors.length > 0 && (
                    <div className="max-h-64 overflow-y-auto text-destructive-ink text-sm leading-6 space-y-0.5">
                      {importResult.errors.slice(0, 20).map((err, i) => <p key={i}>{err}</p>)}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => { setImportOpen(false); setImportResult(null) }} disabled={importing}>关闭</Button>
            {can(PERMISSIONS.IMPORT_STOCK_EXECUTE) && (
              <Button type="button" onClick={() => importFileRef.current?.click()} disabled={importing}>
                {importing ? '导入中…' : importResult ? '重新选择文件' : '选择文件并上传'}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ProductFinder open={productFinderOpen} warehouseId={form.warehouseId ? +form.warehouseId : null}
        onConfirm={p => { if (!opFrozen) setForm(f => ({ ...f, productId: String(p.id), productName: p.name })); setProductFinderOpen(false) }}
        onClose={() => setProductFinderOpen(false)} />

      <InventoryOverviewQueryDialog
        open={overviewQueryOpen}
        canSelectCategory={active && tab === 'overview' && canViewCategory}
        initial={initialOverviewQuery}
        onClose={() => setOverviewQueryOpen(false)}
        onApply={applyOverviewQuery}
      />
      <InventoryLogsQueryDialog
        open={logsQueryOpen}
        initial={initialLogsQuery}
        resetValues={{ startDate: defaultLogRange.start, endDate: defaultLogRange.end }}
        onClose={() => setLogsQueryOpen(false)}
        onApply={applyLogsQuery}
      />
      <StockInitApprovalDialog open={stockInitApprovalOpen} onClose={() => setStockInitApprovalOpen(false)} />
    </div>
  )
}
