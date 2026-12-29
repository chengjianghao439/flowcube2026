import { AppliedDateRange } from '@/components/shared/AppliedDateRange'
import { OrderStatusFilter } from '@/components/shared/OrderStatusFilter'
import { TRANSFER_STATUS_OPTIONS } from './constants'
import { useWorkspaceSearchParams } from '@/hooks/useWorkspaceSearchParams'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS, type PermissionCode } from '@/lib/permission-codes'
import { useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { QueryChips } from '@/components/shared/QueryChips'
import PageHeader from '@/components/shared/PageHeader'
import DataTable from '@/components/shared/DataTable'
import ListSummary from '@/components/shared/ListSummary'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import { AppDialog } from '@/components/shared/AppDialog'
import { LimitedTextarea } from '@/components/shared/LimitedTextarea'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import TableActionsMenu from '@/components/shared/TableActionsMenu'
import { getTransferListApi, confirmTransferApi, cancelTransferApi, forceCloseTransferApi, approveTransferDiscrepancyApi, rejectTransferDiscrepancyApi } from '@/api/transfer'
import { downloadExport } from '@/lib/exportDownload'
import { formatDisplayDateTime, defaultRangeYmds } from '@/lib/dateTime'
import { readStringParam, upsertSearchParams } from '@/lib/urlSearchParams'
import { toast } from '@/lib/toast'
import { useWorkspaceStore } from '@/store/workspaceStore'
import TransferQueryDialog, { type TransferQueryValues } from './TransferQueryDialog'
import type { TransferOrder } from '@/api/transfer'
import type { TableColumn } from '@/types'

/** 默认筛选的天数窗口（最近一周，含今天），口径与销售/采购/收货一致 */
const DEFAULT_RANGE_DAYS = 7

const QUICK_STATUSES = [
  { value: '', label: '全部调拨单' },
  ...TRANSFER_STATUS_OPTIONS,
]

export default function TransferPage() {
  // 2026-09-17 验收修复（G-10）：新建调拨按钮按权限渲染
  const { can } = usePermission()
  const permission = useRef(can)
  permission.current = can
  const qc = useQueryClient()
  const navigate = useNavigate()
  const { addTab } = useWorkspaceStore()
  const [searchParams, setSearchParams] = useWorkspaceSearchParams()

  const [queryOpen, setQueryOpen] = useState(false)
  const [confirmState, setConfirmState] = useState<{ open: boolean; id: number | null; title: string; description: string; onConfirm: () => void }>({ open: false, id: null, title: '', description: '', onConfirm: () => {} })
  const openConfirm = (id: number, title: string, description: string, onConfirm: () => void) => setConfirmState({ open: true, id, title, description, onConfirm })
  const closeConfirm = () => setConfirmState(s => ({ ...s, open: false }))
  const [pendingId, setPendingId] = useState<number | null>(null)
  // 在途异常了结：必须填写原因，走独立的小弹窗（ConfirmDialog 在桌面端会切到系统原生消息框，
  // 无法嵌入文本输入框，这里不能复用它）
  const [forceCloseState, setForceCloseState] = useState<{ open: boolean; id: number | null }>({ open: false, id: null })
  const [forceCloseReason, setForceCloseReason] = useState('')
  const forceCloseReasonId = useId()
  const [rejectDiscState, setRejectDiscState] = useState<{ open: boolean; id: number | null }>({ open: false, id: null })
  const [rejectDiscReason, setRejectDiscReason] = useState('')
  const rejectDiscReasonId = useId()

  // ── 当前生效的筛选（全部存于 URL 参数，刷新/分享可保留） ──
  const keyword       = readStringParam(searchParams, 'keyword')
  const remark        = readStringParam(searchParams, 'remark')
  const operatorId    = Number(searchParams.get('operatorId') || '') || null
  const operatorName  = readStringParam(searchParams, 'operatorName')
  const statusFilter  = readStringParam(searchParams, 'status')
  const productId     = Number(searchParams.get('productId') || '') || null
  const productCode   = readStringParam(searchParams, 'productCode')
  const productName   = readStringParam(searchParams, 'productName')
  const warehouseId   = Number(searchParams.get('warehouseId') || '') || null
  const warehouseName = readStringParam(searchParams, 'warehouseName')
  const startDate     = readStringParam(searchParams, 'startDate')
  const endDate       = readStringParam(searchParams, 'endDate')

  // 默认窗口在「构造查询参数处」兜底（与销售/采购/收货同一写法）：不依赖那个只跑一次的 effect，
  // 因此首次打开与从菜单切回已挂载页签的范围一致。range=all 是「清空」写下的显式意图（看全部）。
  const rangeAll = searchParams.get('range') === 'all'
  const defaultRange = useMemo(() => defaultRangeYmds(DEFAULT_RANGE_DAYS), [])
  const effectiveStartDate = startDate || (rangeAll ? '' : defaultRange.start)
  const effectiveEndDate = endDate || (rangeAll ? '' : defaultRange.end)

  const PAGE_SIZE = 20
  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['transfer', { keyword, remark, operatorId, statusFilter, productId, warehouseId, effectiveStartDate, effectiveEndDate }],
    queryFn: () => getTransferListApi({
      page: 1,
      pageSize: PAGE_SIZE,
      keyword,
      remark: remark || undefined,
      operatorId: operatorId || undefined,
      status: statusFilter || undefined,
      productId: productId || undefined,
      warehouseId: warehouseId || undefined,
      startDate: effectiveStartDate || undefined,
      endDate: effectiveEndDate || undefined,
    }).then(r => r!),
  })
  const total = data?.pagination?.total ?? 0
  // 旧回调与重试恢复都须核对当前列表中的原行及该动作允许的状态。
  const currentRowsRef = useRef<TransferOrder[]>([])
  currentRowsRef.current = !isError && !isLoading ? data?.list ?? [] : []
  const canActOnTransfer = (id: number | null, statuses: TransferOrder['status'][]) => currentRowsRef.current.some(row => row.id === id && statuses.includes(row.status))

  const mut = (fn: () => Promise<unknown>, id: number, statuses: TransferOrder['status'][], required: PermissionCode) => {
    if (!permission.current(required) || !canActOnTransfer(id, statuses)) return
    if (id) setPendingId(id)
    fn()
      .then(() => qc.invalidateQueries({ queryKey: ['transfer'] }))
      .catch(() => { /* 失败已由全局拦截器弹 toast */ })
      .finally(() => { if (id) setPendingId(null) })
  }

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
    addTab({ key: '/transfer/new', title: '新建调拨单', path: '/transfer/new' })
    navigate('/transfer/new')
  }
  function goToDetail(order: TransferOrder) {
    const key = `/transfer/${order.id}`
    addTab({ key, title: order.orderNo, path: key })
    navigate(key)
  }

  // 导出参数（与列表当前筛选保持一致）
  const exportParams = {
    ...(keyword ? { keyword } : {}),
    ...(remark ? { remark } : {}),
    ...(operatorId ? { operatorId: String(operatorId) } : {}),
    ...(statusFilter ? { status: statusFilter } : {}),
    ...(productId ? { productId: String(productId) } : {}),
    ...(warehouseId ? { warehouseId: String(warehouseId) } : {}),
    ...(effectiveStartDate ? { startDate: effectiveStartDate } : {}),
    ...(effectiveEndDate ? { endDate: effectiveEndDate } : {}),
  }

  // 查询弹窗初始值：日期用「当前实际生效」的范围（含默认窗口），用户打开就能看见
  const initialQuery = useMemo<TransferQueryValues>(() => ({
    keyword, remark, operatorId, operatorName, status: statusFilter,
    productId, productCode, productName,
    warehouseId, warehouseName,
    startDate: effectiveStartDate, endDate: effectiveEndDate,
  }), [keyword, remark, operatorId, operatorName, statusFilter, productId, productCode, productName, warehouseId, warehouseName, effectiveStartDate, effectiveEndDate])

  function applyQuery(v: TransferQueryValues) {
    updateParams({
      keyword: v.keyword || null,
      remark: v.remark || null,
      operatorId: v.operatorId || null,
      operatorName: v.operatorName || null,
      status: v.status || null,
      productId: v.productId || null,
      productCode: v.productCode || null,
      productName: v.productName || null,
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
    statusFilter && !QUICK_STATUSES.some(option => option.value === statusFilter) && { key: 'status', label: `状态：${statusFilter}`, onRemove: () => updateParams({ status: null, page: 1 }) },
    warehouseId && { key: 'warehouse', label: `仓库：${warehouseName || warehouseId}`, onRemove: () => updateParams({ warehouseId: null, warehouseName: null, page: 1 }) },
    productId && { key: 'product', label: `商品：${productName || productId}`, onRemove: () => updateParams({ productId: null, productCode: null, productName: null, page: 1 }) },
  ].filter(Boolean) as { key: string; label: string; onRemove: () => void }[]

  const columns: TableColumn<TransferOrder>[] = [
    { key: 'orderNo', title: '调拨单号', width: 170, render: (v) => <span className="text-doc-code">{String(v)}</span> },
    { key: 'fromWarehouseName', title: '调出仓库', width: 130 },
    { key: 'toWarehouseName', title: '调入仓库', width: 130 },
    { key: 'status', title: '状态', width: 120, render: (v, row) => {
      const r = row as TransferOrder
      const status = v as number
      const tone = status === 4 ? 'success' : status === 5 ? 'danger' : status === 1 ? 'draft' : 'active'
      return (
        <div className="flex flex-wrap items-center gap-1">
          <SoftStatusLabel label={r.statusName} tone={tone} />
          {status === 3 && r.discrepancyStatus === 1 && <SoftStatusLabel label="待差异审批" tone="warning" />}
          {status === 3 && r.discrepancyStatus === 2 && <SoftStatusLabel label="待PDA核销" tone="danger" />}
        </div>
      )
    } },
    { key: 'operatorName', title: '经办人', width: 112, minWidth: 112 },
    { key: 'createdAt', title: '创建时间', width: 160, render: (v) => <span className="tabular-nums">{formatDisplayDateTime(v)}</span> },
    {
      key: 'remark', title: '备注', expandableText: true, width: 200,
      render: (v) => v
        ? <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere] text-xs text-muted-foreground" title={String(v)}>{String(v)}</span>
        : <span className="text-xs text-muted-foreground">—</span>
    },
    { key: 'id', title: '操作', width: 120, render: (_, row) => {
      const r = row as TransferOrder
      return (
        <TableActionsMenu menuHeading={r.orderNo}
          primaryLabel="详情"
          primaryVariant="outline"
          onPrimaryClick={() => goToDetail(r)}
          items={[
            ...(can(PERMISSIONS.TRANSFER_ORDER_CONFIRM) && r.status === 1 ? [{
              label: pendingId === r.id ? '处理中…' : '确认派发',
              onClick: () => mut(() => confirmTransferApi(r.id), r.id, [1], PERMISSIONS.TRANSFER_ORDER_CONFIRM),
              disabled: pendingId === r.id,
            }] : []),
            ...(can(PERMISSIONS.TRANSFER_ORDER_CANCEL) && (r.status === 1 || r.status === 2) ? [{
              label: pendingId === r.id ? '处理中…' : '取消',
              onClick: () => openConfirm(r.id, '取消调拨', '确认取消此调拨单？', () => mut(() => cancelTransferApi(r.id), r.id, [1, 2], PERMISSIONS.TRANSFER_ORDER_CANCEL)),
              disabled: pendingId === r.id,
              destructive: true,
              separatorBefore: true,
              afterMenuClose: true,
            }] : []),
            ...(can(PERMISSIONS.TRANSFER_ORDER_FORCE_CLOSE) && r.status === 3 && r.discrepancyStatus === 1 ? [{
              label: pendingId === r.id ? '处理中…' : '批准到货差异',
              onClick: () => openConfirm(
                r.id,
                '批准到货差异损耗',
                '确认批准调入仓 PDA 提交的到货差异？批准后本操作不直接改动库存，需由调入仓 PDA 确认执行损耗核销。',
                () => mut(() => approveTransferDiscrepancyApi(r.id), r.id, [3], PERMISSIONS.TRANSFER_ORDER_FORCE_CLOSE),
              ),
              disabled: pendingId === r.id,
              separatorBefore: true,
              afterMenuClose: true,
            }, {
              label: '驳回到货差异',
              onClick: () => { setRejectDiscReason(''); setRejectDiscState({ open: true, id: r.id }) },
              disabled: pendingId === r.id,
              destructive: true,
              afterMenuClose: true,
            }] : []),
            ...(can(PERMISSIONS.TRANSFER_ORDER_FORCE_CLOSE) && r.status === 3 && !r.discrepancyStatus ? [{
              label: '短发结案',
              onClick: () => { setForceCloseReason(''); setForceCloseState({ open: true, id: r.id }) },
              disabled: pendingId === r.id,
              destructive: true,
              separatorBefore: true,
              afterMenuClose: true,
            }] : []),
          ]}
        />
      )
    } },
  ]

  return (
    <div className="space-y-4">
      <PageHeader title="库存调拨"
        description={!isError && !isLoading && data?.truncated ? <span role="status">已读取 {data.list.length.toLocaleString()} / 总匹配 {total.toLocaleString()} 单，请缩小查询范围。</span> : '核对调拨明细、在途与收发进度。'}  actions={
        <>
          <Button variant="outline"
            onClick={() => downloadExport('/export/transfer', exportParams).catch(e => toast.error((e as Error).message))}>
            导出 Excel
          </Button>
          <Button variant="outline" onClick={() => setQueryOpen(true)}>查询</Button>
          {can(PERMISSIONS.TRANSFER_ORDER_CREATE) && <Button onClick={goToNew}>新建调拨单</Button>}
        </>
      } />

      <div className="fc-filter-bar">
        <div className="sample-status-strip">
          <OrderStatusFilter label="调拨状态分类" value={statusFilter} options={QUICK_STATUSES}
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

      {isError ? <QueryErrorState error={error} title="调拨列表读取失败" onRetry={() => void refetch()} />
        : <DataTable fluid virtualized scrollLabel="调拨单表格" columnStorageKey="transfer:v1" preserveFocus retainFocusedRow={confirmState.open || forceCloseState.open} columns={columns} data={data?.list || []} loading={isLoading} onRowDoubleClick={goToDetail} />}

      {!isError && !isLoading && data && !data.truncated && <ListSummary total={total} unit="单" />}

      <ConfirmDialog
        open={confirmState.open && (
          confirmState.title.includes('取消')
            ? (can(PERMISSIONS.TRANSFER_ORDER_CANCEL) && canActOnTransfer(confirmState.id, [1, 2]))
            : (can(PERMISSIONS.TRANSFER_ORDER_FORCE_CLOSE) && canActOnTransfer(confirmState.id, [3]))
        )}
        title={confirmState.title}
        description={confirmState.description}
        variant={confirmState.title.includes('取消') ? 'destructive' : 'default'}
        confirmText={confirmState.title.includes('取消') ? '确认取消' : '确认'}
        onConfirm={() => {
          const valid = confirmState.title.includes('取消')
            ? canActOnTransfer(confirmState.id, [1, 2])
            : canActOnTransfer(confirmState.id, [3])
          if (!valid) return
          closeConfirm()
          confirmState.onConfirm()
        }}
        onCancel={closeConfirm}
      />

      <AppDialog formDialog descriptionInHeader description="仅用于已发出货物全部入库、仅剩余未发出计划的短发结案（不改动任何在途库存条码）。若仍有在途库存条码未入库，请由调入仓 PDA 登记到货差异，经 ERP 审批后再由 PDA 执行损耗核销。"
        open={can(PERMISSIONS.TRANSFER_ORDER_FORCE_CLOSE) && forceCloseState.open && canActOnTransfer(forceCloseState.id, [3])}
        onOpenChange={(v) => { if (!v && pendingId !== forceCloseState.id) setForceCloseState({ open: false, id: null }) }}
        dialogId="transfer-force-close-dialog"
        resizable={false}
        defaultWidth={600}
        defaultHeight={400}
        minWidth={380}
        minHeight={280}
        title="在途短发结案"
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setForceCloseState({ open: false, id: null })} disabled={pendingId === forceCloseState.id}>
              取消
            </Button>
            <Button
              variant="destructive"
              disabled={pendingId === forceCloseState.id || !forceCloseReason.trim()}
              onClick={() => {
                if (!forceCloseState.id || !canActOnTransfer(forceCloseState.id, [3])) return
                mut(() => forceCloseTransferApi(forceCloseState.id!, forceCloseReason.trim()), forceCloseState.id, [3], PERMISSIONS.TRANSFER_ORDER_FORCE_CLOSE)
                setForceCloseState({ open: false, id: null })
              }}
            >
              {pendingId === forceCloseState.id ? '处理中…' : '确认短发结案'}
            </Button>
          </div>
        }
      >
        <div className="space-y-1.5 text-sm leading-6">
          <Label htmlFor={forceCloseReasonId}>结案原因 *</Label>
          <LimitedTextarea
            id={forceCloseReasonId}
            maxLength={200}
            placeholder="请填写短发结案原因（必填，会记入操作记录）"
            value={forceCloseReason}
            onChange={(e) => setForceCloseReason(e.target.value)}
          />
        </div>
      </AppDialog>

      <AppDialog formDialog descriptionInHeader description="驳回后调拨单恢复正常在途状态，调入仓 PDA 可继续找货扫码入库或重新登记差异。"
        open={can(PERMISSIONS.TRANSFER_ORDER_FORCE_CLOSE) && rejectDiscState.open && canActOnTransfer(rejectDiscState.id, [3])}
        onOpenChange={(v) => { if (!v && pendingId !== rejectDiscState.id) setRejectDiscState({ open: false, id: null }) }}
        dialogId="transfer-reject-discrepancy-dialog"
        resizable={false}
        defaultWidth={560}
        defaultHeight={360}
        minWidth={380}
        minHeight={260}
        title="驳回到货差异"
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setRejectDiscState({ open: false, id: null })} disabled={pendingId === rejectDiscState.id}>
              取消
            </Button>
            <Button
              variant="destructive"
              disabled={pendingId === rejectDiscState.id || !rejectDiscReason.trim()}
              onClick={() => {
                if (!rejectDiscState.id || !canActOnTransfer(rejectDiscState.id, [3])) return
                mut(() => rejectTransferDiscrepancyApi(rejectDiscState.id!, rejectDiscReason.trim()), rejectDiscState.id, [3], PERMISSIONS.TRANSFER_ORDER_FORCE_CLOSE)
                setRejectDiscState({ open: false, id: null })
              }}
            >
              {pendingId === rejectDiscState.id ? '处理中…' : '确认驳回'}
            </Button>
          </div>
        }
      >
        <div className="space-y-1.5 text-sm leading-6">
          <Label htmlFor={rejectDiscReasonId}>驳回原因 *</Label>
          <LimitedTextarea
            id={rejectDiscReasonId}
            maxLength={300}
            placeholder="请填写驳回原因（例如：货车晚点，请继续核实找货）"
            value={rejectDiscReason}
            onChange={(e) => setRejectDiscReason(e.target.value)}
          />
        </div>
      </AppDialog>

      <TransferQueryDialog
        open={queryOpen}
        initial={initialQuery}
        resetValues={{ startDate: defaultRange.start, endDate: defaultRange.end }}
        onClose={() => setQueryOpen(false)}
        onApply={applyQuery}
      />
    </div>
  )
}
