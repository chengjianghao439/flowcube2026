import { AppliedDateRange } from '@/components/shared/AppliedDateRange'
import ListSummary from '@/components/shared/ListSummary'
import { useActiveWorkspaceTab } from '@/hooks/useActiveWorkspaceTab'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { money } from '@/lib/format'
import { useState, useRef, forwardRef, useImperativeHandle } from 'react'
import { createPortal } from 'react-dom'
import { useQuery } from '@tanstack/react-query'
import DataTable from '@/components/shared/DataTable'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import TableActionsMenu from '@/components/shared/TableActionsMenu'
import { Button } from '@/components/ui/button'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import type { StatusTone } from '@/lib/statusTone'
import { SettleReceiptDialog } from '@/components/shared/payments/SettleReceiptDialog'
import { ReceiptDetailDialog } from '@/components/shared/payments/ReceiptDetailDialog'
import { PaymentQueryDialog, PaymentQueryBar } from '@/components/shared/PaymentQueryDialog'
import { EMPTY_PAYMENT_QUERY, type PaymentQueryValues } from '@/components/shared/paymentQuery'
import { getReceiptsApi, type PaymentReceipt } from '@/api/payments'
import { formatDisplayDate } from '@/lib/dateTime'
import { downloadExport } from '@/lib/exportDownload'
import { toast } from '@/lib/toast'
import type { TableColumn } from '@/types'

/** 1待核销 = 钱到了还没冲账 · 2部分核销 = 还有余额 · 3已核销完 */
const RECEIPT_TONE: Record<number, StatusTone> = { 1: 'warning', 2: 'active', 3: 'success' }

interface Props {
  /** 1=付款（应付）2=收款（应收） */
  type: 1 | 2
  /** 限定可核销账款的结算方式，与所在页面一致 */
  settlementTypes: string
  /** 核销目标：现结页核账款，月结页核已确认的对账单 */
  target?: 'record' | 'statement'
  /**
   * 隐藏面板自带的工具条按钮（查询/导出/登记），交由父级在其 PageHeader 里渲染——
   * 让「收款核销」tab 的按钮与「按单登记」tab 一样落在页面右上角、与标题对齐。
   * 只影响按钮位置；筛选标签仍留在面板内。父级通过 ref 触发这三个动作。
   */
  hideToolbar?: boolean
  /** 父级二级分页栏右侧的筛选插槽；传入 null 表示当前页签未激活 */
  filterSlot?: HTMLElement | null
}

/** 父级（PageHeader）驱动面板动作的句柄：把工具条按钮挪出去后，用它触发面板内部的查询/登记/导出 */
export interface ReceiptPanelHandle {
  openQuery: () => void
  openRegister: () => void
  exportExcel: () => void
}

/**
 * 收款核销面板：汇款单列表 + 新建核销 + 继续核销。
 *
 * 四个账款/对账页面共用。汇款单本身不分现结月结（一个往来方只会是其中一类），
 * 但新建核销时可选的账款会按 settlementTypes 限定在本页范围内。
 */
export const ReceiptPanel = forwardRef<ReceiptPanelHandle, Props>(function ReceiptPanel(
  { type, settlementTypes, target = 'record', hideToolbar = false, filterSlot }, ref,
) {
  const active = useActiveWorkspaceTab()
  const { can } = usePermission()
  const canExecute = can(PERMISSIONS.PAYMENT_EXECUTE)
  const executePermissionRef = useRef(canExecute)
  executePermissionRef.current = canExecute
  const isPayable = type === 1
  const actionLabel = isPayable ? '付款' : '收款'
  const partyLabel = isPayable ? '供应商' : '客户'

  const [query, setQuery] = useState<PaymentQueryValues>(EMPTY_PAYMENT_QUERY)
  const [queryOpen, setQueryOpen] = useState(false)
  const queryLabels = {
    docLabel: `${actionLabel}单号`,
    partyLabel,
    statusText: (v: string) => ({ '1':'待核销', '2':'部分核销', '3':'已核销' }[v] ?? v),
    dateLabel: `${actionLabel}日期`,
    amountLabel: `${actionLabel}金额`,
  }
  const [formOpen, setFormOpen] = useState(false)
  const [continueTarget, setContinueTarget] = useState<PaymentReceipt | null>(null)
  const [detailId, setDetailId] = useState<number | null>(null)

  const exportParams = {
    type: String(type),
    ...(query.docNo ? { receiptNo: query.docNo } : {}),
    ...(query.partyName ? { partyName: query.partyName } : {}),
    ...(query.status ? { status: query.status } : {}),
    ...(query.startDate ? { startDate: query.startDate } : {}),
    ...(query.endDate ? { endDate: query.endDate } : {}),
    ...(query.minAmount ? { minAmount: query.minAmount } : {}),
    ...(query.maxAmount ? { maxAmount: query.maxAmount } : {}),
  }
  const { data, isLoading, isFetching, isError, error, refetch } = useQuery({
    queryKey: ['payment-receipts', { type, query }],
    queryFn: () => getReceiptsApi({ ...exportParams, pageSize: 500 }),
    enabled: active,
  })

  const handleExport = () => downloadExport('/export/payment-receipts', exportParams)
    .catch(e => toast.error((e as Error).message))
  // 工具条按钮被父级挪进 PageHeader 后，通过 ref 触发面板内部的查询/登记/导出
  useImperativeHandle(ref, () => ({
    openQuery: () => setQueryOpen(true),
    openRegister: () => { if (!executePermissionRef.current) return; setContinueTarget(null); setFormOpen(true) },
    exportExcel: handleExport,
  }))

  const columns: TableColumn<PaymentReceipt>[] = [
    { key: 'receiptNo', title: '单号', width: 220, render: v => <span className="text-doc-code">{String(v)}</span> },
    { key: 'partyName', title: partyLabel, width: 160 },
    { key: 'amount', title: `${actionLabel}金额`, width: 110, align: 'right', render: v => <span className="tabular-nums font-medium">{money(v as number)}</span> },
    { key: 'settledAmount', title: '已核销', width: 110, align: 'right', render: v => <span className="tabular-nums text-success-ink">{money(v as number)}</span> },
    { key: 'balance', title: '未核销', width: 110, align: 'right', render: v => (
      <span className={`tabular-nums ${Number(v) > 0 ? 'font-semibold text-warning-ink' : 'text-muted-foreground'}`}>{money(v as number)}</span>
    )},
    { key: 'status', title: '状态', width: 100, render: (v, row) => (
      <SoftStatusLabel label={(row as PaymentReceipt).statusName} tone={RECEIPT_TONE[v as number] ?? 'draft'} />
    )},
    { key: 'paymentDate', title: '日期', width: 110, render: v => v ? formatDisplayDate(String(v)) : '—' },
    { key: 'method', title: '方式', width: 80, render: v => (v as string) || '—' },
    { key: 'operatorName', title: '经办人', width: 112, minWidth: 112, render: v => (v as string) || '—' },
    { key: 'id', title: '操作', width: 180, render: (_, row) => {
      const r = row as PaymentReceipt
      // 与「按单登记」tab 一致：主按钮 + 下拉次操作（有余额→继续核销为主、明细进下拉；已核销完→只有明细）
      return canExecute && r.balance > 0 ? (
        <TableActionsMenu menuHeading={r.receiptNo}
          primaryVariant="outline" primaryLabel="继续核销"
          onPrimaryClick={() => { setContinueTarget(r); setFormOpen(true) }}
          items={[{ label: '明细', afterMenuClose: true, onClick: () => setDetailId(r.id) }]}
        />
      ) : (
        <TableActionsMenu menuHeading={r.receiptNo} primaryLabel="明细" primaryVariant="outline" onPrimaryClick={() => setDetailId(r.id)} items={[]} />
      )
    }},
  ]

  return (
    <div className="space-y-4">
      {hideToolbar && filterSlot !== undefined ? (
        filterSlot ? createPortal(
          <>
            <AppliedDateRange label={queryLabels.dateLabel} startDate={query.startDate} endDate={query.endDate}
              onClear={() => setQuery(current => ({ ...current, startDate: '', endDate: '' }))} />
            <PaymentQueryBar query={query} onChange={setQuery} labels={queryLabels} showDateChip={false} />
          </>,
          filterSlot,
        ) : null
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <AppliedDateRange label={queryLabels.dateLabel} startDate={query.startDate} endDate={query.endDate}
            onClear={() => setQuery(current => ({ ...current, startDate: '', endDate: '' }))} />
          <PaymentQueryBar query={query} onChange={setQuery} labels={queryLabels} showDateChip={false} />
          {!hideToolbar && <div className="ml-auto flex gap-2">
            <Button variant="outline" onClick={handleExport}>导出 Excel</Button>
            <Button variant="outline" onClick={() => setQueryOpen(true)}>查询</Button>
            {canExecute && <Button onClick={() => { setContinueTarget(null); setFormOpen(true) }}>登记{actionLabel}</Button>}
          </div>}
        </div>
      )}

      {isError ? <QueryErrorState error={error} onRetry={() => void refetch()} /> : (
        <DataTable fluid virtualized scrollLabel={`${actionLabel}核销表格`} columnStorageKey={`receipts-${type}-${target}`}
          columns={columns} data={data?.list || []} loading={isLoading} isFetching={isFetching} rowKey="id" />
      )}
      {!isError && !isLoading && data && <ListSummary total={data.pagination?.total ?? data.list.length} unit="笔" />}

      <PaymentQueryDialog
        title={`查询${actionLabel}单`}
        open={queryOpen}
        initial={query}
        onClose={() => setQueryOpen(false)}
        onApply={setQuery}
        labels={queryLabels}
        partyType={type}
        statusOptions={[['1','待核销'],['2','部分核销'],['3','已核销']] as const}
      />

      <SettleReceiptDialog
        open={formOpen}
        onClose={() => { setFormOpen(false); setContinueTarget(null) }}
        type={type}
        settlementTypes={settlementTypes}
        target={target}
        receipt={continueTarget}
      />

      {/* 核销明细：这笔钱冲抵了哪些订单 */}
      <ReceiptDetailDialog
        open={detailId != null}
        onClose={() => setDetailId(null)}
        receiptId={detailId}
        type={type}
      />
    </div>
  )
})
