import { useVisibleQuery } from '@/hooks/useVisibleQuery'
import { money } from '@/lib/format'
import { ContentTabs } from '@/components/shared/ContentTabs'
import KeepAliveSection from '@/components/shared/KeepAliveSection'
import { useActiveWorkspaceTab } from '@/hooks/useActiveWorkspaceTab'
import { useMemo, useState, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import PageHeader from '@/components/shared/PageHeader'
import DataTable from '@/components/shared/DataTable'
import TableActionsMenu, { type TableActionItem } from '@/components/shared/TableActionsMenu'
import { Button } from '@/components/ui/button'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { downloadExport } from '@/lib/exportDownload'
import { formatDisplayDateTime, formatDisplayDate, todayYmd } from '@/lib/dateTime'
import { toast } from '@/lib/toast'
import { useWorkspaceStore } from '@/store/workspaceStore'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { AppliedDateRange } from '@/components/shared/AppliedDateRange'
import { EmptyState } from '@/components/shared/EmptyState'
import { ApiClientError } from '@/api/client'
import { getReconciliationApi, type ReconciliationRecord } from '@/api/reports'
import { ReceiptPanel, type ReceiptPanelHandle } from '@/components/shared/ReceiptPanel'
import { StatementPanel, type StatementPanelHandle } from '@/components/shared/StatementPanel'
import { PaymentQueryDialog, PaymentQueryBar } from '@/components/shared/PaymentQueryDialog'
import { EMPTY_PAYMENT_QUERY, type PaymentQueryValues } from '@/components/shared/paymentQuery'
import { SETTLEMENT_TYPE } from '@/generated/status'
import { PERMISSIONS } from '@/lib/permission-codes'
import { usePermission } from '@/hooks/usePermission'
import { resolveRoutePermission } from '@/router/routeDefinitions'
import { SettlementConfirmDialog } from '@/components/shared/payments/SettlementConfirmDialog'
import type { TableColumn } from '@/types'

type StatementType = 1 | 2

/** 对账页只管月结往来方；现结走账款页，两边合起来才是全量 */
const MONTHLY_SCOPE = String(SETTLEMENT_TYPE.MONTHLY)

/**
 * 月结供应商对账与月结客户对账读同一张 `payment_records`、走同一个接口，页面结构完全一致，
 * 差异只有文案和跳转目标。因此只写一份实现，由 reconciliation-payable.tsx /
 * reconciliation-receivable.tsx 传 type 渲染成两个独立页面。
 */
const COPY = {
  1: {
    title: '月结供应商对账',
    description: '月结供应商的应付账单：按账期核对、登记付款、导出 Excel。现结供应商见「现结供应商账款」。',
    party: '供应商',
    paidCol: '已付',
    payPath: '/payments/payable',
    payTitle: '现结供应商账款',
    statusOptions: [['1', '未付'], ['2', '部分付'], ['3', '已付清']] as const,
  },
  2: {
    title: '月结客户对账',
    description: '月结客户的应收账单：按账期核对、登记收款、导出 Excel。现结客户见「现结客户账款」。',
    party: '客户',
    paidCol: '已收',
    payPath: '/payments/receivable',
    payTitle: '现结客户账款',
    statusOptions: [['1', '未收'], ['2', '部分收'], ['3', '已收清']] as const,
  },
} as const

function isOverdue(record: ReconciliationRecord) {
  if (!record.dueDate) return false
  if (record.status === 3) return false
  // 统一口径：到期日 < 北京今天才算逾期（当天到期不算）。此前用
  // new Date().toISOString().slice(0,10) 是 UTC 今天，北京凌晨 0-8 点会偏一天；
  // dueDate 是后端 ISO 字符串，formatDisplayDate 转成北京 YYYY-MM-DD 再与今天比较。
  return formatDisplayDate(record.dueDate) < todayYmd()
}

export default function ReconciliationView({ type }: { type: StatementType }) {
  const navigate = useNavigate()
  const addTab = useWorkspaceStore(s => s.addTab)
  const copy = COPY[type]
  // 第一期：对账明细 + 收款核销。第二期会把「对账明细」换成汇总对账单。
  const active = useActiveWorkspaceTab()
  const { can } = usePermission()
  const canViewPayments = can(PERMISSIONS.PAYMENT_VIEW)
  const canExecutePayments = can(PERMISSIONS.PAYMENT_EXECUTE)
  const canConfirmPayments = canViewPayments && can(PERMISSIONS.PAYMENT_CONFIRM)
  const [confirmRecord, setConfirmRecord] = useState<ReconciliationRecord | null>(null)
  const [tab, setTab] = useState<'statements' | 'receipts' | 'records'>('statements')
  // 保留用户请求的子页偏好；查看权暂不可用时只切换有效视图，不改筛选与草稿。
  const effectiveTab = canViewPayments ? tab : 'records'
  // 查询条件统一收在弹窗里；不设默认日期，进来即全量（可在查询弹窗里自行按日期筛）
  const [query, setQuery] = useState<PaymentQueryValues>(EMPTY_PAYMENT_QUERY)
  const [page, setPage] = useState(1)
  const pageSize = 50
  const applyQuery = (next: PaymentQueryValues | ((prev: PaymentQueryValues) => PaymentQueryValues)) => {
    setPage(1)
    setQuery(next)
  }
  const [queryOpen, setQueryOpen] = useState(false)
  // 汇总对账 / 核销 tab 的动作按钮挪到本页 PageHeader（与「全部账款」tab 对齐），通过 ref 驱动面板
  const statementRef = useRef<StatementPanelHandle>(null)
  const receiptRef = useRef<ReceiptPanelHandle>(null)
  const [filterSlot, setFilterSlot] = useState<HTMLDivElement | null>(null)
  const queryLabels = {
    docLabel: '关联单号',
    partyLabel: copy.party,
    statusText: (v: string) => (copy.statusOptions.find(([val]) => val === v)?.[1] ?? v),
    dateLabel: '创建日期',
    amountLabel: '账款金额',
  }
  const exportParams = {
    type: String(type),
    settlementTypes: MONTHLY_SCOPE,
    ...(query.docNo ? { orderNo: query.docNo } : {}),
    ...(query.partyName ? { partyName: query.partyName } : {}),
    ...(query.status ? { status: query.status } : {}),
    ...(query.startDate ? { startDate: query.startDate } : {}),
    ...(query.endDate ? { endDate: query.endDate } : {}),
    ...(query.minAmount ? { minAmount: query.minAmount } : {}),
    ...(query.maxAmount ? { maxAmount: query.maxAmount } : {}),
    ...(query.dueStart ? { dueStart: query.dueStart } : {}),
    ...(query.dueEnd ? { dueEnd: query.dueEnd } : {}),
  }

  const reconciliationQ = useVisibleQuery({
    queryKey: ['reconciliation', type, query, page, pageSize],
    queryFn: () => getReconciliationApi({ ...exportParams, page, pageSize }),
    enabled: active && effectiveTab === 'records',
  })

  const { data, isLoading, isFetching, isError, error, refetch } = reconciliationQ
  const totalRecords = data?.pagination?.total ?? data?.list?.length ?? 0
  const totalPages = Math.max(1, Math.ceil(totalRecords / pageSize))
  const hasDateRange = Boolean(query.startDate || query.endDate)
  const hasFilters = Object.values(query).some(Boolean)
  const clearDates = () => applyQuery(current => ({ ...current, startDate: '', endDate: '' }))
  // 必须 useMemo：`data?.list ?? []` 每次渲染都是新数组引用，下面 displayRows 的排序
  // 会因此每次重跑（列表页动辄几百行）
  const rows = useMemo(() => data?.list ?? [], [data])
  const displayRows = useMemo(() => {
    const sortedRows = [...rows].sort((a, b) => {
      const overdueDelta = Number(isOverdue(b)) - Number(isOverdue(a))
      if (overdueDelta !== 0) return overdueDelta

      const unsettledDelta = Number(a.status === 3) - Number(b.status === 3)
      if (unsettledDelta !== 0) return unsettledDelta

      const dueA = a.dueDate || '9999-12-31'
      const dueB = b.dueDate || '9999-12-31'
      if (dueA !== dueB) return dueA.localeCompare(dueB)

      return String(b.createdAt).localeCompare(String(a.createdAt))
    })

    return sortedRows
  }, [rows])

  function openPath(path: string | null | undefined, title: string) {
    if (!path) return
    addTab({ key: path, title, path })
    navigate(path)
  }



  const columns: TableColumn<ReconciliationRecord>[] = [
    { key: 'orderNo', title: '关联单号', width: 170, render: v => <span className="text-doc-code">{String(v)}</span> },
    { key: 'partyName', title: copy.party, width: 160 },
    // 中间的源单号/收货单列已删：源单号与关联单号(采购单/销售单号)几乎总是重复，收货单又多为空；
    // 供应商与月结客户对账都不再显示中间列，源单/收货单一律从操作列「原单」下拉进入。
    { key: 'totalAmount', title: '总金额', width: 110, align: 'right', render: v => <span className="tabular-nums font-medium">{money(Number(v))}</span> },
    { key: 'paidAmount', title: copy.paidCol, width: 110, align: 'right', render: v => <span className="tabular-nums text-success-ink">{money(Number(v))}</span> },
    { key: 'balance', title: '余额', width: 110, align: 'right', render: v => <span className={`tabular-nums ${Number(v) > 0 ? 'font-semibold text-destructive-ink' : 'text-muted-foreground'}`}>{money(Number(v))}</span> },
    { key: 'status', title: '状态', width: 120, render: (v, row) => {
      const record = row as ReconciliationRecord
      const overdue = isOverdue(record)
      // 逾期本身就表示未结清：status=1（未付/未收）且逾期时只显示「已逾期」，不再叠加「未付」；
      // 部分付/部分收仍保留（它比逾期多一层信息）
      const hideBase = overdue && Number(v) === 1
      return (
        <div className="flex flex-wrap items-center gap-1.5">
          {!hideBase && (
            <SoftStatusLabel
              label={record.statusName}
              tone={Number(v) === 3 ? 'success' : Number(v) === 2 ? 'active' : 'draft'}
            />
          )}
          {overdue && <SoftStatusLabel label="逾期" tone="danger" />}
          {type === 1 && record.confirmStatus === 0 && <SoftStatusLabel label="待确认" tone="warning" />}
        </div>
      )
    } },
    { key: 'dueDate', title: '到期日', width: 120, render: v => v ? <span className="tabular-nums">{formatDisplayDate(String(v))}</span> : <span className="text-muted-foreground">—</span> },
    { key: 'createdAt', title: '创建时间', width: 160, render: v => <span className="tabular-nums">{formatDisplayDateTime(String(v))}</span> },
    { key: 'id', title: '操作', width: 120, render: (_, row) => {
      const r = row as ReconciliationRecord
      // 月结账款只能通过对账单核销；待确认应付先由财务核对上架结算。
      const pendingConfirmation = type === 1 && r.confirmStatus === 0 && canConfirmPayments
      const sourceRight = r.sourcePath ? resolveRoutePermission(r.sourcePath) : undefined
      const receiptRight = r.receiptPath ? resolveRoutePermission(r.receiptPath) : undefined
      const sourcePath = sourceRight && can(sourceRight) ? r.sourcePath : null
      const receiptPath = receiptRight && can(receiptRight) ? r.receiptPath : null
      const items: TableActionItem[] = []
      if (pendingConfirmation && sourcePath) items.push({ label: '原单', onClick: () => openPath(sourcePath, `原单 ${r.sourceOrderNo}`) })
      if (receiptPath && (pendingConfirmation || sourcePath)) items.push({ label: '收货单', onClick: () => openPath(receiptPath, `收货单 ${r.receiptTaskNo}`) })
      if (!pendingConfirmation && !sourcePath && !receiptPath) return null
      return (
        <TableActionsMenu menuHeading={r.orderNo || r.sourceOrderNo || r.receiptTaskNo || undefined}
          primaryLabel={pendingConfirmation ? '确认结算' : sourcePath ? '原单' : '收货单'}
          primaryVariant={pendingConfirmation ? 'default' : 'outline'}
          onPrimaryClick={() => pendingConfirmation ? setConfirmRecord(r) : sourcePath ? openPath(sourcePath, `原单 ${r.sourceOrderNo}`) : openPath(receiptPath, `收货单 ${r.receiptTaskNo}`)}
          items={items}
        />
      )
    } },
  ]

  return (
    <div className="space-y-4">
      <PageHeader
        title={copy.title}
        description={effectiveTab === 'receipts'
          ? `${type === 1 ? '付款' : '收款'}单涵盖现结与月结。${canExecutePayments ? '此处可核销已确认的月结对账单。' : ''}`
          : copy.description}
        actions={(
          <div className="flex flex-wrap gap-2">
            {/* 每个 tab 的动作按钮都落在右上角 PageHeader，跨 tab 位置一致 */}
            {effectiveTab === 'statements' && (<>
              <Button variant="outline" onClick={() => statementRef.current?.exportExcel()}>导出汇总</Button>
              <Button variant="outline" onClick={() => statementRef.current?.openQuery()}>查询</Button>
              {canExecutePayments && <Button onClick={() => statementRef.current?.openCreate()}>新建对账单</Button>}
            </>)}
            {effectiveTab === 'receipts' && (<>
              <Button variant="outline" onClick={() => receiptRef.current?.exportExcel()}>导出 Excel</Button>
              <Button variant="outline" onClick={() => receiptRef.current?.openQuery()}>查询</Button>
              {canExecutePayments && <Button onClick={() => receiptRef.current?.openRegister()}>登记{type === 1 ? '付款' : '收款'}</Button>}
            </>)}
            {effectiveTab === 'records' && (<>
              <Button
                variant="outline"
                onClick={() => downloadExport('/export/reconciliation', exportParams).catch(e => toast.error((e as Error).message))}
              >
                导出 Excel
              </Button>
              <Button variant="outline" onClick={() => setQueryOpen(true)}>查询</Button>
            </>)}
          </div>
        )}
      />


      <ContentTabs value={effectiveTab} onValueChange={setTab} label={`${copy.title}明细视图`}
        rightSlot={
          <div ref={setFilterSlot} className="flex flex-wrap items-center justify-end gap-2" aria-label="已应用筛选">
            {effectiveTab === 'records' && (
              <>
                <AppliedDateRange label="创建日期" startDate={query.startDate} endDate={query.endDate} onClear={clearDates} />
                <PaymentQueryBar query={query} onChange={applyQuery} labels={queryLabels} showDateChip={false} />
              </>
            )}
          </div>
        }
        tabs={[
        { value: 'statements', label: '汇总对账', hidden: !canViewPayments,
          content: <StatementPanel ref={statementRef} type={type} hideToolbar filterSlot={effectiveTab === 'statements' ? filterSlot : null} /> },
        { value: 'receipts', label: `${type === 1 ? '付款' : '收款'}${canExecutePayments ? '核销' : '流水'}`, hidden: !canViewPayments,
          content: <ReceiptPanel ref={receiptRef} type={type} settlementTypes={MONTHLY_SCOPE} target="statement" hideToolbar filterSlot={effectiveTab === 'receipts' ? filterSlot : null} /> },
        { value: 'records', label: '全部账款', content: <div className="space-y-4">

          <PaymentQueryDialog
            title={`查询${copy.title}`}
            open={queryOpen}
            initial={query}
            onClose={() => setQueryOpen(false)}
            onApply={applyQuery}
            labels={queryLabels}
            partyType={type}
            statusOptions={copy.statusOptions}
            showDueDate
            resetLabel="重置"
          />

          {error instanceof ApiClientError && error.status === 403 ? (
            <EmptyState variant="no-permission" description="当前账号无权查看月结账款。" />
          ) : isError && (
            <QueryErrorState
              error={error}
              onRetry={() => void refetch()}
              title="对账数据加载失败"
              description="当前月结账款无法加载，请重试。"
              compact
            />
          )}

          {!isError && (
            <>
              <DataTable
                columns={columns}
                data={displayRows}
                loading={isLoading}
                isFetching={isFetching}
                onRowDoubleClick={(row) => openPath(row.sourcePath || row.receiptPath, row.orderNo)}
                emptyState={hasFilters ? (
                  <EmptyState variant="no-result" title="没有符合条件的月结账款"
                    description="可调整筛选条件后重新查询。"
                    action={hasDateRange ? <Button variant="outline" size="sm" onClick={clearDates}>清除创建日期</Button> : undefined} />
                ) : <EmptyState variant="no-data" title="暂无月结账款" description="当前可查看的范围内还没有月结账款。" />}
              />
              {!isLoading && totalRecords > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-xs text-muted-foreground">
                  <span>共 {totalRecords.toLocaleString()} 条</span>
                  {totalPages > 1 && (
                    <div className="flex items-center gap-2">
                      <span>第 {page} / {totalPages} 页</span>
                      <Button size="sm" variant="outline" className="h-7 px-2" disabled={page <= 1} onClick={() => setPage(p => Math.max(1, p - 1))}>上一页</Button>
                      <Button size="sm" variant="outline" className="h-7 px-2" disabled={page >= totalPages} onClick={() => setPage(p => Math.min(totalPages, p + 1))}>下一页</Button>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div> },
      ]} />

      <KeepAliveSection active={effectiveTab === 'records' && canConfirmPayments}>
        <SettlementConfirmDialog
          open={!!confirmRecord}
          record={confirmRecord}
          onClose={() => setConfirmRecord(null)}
        />
      </KeepAliveSection>

    </div>
  )
}
