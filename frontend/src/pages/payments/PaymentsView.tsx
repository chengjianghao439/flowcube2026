import { AppliedDateRange } from '@/components/shared/AppliedDateRange'
import { useVisibleQuery } from '@/hooks/useVisibleQuery'
import { money } from '@/lib/format'
import { useState, useRef, useEffect, useContext } from 'react'
import { useLocation } from 'react-router-dom'
import { TabPathContext } from '@/components/layout/TabPathContext'
import PageHeader from '@/components/shared/PageHeader'
import DataTable from '@/components/shared/DataTable'
import ListSummary from '@/components/shared/ListSummary'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { Button } from '@/components/ui/button'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import type { StatusTone } from '@/lib/statusTone'
import { usePaymentActions } from '@/components/shared/usePaymentActions'
import { ReceiptPanel, type ReceiptPanelHandle } from '@/components/shared/ReceiptPanel'
import { PaymentQueryDialog, PaymentQueryBar } from '@/components/shared/PaymentQueryDialog'
import { EMPTY_PAYMENT_QUERY, type PaymentQueryValues } from '@/components/shared/paymentQuery'
import { getPaymentsApi, batchConfirmPaymentsApi } from '@/api/payments'
import { confirmationAmount, confirmationFor, usePaymentConfirmation } from '@/components/shared/payments/usePaymentConfirmation'
import { usePaymentViewInvalidation } from '@/components/shared/payments/usePaymentViewInvalidation'
import type { PaymentRecord } from '@/api/payments'
import { IMMEDIATE_SETTLEMENT_TYPES } from '@/generated/status'
import type { TableColumn } from '@/types'
import { formatDisplayDate } from '@/lib/dateTime'
import { downloadExport } from '@/lib/exportDownload'
import { toast } from '@/lib/toast'
import { ContentTabs } from '@/components/shared/ContentTabs'
import { useActiveWorkspaceTab } from '@/hooks/useActiveWorkspaceTab'
import { CreateManualPayableDialog } from '@/components/shared/payments/CreateManualPayableDialog'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { FinanceOrderLink } from '@/components/shared/payments/FinanceOrderLink'
import { SummaryStrip } from '@/components/shared/SummaryStrip'
import SupplierMonthlyPayables from './SupplierMonthlyPayables'

/** 按单登记保持现结范围；供应商月结欠款另作只读展示，付款仍走对账。 */
const IMMEDIATE_SCOPE = IMMEDIATE_SETTLEMENT_TYPES.join(',')
const ALL_DATES_QUERY: PaymentQueryValues = { ...EMPTY_PAYMENT_QUERY, startDate: '', endDate: '' }
const DEFAULT_RECORD_QUERY: PaymentQueryValues = { ...ALL_DATES_QUERY, status: 'unsettled' }

/** 1未付 = 尚未发生 · 2部分付 = 进行中 · 3已付清 = 终态成功 */
const ST_TONE: Record<number, StatusTone> = { 1: 'draft', 2: 'active', 3: 'success' }

type PaymentType = 1 | 2

/**
 * 应付与应收共用同一张 `payment_records` 表和同一套接口，页面结构完全一致，
 * 差异只有文案和「结算确认」这一列（仅应付有）。因此这里只写一份实现，
 * 由 payable.tsx / receivable.tsx 传 type 渲染成两个独立页面。
 */
const COPY = {
  1: {
    title: '现结供应商账款',
    description: '现结与月结欠款分别展示；查询、导出及按单登记用于现结，月结仍通过对账单核销付款。',
    party: '供应商',
    amountCol: '已付金额',
    payAction: '登记付款',
    payDialog: '登记付款',
    statusOptions: [['unsettled', '未结清（含部分付款）'], ['1', '未付'], ['2', '部分付款'], ['3', '已结清']] as const,
  },
  2: {
    title: '现结客户账款',
    description: '现结客户：出库即结，出库后逐笔登记收款；月结客户见「月结客户对账」。',
    party: '客户',
    amountCol: '已收金额',
    payAction: '登记收款',
    payDialog: '登记收款',
    statusOptions: [['unsettled', '未结清（含部分收款）'], ['1', '未收'], ['2', '部分收款'], ['3', '已结清']] as const,
  },
} as const

export default function PaymentsView({ type }: { type: PaymentType }) {
  const active = useActiveWorkspaceTab()
  const location = useLocation()
  const tabPath = useContext(TabPathContext)
  const rawSearch = (tabPath?.includes('?') ? tabPath.slice(tabPath.indexOf('?')) : '') || location.search || ''
  const copy = COPY[type]
  const isPayable = type === 1
  // 按单登记 = 逐笔登记（客户只付一单）；收款核销 = 一笔汇款冲抵多单
  const [tab, setTab] = useState<'records' | 'receipts'>('records')
  // query 是「已生效」的完整查询条件，筛选栏与高级查询弹窗都写它，导出也复用同一份
  const [query, setQuery] = useState<PaymentQueryValues>(DEFAULT_RECORD_QUERY)
  const consumedSearchRef = useRef('')
  useEffect(() => {
    if (!rawSearch || consumedSearchRef.current === rawSearch) return
    const params = new URLSearchParams(rawSearch)
    const docNo = (params.get('docNo') || params.get('keyword') || '').trim()
    consumedSearchRef.current = rawSearch
    if (docNo) {
      setTab('records')
      setQuery({ ...ALL_DATES_QUERY, status: '', docNo })
    }
  }, [rawSearch])
  const [queryOpen, setQueryOpen] = useState(false)
  // 手工应付（无单据应付）的录入弹窗，仅应付页有
  const [createOpen, setCreateOpen] = useState(false)
  const { can } = usePermission()
  const invalidatePaymentViews = usePaymentViewInvalidation()
  const batch = usePaymentConfirmation(isPayable && active && tab === 'records', JSON.stringify(query))
  // 核销 tab 的动作按钮挪到本页 PageHeader（与「按单登记」tab 对齐），通过 ref 触发面板内部动作
  const receiptRef = useRef<ReceiptPanelHandle>(null)
  const [filterSlot, setFilterSlot] = useState<HTMLDivElement | null>(null)
  const { renderActions, dialogs } = usePaymentActions(type)
  const PAGE_SIZE = 20
  const queryLabels = {
    docLabel: '关联单号',
    partyLabel: copy.party,
    statusText: (v: string) => copy.statusOptions.find(([val]) => val === v)?.[1] ?? v,
    dateLabel: '创建日期',
    amountLabel: '账款金额',
  }
  const exportParams = {
    type: String(type),
    ...(query.docNo ? { orderNo: query.docNo } : {}),
    ...(query.partyName ? { partyName: query.partyName } : {}),
    ...(query.status ? { status: query.status } : {}),
    ...(query.confirmStatus ? { confirmStatus: query.confirmStatus } : {}),
    ...(query.startDate ? { startDate: query.startDate } : {}),
    ...(query.endDate ? { endDate: query.endDate } : {}),
    ...(query.minAmount ? { minAmount: query.minAmount } : {}),
    ...(query.maxAmount ? { maxAmount: query.maxAmount } : {}),
  }

  const { data, isLoading, isFetching, isPaused, isError, error, refetch } = useVisibleQuery({
    queryKey: ['payments', { type, query }, ...batch.scope],
    queryFn: () => getPaymentsApi({ ...exportParams, page: 1, pageSize: PAGE_SIZE, settlementTypes: IMMEDIATE_SCOPE,
      ...(batch.allowed ? { includeConfirmation: '1' } : {}) }),
    enabled: active && tab === 'records' && can(PERMISSIONS.PAYMENT_VIEW),
  })
  const total = data?.pagination?.total ?? 0
  const candidates = batch.allowed && !isError ? data?.list.filter(row => row.confirmStatus === 0) ?? [] : []
  const previews = candidates.flatMap(row => {
    const preview = confirmationFor(row)
    return preview ? [{ id: row.id, ...preview }] : []
  })
  const incomplete = previews.length !== candidates.length || new Set(previews.map(p => p.id)).size !== candidates.length
  const ready = previews.length > 0 && !incomplete && !isFetching && !isPaused && !batch.pending
  function confirmBatch() {
    if (!ready) return
    batch.confirm({
      submit: async config => {
        const result = await batchConfirmPaymentsApi(previews, config)
        if (result?.requested !== previews.length || !Number.isSafeInteger(result.confirmed)
          || result.confirmed < 0 || result.confirmed > result.requested) throw new Error('批量确认结果与原账款不符，请刷新核对')
        const skipped = result.requested - result.confirmed
        return `已确认 ${result.confirmed} 笔应付${skipped ? `，跳过 ${skipped} 笔` : ''}`
      },
      completed: invalidatePaymentViews,
      refresh: invalidatePaymentViews,
    })
  }

  /** 筛选/搜索变化一律回到第一页 */
  const applyQuery = (q: PaymentQueryValues) => { setQuery(q); }

  const columns: TableColumn<PaymentRecord>[] = [
    { key: 'orderNo', title: '关联单号', width: 160, render: (_, row) => <FinanceOrderLink {...row} enabled={active && tab === 'records' && row.type === type && !isFetching && !isPaused && !isError} /> },
    { key: 'partyName', title: copy.party, width: 140 },
    { key: 'totalAmount', title: '总金额', width: 100, align: 'right', render: (_, row) => <span className="tabular-nums">{confirmationAmount(row)}</span> },
    { key: 'paidAmount', title: copy.amountCol, width: 100, align: 'right', render: (v) => <span className="tabular-nums text-success-ink">{money(Number(v))}</span> },
    { key: 'balance', title: '余额', width: 100, align: 'right', render: (v) => <span className={`tabular-nums ${Number(v) > 0 ? 'font-medium text-destructive-ink' : 'text-muted-foreground'}`}>{money(Number(v))}</span> },
    { key: 'status', title: '状态', width: 130, render: (v, row) => {
      const r = row as PaymentRecord
      // 现结当天到期，逾期信息原本挂在到期日列上；那列换成创建日期后移到这里，避免丢失
      const overdue = r.status !== 3 && r.dueDate && new Date(r.dueDate) < new Date()
      return (
        <div className="flex flex-wrap items-center gap-1.5">
          <SoftStatusLabel label={r.statusName} tone={ST_TONE[v as number] ?? 'draft'} />
          {overdue && <SoftStatusLabel label="已逾期" tone="danger" />}
          {(r.excessPaidAmount ?? 0) > 0 && (
            <SoftStatusLabel label={`${isPayable ? '超付' : '溢收'} ${money(r.excessPaidAmount ?? 0)}`} tone="warning" />
          )}
        </div>
      )
    }},
    // 财务确认列：仅应付有——上架自动结算的应付须确认后才能登记付款
    ...(isPayable ? [{ key: 'confirmStatus', title: '结算确认', width: 100, render: (_: unknown, row: PaymentRecord) => (
      row.confirmStatus === 0
        ? <SoftStatusLabel label="待确认" tone="warning" />
        : <span className="text-xs text-muted-foreground">{row.confirmedByName ? `已确认 · ${row.confirmedByName}` : '已确认'}</span>
    ) }] as TableColumn<PaymentRecord>[] : []),
    // 现结只保留一个日期：到期日恒等于下单当天，与创建日期重复，展示创建日期即可
    { key: 'createdAt', title: '创建日期', width: 110,
      render: v => v ? <span className="tabular-nums">{formatDisplayDate(String(v))}</span> : <span className="text-muted-foreground">—</span> },
    { key: 'id', title: '操作', width: 120, render: (_, row) => renderActions(row as PaymentRecord) }
  ]

  return (
    <div className="space-y-4">
      <PageHeader
        title={copy.title}
        description={tab === 'receipts'
          ? `${isPayable ? '付款' : '收款'}单涵盖现结与月结。${can(PERMISSIONS.PAYMENT_EXECUTE) ? `此处可核销现结应${isPayable ? '付' : '收'}，月结请通过对账单核销。` : ''}`
          : copy.description}
        actions={tab === 'records' ? (
          // 按单登记：导出、查询、新建手工应付（导出参数键为 orderNo，与本 tab 列表一致）
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              onClick={() => downloadExport(
                '/export/payments',
                { ...exportParams, settlementTypes: IMMEDIATE_SCOPE },
              ).catch(e => toast.error((e as Error).message))}
            >
              导出 Excel
            </Button>
            <Button variant="outline" onClick={() => setQueryOpen(true)}>查询</Button>
            {candidates.length > 0 && (
              <Button variant="outline" disabled={!ready} onClick={confirmBatch}>
                {batch.pending ? '确认中…' : '一键确认本页应付'}
              </Button>
            )}
            {isPayable && can(PERMISSIONS.PAYMENT_CREATE) && (
              <Button onClick={() => setCreateOpen(true)}>新建应付账款</Button>
            )}
          </div>
        ) : (
          // 核销 tab：按钮同样落在右上角 PageHeader（与按单登记对齐），通过 ref 驱动 ReceiptPanel
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={() => receiptRef.current?.exportExcel()}>导出 Excel</Button>
            <Button variant="outline" onClick={() => receiptRef.current?.openQuery()}>查询</Button>
            {can(PERMISSIONS.PAYMENT_EXECUTE) && <Button onClick={() => receiptRef.current?.openRegister()}>登记{isPayable ? '付款' : '收款'}</Button>}
          </div>
        )}
      />


      <ContentTabs value={tab} onValueChange={setTab} label={`${copy.title}登记方式`}
        rightSlot={
          <div ref={setFilterSlot} className="flex flex-wrap items-center justify-end gap-2" aria-label="已应用筛选">
            {tab === 'records' && (
              <>
                <AppliedDateRange label={queryLabels.dateLabel} startDate={query.startDate} endDate={query.endDate}
                  onClear={() => setQuery(q => ({ ...q, startDate: '', endDate: '' }))} />
                <PaymentQueryBar query={query} onChange={setQuery} labels={queryLabels} clearValue={ALL_DATES_QUERY} showDateChip={false} />
              </>
            )}
          </div>
        }
        tabs={[
        { value: 'records', label: can(PERMISSIONS.PAYMENT_EXECUTE) ? '按单登记' : '账款明细', content: <div className="space-y-4">
          {isPayable && <SupplierMonthlyPayables />}

          <section aria-label="现结账款" className="space-y-4">
          {isPayable && <h2 className="text-base font-semibold">现结账款</h2>}

          {incomplete && !isFetching && <p role="alert" className="text-sm text-destructive-ink">部分应付缺少可核对的结算明细，请刷新后重试。若仍无法确认，请联系管理员检查服务版本。</p>}
          {isPayable && !isError && !isLoading && data && <SummaryStrip items={[{ label: '现结余额', value: money(data.summary.balance) }]} />}
          {isError ? <QueryErrorState error={error} onRetry={() => void refetch()} /> : <DataTable fluid virtualized columnStorageKey={`payments-${type}`} scrollLabel="账款表格" columns={columns} data={data?.list || []} loading={isLoading} isFetching={isFetching} />}

          {!isError && !isLoading && data && <ListSummary total={total} unit="笔" loaded={data.list.length} truncated={Boolean((data as { truncated?: boolean }).truncated)} />}
          </section>

          <PaymentQueryDialog
            title={`查询${copy.title}`}
            open={queryOpen}
            initial={query}
            clearValue={ALL_DATES_QUERY}
            onClose={() => setQueryOpen(false)}
            onApply={applyQuery}
            labels={queryLabels}
            partyType={type}
            statusOptions={copy.statusOptions}
            showConfirmStatus={isPayable}
            singleDate
          />
        </div> },
        { value: 'receipts', label: `${isPayable ? '付款' : '收款'}${can(PERMISSIONS.PAYMENT_EXECUTE) ? '核销' : '流水'}`,
          content: <ReceiptPanel ref={receiptRef} type={type} settlementTypes={IMMEDIATE_SCOPE} hideToolbar filterSlot={tab === 'receipts' ? filterSlot : null} /> },
      ]} />

      {dialogs}

      {isPayable && (
        <CreateManualPayableDialog open={createOpen} onClose={() => setCreateOpen(false)} />
      )}
    </div>
  )
}
