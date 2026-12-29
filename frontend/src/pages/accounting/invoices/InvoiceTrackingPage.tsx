import { FormField } from '@/components/shared/FormField'
import { useMemo, useState, useEffect, useId, useCallback, useSyncExternalStore } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import { amount } from '@/lib/format'
import PageHeader from '@/components/shared/PageHeader'
import { SummaryStrip } from '@/components/shared/SummaryStrip'
import DataTable from '@/components/shared/DataTable'
import ListSummary from '@/components/shared/ListSummary'
import TableActionsMenu from '@/components/shared/TableActionsMenu'
import { OrderStatusFilter } from '@/components/shared/OrderStatusFilter'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import { DatePicker } from '@/components/shared/DatePicker'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { toast } from '@/lib/toast'
import { getApiClientBaseRevision, subscribeApiClientBaseURL } from '@/api/client'
import { formatDisplayDate, formatDisplayDateTime, todayYmd } from '@/lib/dateTime'
import { usePermission } from '@/hooks/usePermission'
import { useCompanyStore } from '@/store/companyStore'
import { useAuthStore } from '@/store/authStore'
import { UncertainSubmitNotice } from '@/components/shared/payments/UncertainSubmitNotice'
import { PERMISSIONS } from '@/lib/permission-codes'
import {
  useOrderInvoiceTracking, useSetOrderInvoiceExempt,
  useInvoices, useCreateInvoice, useUpdateInvoice, useChangeInvoiceStatus, useDeleteInvoice,
} from '@/hooks/useInvoices'
import type { TableColumn } from '@/types'
import type {
  Invoice, CreateInvoiceParams, OrderInvoiceTrackingRow, OrderInvoiceStatus,
} from '@/types/accounting'

const PAGE_SIZE = 50
const TAX_RATES = [0.13, 0.09, 0.06, 0.03, 0.01, 0]
const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100
const formatRate = (rate: number) => `${round2(rate * 100)}%`
type CreateRequest = ReturnType<typeof useCreateInvoice>

function InvoiceNotice({ request, label, onConfirmed }: {
  request: Pick<CreateRequest, 'records' | 'current' | 'check' | 'isPending'>
  label: string
  onConfirmed?: () => void
}) {
  if (request.isPending) return null
  if (!request.records) return <p role="alert">无法读取本机发票核对记录，请检查存储并核对发票台账。</p>
  const shown = onConfirmed ? (request.current ? [request.current] : []) : request.records
  return <>{shown.map(row =>
    <UncertainSubmitNotice key={row.requestKey}
      visible
      pending={request.check.isPending}
      message={`${formatDisplayDateTime(new Date(row.createdAt))} 的${label}结果待确认。请先查询上次结果，核对前请勿重复提交这笔操作。`}
      onCheck={() => request.check.mutate(row.requestKey, {
        onSuccess: () => { toast.success(`上次${label}已完成`); onConfirmed?.() },
        onError: e => toast.error(e.message || '暂时无法核对，请稍后再试'),
      })}
    />
  )}</>
}

type WorkbenchTab = 'sale' | 'purchase' | 'ledger'

function statusMeta(direction: 'sale' | 'purchase', status: OrderInvoiceStatus) {
  const isSale = direction === 'sale'
  if (status === 'billed') return { label: isSale ? '已开齐' : '已收齐', tone: 'success' as const }
  if (status === 'partial') return { label: isSale ? '部分开票' : '部分收票', tone: 'active' as const }
  if (status === 'exempt') return { label: isSale ? '无需开票' : '无需收票', tone: 'draft' as const }
  return { label: isSale ? '未开票' : '未收票', tone: 'warning' as const }
}

function ledgerStatusMeta(inv: Invoice) {
  const isRed = (inv.invoiceType === 2 && inv.status === 2) || (inv.invoiceType === 1 && inv.status === 4)
  if (isRed) return { label: '已红冲', tone: 'danger' as const }
  return { label: inv.invoiceType === 2 ? '已开具' : '已收票', tone: 'success' as const }
}

// ─── 轻量开票/收票登记弹窗（支持单笔订单 & 同往来多单合并） ─────────────────────────
function QuickRegisterDialog({
  open,
  direction,
  orders,
  request,
  onClose,
}: {
  open: boolean
  direction: 'sale' | 'purchase'
  orders: OrderInvoiceTrackingRow[]
  request: CreateRequest
  onClose: () => void
}) {
  const idPrefix = useId()
  const isSale = direction === 'sale'
  const { mutate: createInvoice } = request
  const isPending = request.isPending || request.check.isPending

  const [allocMap, setAllocMap] = useState<Record<number, string>>({})
  const [singleAmount, setSingleAmount] = useState('')
  const [taxRate, setTaxRate] = useState('0.13')
  const [invoiceDate, setInvoiceDate] = useState(() => todayYmd())
  const [invoiceNo, setInvoiceNo] = useState('')
  const [remark, setRemark] = useState('')

  useEffect(() => {
    if (!open || !orders.length) return
    const first = orders[0]
    const defaultRate = first.taxRate > 0 ? String(first.taxRate) : '0.13'
    setTaxRate(TAX_RATES.map(String).includes(defaultRate) ? defaultRate : '0.13')
    setInvoiceDate(todayYmd())
    setInvoiceNo('')
    setRemark('')
    if (orders.length === 1) {
      const defAmt = first.remainingAmount > 0 ? first.remainingAmount : first.targetAmount
      setSingleAmount(defAmt > 0 ? String(round2(defAmt)) : '')
      setAllocMap({})
    } else {
      const next: Record<number, string> = {}
      for (const o of orders) {
        const defAmt = o.remainingAmount > 0 ? o.remainingAmount : o.targetAmount
        next[o.orderId] = defAmt > 0 ? String(round2(defAmt)) : '0'
      }
      setAllocMap(next)
      setSingleAmount('')
    }
  }, [open, orders])

  const withTax = useMemo(() => {
    if (orders.length <= 1) return round2(Number(singleAmount) || 0)
    return round2(orders.reduce((sum, o) => sum + (Number(allocMap[o.orderId]) || 0), 0))
  }, [orders, singleAmount, allocMap])

  const rate = Number(taxRate) || 0
  const taxAmount = round2(withTax - withTax / (1 + rate))
  const noTax = round2(withTax - taxAmount)
  const partyName = orders[0]?.partyName || ''

  function handleSubmit() {
    if (!orders.length || withTax <= 0) {
      toast.error('请填写大于 0 的开票金额')
      return
    }
    if (!invoiceDate) {
      toast.error('请选择开票日期')
      return
    }
    const base: CreateInvoiceParams = {
      invoiceType: isSale ? 2 : 1,
      invoiceNo: invoiceNo.trim() || null,
      partyName,
      amountNoTax: noTax,
      taxRate: rate,
      taxAmount,
      amountWithTax: withTax,
      invoiceDate,
      remark: remark.trim() || null,
    }
    if (orders.length === 1) {
      base.sourceType = orders[0].sourceType
      base.sourceId = orders[0].orderId
      base.sourceNo = orders[0].orderNo
    } else {
      const allocations = orders
        .map(o => ({
          sourceType: o.sourceType,
          sourceId: o.orderId,
          sourceNo: o.orderNo,
          allocatedAmount: round2(Number(allocMap[o.orderId]) || 0),
        }))
        .filter(a => a.allocatedAmount > 0)
      if (!allocations.length) {
        toast.error('请至少为一张订单填写大于 0 的金额')
        return
      }
      base.allocations = allocations
    }
    createInvoice(base, {
      onSuccess: () => {
        toast.success(isSale ? '已登记销售开票' : '已登记采购收票')
        onClose()
      },
    })
  }

  return (
    <Dialog open={open && orders.length > 0} onOpenChange={v => { if (!v && !isPending) onClose() }}>
      <DialogContent className="fc-form-dialog max-w-lg">
        <DialogHeader
          description={
            orders.length === 1
              ? `${isSale ? '客户' : '供应商'}：${partyName} · 单号：${orders[0]?.orderNo}`
              : `${isSale ? '客户' : '供应商'}：${partyName} · 合并 ${orders.length} 张订单开具一张发票`
          }
        >
          <DialogTitle>{isSale ? (orders.length > 1 ? '合并登记销项开票' : '登记销售开票') : (orders.length > 1 ? '合并登记进项收票' : '登记采购收票')}</DialogTitle>
        </DialogHeader>

        <div className="fc-form-dialog-body space-y-3 py-1">
          <InvoiceNotice request={request} label="登记发票" onConfirmed={onClose} />
          {orders.length === 1 ? (
            <div className="space-y-1">
              <Label htmlFor={`${idPrefix}-amt`}>{isSale ? '本次开票金额 *' : '本次收票金额 *'}</Label>
              <Input
                id={`${idPrefix}-amt`}
                type="number"
                step="0.01"
                min="0.01"
                value={singleAmount}
                onChange={e => setSingleAmount(e.target.value)}
                placeholder="输入价税合计金额"
              />
              <p className="text-xs text-muted-foreground">
                指定账户{isSale ? '已收' : '已付'} ¥{amount(orders[0]?.designatedPaid || 0)} · 已{isSale ? '开' : '收'}票 ¥{amount(orders[0]?.invoicedAmount || 0)} · 待{isSale ? '开' : '收'} ¥{amount(orders[0]?.remainingAmount || 0)}
              </p>
            </div>
          ) : (
            <div className="space-y-2 rounded-md border bg-muted/20 p-3">
              <div className="flex items-center justify-between text-xs font-medium text-muted-foreground">
                <span>各单本次分摊金额</span>
                <span className="tabular-nums text-foreground">合计：¥{amount(withTax)}</span>
              </div>
              <div className="max-h-44 space-y-2 overflow-y-auto pr-1">
                {orders.map(o => (
                  <div key={o.orderId} className="flex items-center justify-between gap-3 text-sm">
                    <div className="min-w-0">
                      <div className="font-mono text-xs">{o.orderNo}</div>
                      <div className="text-[11px] text-muted-foreground">待{isSale ? '开' : '收'} ¥{amount(o.remainingAmount)}</div>
                    </div>
                    <Input
                      type="number"
                      step="0.01"
                      min="0"
                      className="h-8 w-32 text-right tabular-nums"
                      value={allocMap[o.orderId] ?? ''}
                      onChange={e => setAllocMap(prev => ({ ...prev, [o.orderId]: e.target.value }))}
                    />
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`${idPrefix}-date`}>开票日期 *</Label>
              <DatePicker id={`${idPrefix}-date`} value={invoiceDate} onChange={setInvoiceDate} disabled={isPending} />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${idPrefix}-rate`}>税率</Label>
              <Select value={taxRate} onValueChange={setTaxRate}>
                <SelectTrigger id={`${idPrefix}-rate`} className="h-9"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {TAX_RATES.map(r => <SelectItem key={r} value={String(r)}>{(r * 100).toFixed(0)}%</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          </div>

          <p className="text-xs text-muted-foreground tabular-nums">
            自动拆算参考：不含税 ¥{amount(noTax)} + 税额 ¥{amount(taxAmount)} = 价税合计 ¥{amount(withTax)}
          </p>

          <div className="space-y-1">
            <Label htmlFor={`${idPrefix}-no`}>发票号码（选填）</Label>
            <Input
              id={`${idPrefix}-no`}
              value={invoiceNo}
              onChange={e => setInvoiceNo(e.target.value)}
              placeholder="可留空，后续拿到票号再补填"
            />
          </div>

          <div className="space-y-1">
            <Label htmlFor={`${idPrefix}-remark`}>备注（选填）</Label>
            <Input
              id={`${idPrefix}-remark`}
              value={remark}
              onChange={e => setRemark(e.target.value)}
              placeholder="如：普票 / 专票 / 邮寄单号"
            />
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" disabled={isPending} onClick={onClose}>取消</Button>
          <Button disabled={isPending || withTax <= 0} onClick={handleSubmit}>
            {isPending ? '处理中…' : request.current ? '核对并按原内容重试' : '确认登记'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ─── 轻量手工录入/编辑发票弹窗（发票记录 Tab 用） ─────────────────────────────────
function LedgerEditDialog({
  open,
  invoiceType,
  edit,
  request,
  onClose,
}: {
  open: boolean
  invoiceType: 1 | 2
  edit: Invoice | null
  request: CreateRequest
  onClose: () => void
}) {
  const idPrefix = useId()
  const { mutate: createInv } = request
  const { mutate: updateInv, isPending: updating } = useUpdateInvoice()
  const isPending = updating || (!edit && (request.isPending || request.check.isPending))

  const [partyName, setPartyName] = useState('')
  const [withTaxStr, setWithTaxStr] = useState('')
  const [taxRate, setTaxRate] = useState('0.13')
  const [invoiceDate, setInvoiceDate] = useState(() => todayYmd())
  const [invoiceNo, setInvoiceNo] = useState('')
  const [sourceNo, setSourceNo] = useState('')
  const [remark, setRemark] = useState('')

  useEffect(() => {
    if (!open) return
    if (edit) {
      setPartyName(edit.partyName)
      setWithTaxStr(String(edit.amountWithTax))
      setTaxRate(String(edit.taxRate))
      setInvoiceDate(formatDisplayDate(edit.invoiceDate, '') || todayYmd())
      setInvoiceNo(edit.invoiceNo || '')
      setSourceNo(edit.sourceNo || '')
      setRemark(edit.remark || '')
    } else {
      setPartyName('')
      setWithTaxStr('')
      setTaxRate('0.13')
      setInvoiceDate(todayYmd())
      setInvoiceNo('')
      setSourceNo('')
      setRemark('')
    }
  }, [open, edit, invoiceType])

  const withTax = round2(Number(withTaxStr) || 0)
  const rate = Number(taxRate) || 0
  const rates = edit && !TAX_RATES.includes(edit.taxRate) ? [edit.taxRate, ...TAX_RATES] : TAX_RATES
  // 原票可能逐行舍入，修改备注或票号时不能重新按整票倒算。
  const original = edit && rate === edit.taxRate && withTax === edit.amountWithTax ? edit : null
  const taxAmount = original?.taxAmount ?? round2(withTax - withTax / (1 + rate))
  const noTax = original?.amountNoTax ?? round2(withTax - taxAmount)

  function submit() {
    if (!partyName.trim()) { toast.error(`请填写${invoiceType === 2 ? '客户' : '供应商'}名称`); return }
    if (withTax === 0) { toast.error('请填写非 0 的开票金额'); return }
    const payload: CreateInvoiceParams = {
      invoiceType: edit?.invoiceType ?? invoiceType,
      invoiceNo: invoiceNo.trim() || null,
      partyName: partyName.trim(),
      amountNoTax: noTax,
      taxRate: rate,
      taxAmount,
      amountWithTax: withTax,
      invoiceDate,
      sourceNo: sourceNo.trim() || null,
      // 旧服务将 null 解释为沿用原备注，清空原内容需要明确传空串。
      remark: remark.trim() || (edit?.remark ? '' : null),
      ...(edit ? { revision: edit.revision } : {}),
    }
    if (edit) {
      updateInv({ id: edit.id, d: payload }, { onSuccess: () => { toast.success('发票已更新'); onClose() } })
    } else {
      createInv(payload, { onSuccess: () => { toast.success('发票已登记'); onClose() } })
    }
  }

  return (
    <Dialog open={open} onOpenChange={v => { if (!v && !isPending) onClose() }}>
      <DialogContent className="fc-form-dialog max-w-lg">
        <DialogHeader description="轻量登记发票记录；填写关联单号时会自动计入该订单的已开/收票金额。">
          <DialogTitle>{edit ? '编辑发票记录' : (invoiceType === 2 ? '手动登记销项发票' : '手动登记进项发票')}</DialogTitle>
        </DialogHeader>
        <div className="fc-form-dialog-body space-y-3 py-1">
          {!edit && <InvoiceNotice request={request} label="登记发票" onConfirmed={onClose} />}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`${idPrefix}-party`}>{invoiceType === 2 ? '客户名称 *' : '供应商名称 *'}</Label>
              <Input id={`${idPrefix}-party`} value={partyName} onChange={e => setPartyName(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${idPrefix}-src`}>关联单号（选填）</Label>
              <Input id={`${idPrefix}-src`} value={sourceNo} onChange={e => setSourceNo(e.target.value)} placeholder={invoiceType === 2 ? '如 SO2026...' : '如 PC2026...'} />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${idPrefix}-amt`}>价税合计 *</Label>
              <Input id={`${idPrefix}-amt`} type="number" step="0.01" value={withTaxStr} onChange={e => setWithTaxStr(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${idPrefix}-rate`}>税率</Label>
              <Select value={taxRate} onValueChange={setTaxRate}>
                <SelectTrigger id={`${idPrefix}-rate`} className="h-9"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {rates.map(r => <SelectItem key={r} value={String(r)}>{formatRate(r)}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${idPrefix}-date`}>开票日期 *</Label>
              <DatePicker id={`${idPrefix}-date`} value={invoiceDate} onChange={setInvoiceDate} disabled={isPending} />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${idPrefix}-no`}>发票号码（选填）</Label>
              <Input id={`${idPrefix}-no`} value={invoiceNo} onChange={e => setInvoiceNo(e.target.value)} placeholder="可留空" />
            </div>
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${idPrefix}-remark`}>备注（选填）</Label>
            <Input id={`${idPrefix}-remark`} value={remark} onChange={e => setRemark(e.target.value)} />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" disabled={isPending} onClick={onClose}>取消</Button>
          <Button disabled={isPending || !partyName.trim() || withTax === 0} onClick={submit}>
            {isPending ? '处理中…' : !edit && request.current ? '核对并按原内容重试' : '保存'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ─── 主页面：采购/销售发票开票跟踪工作台 ───────────────────────────────────────
export default function InvoiceTrackingPage() {
  const qc = useQueryClient()
  const companyId = useCompanyStore(s => s.companyId)
  const session = useAuthStore(s => s.sessionGeneration)
  const endpoint = useSyncExternalStore(subscribeApiClientBaseURL, getApiClientBaseRevision)
  const userId = useAuthStore(s => s.user?.id)
  const { can } = usePermission()
  const canView = can(PERMISSIONS.INVOICE_VIEW)
  useEffect(() => {
    if (canView) return
    qc.removeQueries({ queryKey: ['acct-invoices'] })
    qc.removeQueries({ queryKey: ['acct-invoice-order-tracking'] })
  }, [canView, qc])
  if (!canView) return null
  return <InvoiceWorkspace key={`${endpoint}:${companyId}:${userId}:${session}:${can(PERMISSIONS.INVOICE_MANAGE)}`} />
}

function InvoiceSearch({ scope, fields, value, onChange }: {
  scope: '销售发票' | '采购发票' | '发票记录'
  fields: string
  value: string
  onChange: (value: string) => void
}) {
  const id = useId()
  return (
    <FormField id={id} label={<>搜索<span className="max-lg:sr-only">{scope}</span></>}
      description={`可检索字段为${fields}`}
      className="flex flex-wrap items-center gap-2 space-y-0 [&>p]:sr-only">
      {field => <Input {...field} type="search" className={scope === '发票记录' ? 'h-9 w-60' : 'h-9 w-44'}
        placeholder={fields} title={fields} value={value} onChange={e => onChange(e.target.value)} />}
    </FormField>
  )
}

function InvoiceWorkspace() {
  const navigate = useNavigate()
  const { can } = usePermission()
  const canManage = can(PERMISSIONS.INVOICE_MANAGE)

  const [tab, setTab] = useState<WorkbenchTab>('sale')

  // ── 订单开票跟踪筛选态 ──
  const [statusFilter, setStatusFilter] = useState<'' | OrderInvoiceStatus>('')
  const [keyword, setKeyword] = useState('')
  const [accountId, setAccountId] = useState<number | ''>('')
  const [includeUnpaid, setIncludeUnpaid] = useState(false)
  const [page, setPage] = useState(1)
  const [selectedIds, setSelectedIds] = useState<number[]>([])
  const [registerOrders, setRegisterOrders] = useState<OrderInvoiceTrackingRow[]>([])

  // ── 发票记录 Tab 筛选态 ──
  const [ledgerType, setLedgerType] = useState<1 | 2>(2)
  const [ledgerKeyword, setLedgerKeyword] = useState('')
  const [ledgerEditOpen, setLedgerEditOpen] = useState(false)
  const [ledgerEditTarget, setLedgerEditTarget] = useState<Invoice | null>(null)
  const [redFlushTarget, setRedFlushTarget] = useState<Invoice | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<Invoice | null>(null)

  const isOrderTab = tab === 'sale' || tab === 'purchase'
  const direction: 'sale' | 'purchase' = tab === 'purchase' ? 'purchase' : 'sale'
  const isSale = direction === 'sale'

  const trackingQuery = useOrderInvoiceTracking(
    {
      direction,
      status: statusFilter,
      includeUnpaid,
      accountId,
      keyword: keyword.trim() || undefined,
      page,
      pageSize: PAGE_SIZE,
    },
    isOrderTab,
  )
  const { mutate: toggleExempt } = useSetOrderInvoiceExempt()

  const ledgerQuery = useInvoices(
    tab === 'ledger'
      ? { invoiceType: ledgerType, keyword: ledgerKeyword.trim() || undefined, page: 1, pageSize: PAGE_SIZE }
      : { invoiceType: ledgerType, page: 1, pageSize: 1 },
  )
  const creation = useCreateInvoice(() => {
    setRegisterOrders([])
    setSelectedIds([])
    if (!ledgerEditTarget) setLedgerEditOpen(false)
  })
  const statusChange = useChangeInvoiceStatus(() => {
    if (redFlushTarget?.id === statusChange.current?.invoiceId) setRedFlushTarget(null)
  })
  const { mutate: changeStatus, isPending: redFlushing } = statusChange
  const { mutate: deleteInvoice, isPending: deleting } = useDeleteInvoice()

  const trackingData = trackingQuery.data
  const orderRows = useMemo(() => trackingData?.list ?? [], [trackingData?.list])
  const invoiceAccounts = trackingData?.invoiceAccounts ?? []
  const summary = trackingData?.summary

  // 切换 Tab 时重置多选与分页
  const switchTab = useCallback((next: WorkbenchTab) => {
    setTab(next)
    setStatusFilter('')
    setPage(1)
    setSelectedIds([])
  }, [])

  const selectedRows = useMemo(
    () => orderRows.filter(r => selectedIds.includes(r.orderId)),
    [orderRows, selectedIds],
  )
  const canMergeSelected = useMemo(() => {
    if (selectedRows.length < 2) return false
    const parties = new Set(selectedRows.map(r => r.partyName))
    return parties.size === 1
  }, [selectedRows])

  function toggleRowSelect(row: OrderInvoiceTrackingRow) {
    setSelectedIds(prev => (prev.includes(row.orderId) ? prev.filter(id => id !== row.orderId) : [...prev, row.orderId]))
  }

  function handleOpenMerge() {
    if (!canMergeSelected) {
      toast.error(`请勾选同一${isSale ? '客户' : '供应商'}的 2 张及以上订单进行合并${isSale ? '开票' : '收票'}`)
      return
    }
    setRegisterOrders(selectedRows)
  }

  const orderColumns: TableColumn<OrderInvoiceTrackingRow>[] = [
    ...(canManage ? [{
      key: 'select',
      title: '',
      width: 52, minWidth: 52,
      render: (_v: unknown, r: OrderInvoiceTrackingRow) => (
        <input
          type="checkbox"
          aria-label={`选择订单 ${r.orderNo}`}
          className="accent-primary"
          disabled={r.invoiceExempt}
          checked={selectedIds.includes(r.orderId)}
          onChange={() => toggleRowSelect(r)}
        />
      ),
    }] : []),
    {
      key: 'orderNo',
      title: isSale ? '销售单号' : '采购单号',
      width: 148,
      render: (_v, r) => (
        <div>
          <div className="font-mono text-xs font-medium">{r.orderNo}</div>
          <div className="text-[11px] text-muted-foreground tabular-nums">{r.orderDate || '—'}</div>
        </div>
      ),
    },
    {
      key: 'partyName',
      title: isSale ? '客户' : '供应商',
      width: 118, minWidth: 118,
      render: (_v, r) => <span className="whitespace-normal [overflow-wrap:anywhere]">{r.partyName}</span>,
    },
    {
      key: 'accountNames',
      title: isSale ? '收款开票账户' : '付款收票账户',
      width: 124,
      render: (_v, r) => (
        r.accountNames
          ? <span className="text-xs text-foreground">{r.accountNames}</span>
          : <span className="text-xs text-muted-foreground">{r.invoicedAmount > 0 ? '提前开票(未打款)' : '未走指定账户'}</span>
      ),
    },
    {
      key: 'orderTotal',
      title: '订单总额',
      width: 102,
      align: 'right',
      render: (_v, r) => <span className="tabular-nums text-muted-foreground">¥{amount(r.orderTotal)}</span>,
    },
    {
      key: 'designatedPaid',
      title: isSale ? '指定户已收' : '指定户已付',
      width: 108,
      align: 'right',
      render: (_v, r) => (
        <span className="tabular-nums font-medium">
          {r.designatedPaid > 0 ? `¥${amount(r.designatedPaid)}` : '—'}
        </span>
      ),
    },
    {
      key: 'invoicedAmount',
      title: isSale ? '已开票' : '已收票',
      width: 102,
      align: 'right',
      render: (_v, r) => <span className="tabular-nums text-success-ink">¥{amount(r.invoicedAmount)}</span>,
    },
    {
      key: 'remainingAmount',
      title: isSale ? '待开票' : '待收票',
      width: 102,
      align: 'right',
      render: (_v, r) => (
        <span className={`tabular-nums font-semibold ${r.remainingAmount > 0 ? 'text-warning-ink' : 'text-muted-foreground'}`}>
          ¥{amount(r.remainingAmount)}
        </span>
      ),
    },
    {
      key: 'invoiceStatus',
      title: '状态',
      width: 90,
      render: (_v, r) => {
        const meta = statusMeta(direction, r.invoiceStatus)
        return <SoftStatusLabel label={meta.label} tone={meta.tone} />
      },
    },
    {
      key: 'invoiceNos',
      title: '发票号码',
      width: 124,
      render: (_v, r) => (
        r.invoiceNos.length
          ? <span className="font-mono text-xs text-doc-code-muted">{r.invoiceNos.join('、')}</span>
          : <span className="text-xs text-muted-foreground">{r.invoiceCount > 0 ? `已登记 ${r.invoiceCount} 笔(无票号)` : '—'}</span>
      ),
    },
    {
      key: 'actions',
      title: '操作',
      width: 140,
      render: (_v, r) => {
        if (!canManage) return null
        if (r.invoiceExempt) {
          return (
            <Button
              size="sm"
              variant="outline"
              onClick={() => toggleExempt({ direction, orderId: r.orderId, exempt: false }, {
                onSuccess: () => toast.success('已恢复跟踪'),
              })}
            >
              恢复跟踪
            </Button>
          )
        }
        const actionLabel = isSale ? '登记开票' : '登记收票'
        return (
          <TableActionsMenu menuHeading={r.orderNo}
            primaryLabel={r.invoiceStatus === 'billed' ? (isSale ? '补开' : '补录') : actionLabel}
            primaryVariant="outline"
            onPrimaryClick={() => setRegisterOrders([r])}
            items={[
              {
                label: isSale ? '标记无需开票' : '标记无需收票',
                onClick: () => toggleExempt({ direction, orderId: r.orderId, exempt: true }, {
                  onSuccess: () => {
                    setSelectedIds(prev => prev.filter(id => id !== r.orderId))
                    toast.success(isSale ? '已标记为无需开票' : '已标记为无需收票')
                  },
                }),
              },
            ]}
          />
        )
      },
    },
  ]

  const ledgerColumns: TableColumn<Invoice>[] = [
    { key: 'invoiceNo', title: '发票号码', width: 180, render: (_v, r) => <span className="font-mono text-xs text-doc-code-muted">{r.invoiceNo || '未填票号'}</span> },
    { key: 'partyName', title: ledgerType === 2 ? '客户' : '供应商', minWidth: 140, render: (_v, r) => <span className="whitespace-normal [overflow-wrap:anywhere]">{r.partyName}</span> },
    { key: 'sourceNo', title: '关联单号', width: 160, render: (_v, r) => <span className="font-mono text-xs">{r.sourceNo || '—'}</span> },
    { key: 'amountWithTax', title: '价税合计', width: 120, align: 'right', render: (_v, r) => <span className="tabular-nums font-medium">¥{amount(r.amountWithTax)}</span> },
    { key: 'taxRate', title: '税率', width: 72, align: 'right', render: (_v, r) => <span className="tabular-nums">{formatRate(r.taxRate)}</span> },
    { key: 'taxAmount', title: '税额', width: 100, align: 'right', render: (_v, r) => <span className="tabular-nums text-muted-foreground">¥{amount(r.taxAmount)}</span> },
    { key: 'invoiceDate', title: '开票日期', width: 118, render: (_v, r) => <span className="tabular-nums">{formatDisplayDate(r.invoiceDate, '')}</span> },
    { key: 'status', title: '状态', width: 88, render: (_v, r) => {
      const meta = ledgerStatusMeta(r)
      return <SoftStatusLabel label={meta.label} tone={meta.tone} />
    } },
    { key: 'remark', title: '备注', minWidth: 120, render: (_v, r) => <span className="text-xs text-muted-foreground">{r.remark || '—'}</span> },
    { key: 'actions', title: '操作', width: 128, render: (_v, r) => {
      if (!canManage) return null
      const isRed = (r.invoiceType === 2 && r.status === 2) || (r.invoiceType === 1 && r.status === 4)
      if (isRed) return null
      return (
        <TableActionsMenu menuHeading={r.invoiceNo || r.sourceNo || `#${r.id}`}
          primaryLabel={r.status === 1 ? '编辑' : '红冲'}
          primaryVariant="outline"
          onPrimaryClick={() => {
            if (r.status === 1) { setLedgerEditTarget(r); setLedgerEditOpen(true) }
            else setRedFlushTarget(r)
          }}
          items={[
            ...(r.status === 1 ? [
              { label: '作废/红冲', destructive: true, afterMenuClose: true, onClick: () => setRedFlushTarget(r) },
              { label: '删除', destructive: true, separatorBefore: true, afterMenuClose: true, onClick: () => setDeleteTarget(r) },
            ] : []),
          ]}
        />
      )
    } },
  ]

  const ledgerList = ledgerQuery.data?.list ?? []
  const ledgerTotal = ledgerQuery.data?.pagination?.total ?? 0

  return (
    <div className="space-y-4">
      <PageHeader
        title="发票管理"
        description="按指定收付款账户（如对公基本户）自动跟踪采购收票与销售开票进度。"
        actions={
          <div className="flex flex-wrap gap-2">
            {isOrderTab && canManage && selectedIds.length >= 2 && (
              <Button variant="secondary" onClick={handleOpenMerge}>
                {isSale ? `合并开票（${selectedIds.length} 单）` : `合并收票（${selectedIds.length} 单）`}
              </Button>
            )}
            {tab === 'ledger' && canManage && (
              <Button onClick={() => { setLedgerEditTarget(null); setLedgerEditOpen(true) }}>
                手动登记{ledgerType === 2 ? '销项' : '进项'}发票
              </Button>
            )}
            <Button variant="outline" onClick={() => navigate('/finance/accounts')}>
              配置开票账户
            </Button>
          </div>
        }
      />

      {!registerOrders.length && !ledgerEditOpen && <InvoiceNotice request={creation} label="登记发票" />}
      <InvoiceNotice request={statusChange} label="发票状态变更" />

      {/* 顶部三视图切换 */}
      <div className="fc-underline-tabs" role="tablist" aria-label="发票视图">
        {([
          { k: 'sale', l: '销售开票' },
          { k: 'purchase', l: '采购收票' },
          { k: 'ledger', l: '发票记录' },
        ] as const).map(t => (
          <button
            key={t.k}
            type="button"
            role="tab"
            aria-selected={tab === t.k}
            className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            onClick={() => switchTab(t.k)}
          >
            {t.l}
          </button>
        ))}
      </div>

      {isOrderTab ? (
        <>
          {!trackingQuery.isLoading && !trackingQuery.isError && invoiceAccounts.length === 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning-border bg-warning-surface px-4 py-2.5 text-sm">
              <span>
                尚未指定开票账户。配置后自动跟踪对应订单，也可勾选下方“{isSale ? '包含未收款订单' : '包含未付款订单'}”手动查找。
              </span>
            </div>
          )}

          {summary && !trackingQuery.isError && (
            <SummaryStrip items={[
              { label: isSale ? '应开票总额' : '应收票总额', value: `¥${amount(summary.targetTotal)}` },
              { label: isSale ? '已开票' : '已收票', value: `¥${amount(summary.invoicedTotal)}` },
              { label: isSale ? '待开票余额' : '待收票余额', value: `¥${amount(summary.remainingTotal)}` },
              { label: isSale ? '待开票订单' : '待收票订单', value: `${summary.unbilledCount + summary.partialCount} 单` },
            ]} />
          )}

          <div className="flex flex-wrap items-center justify-between gap-3">
            <OrderStatusFilter
              variant="segmented"
              label="开票状态筛选"
              value={statusFilter}
              options={[
                { value: '', label: `全部（${summary?.totalCount ?? 0}）` },
                { value: 'unbilled', label: `${isSale ? '未开票' : '未收票'}（${summary?.unbilledCount ?? 0}）` },
                { value: 'partial', label: `${isSale ? '部分开票' : '部分收票'}（${summary?.partialCount ?? 0}）` },
                { value: 'billed', label: `${isSale ? '已开齐' : '已收齐'}（${summary?.billedCount ?? 0}）` },
                { value: 'exempt', label: `${isSale ? '无需开票' : '无需收票'}（${summary?.exemptCount ?? 0}）` },
              ]}
              onChange={v => { setStatusFilter(v as '' | OrderInvoiceStatus); setPage(1); setSelectedIds([]) }}
            />

            <div className="flex flex-wrap items-center gap-2">
              {invoiceAccounts.length > 0 && (
                <Select
                  value={accountId ? String(accountId) : '__all__'}
                  onValueChange={v => { setAccountId(v === '__all__' ? '' : Number(v)); setPage(1); setSelectedIds([]) }}
                >
                  <SelectTrigger className="h-9 w-44"><SelectValue placeholder="全部开票账户" /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__all__">全部开票账户</SelectItem>
                    {invoiceAccounts.map(a => <SelectItem key={a.id} value={String(a.id)}>{a.name}</SelectItem>)}
                  </SelectContent>
                </Select>
              )}
              <InvoiceSearch scope={isSale ? '销售发票' : '采购发票'}
                fields={`单号 / ${isSale ? '客户' : '供应商'} / 发票号`}
                value={keyword} onChange={next => { setKeyword(next); setPage(1) }} />
              <label className="flex cursor-pointer items-center gap-1.5 whitespace-nowrap text-xs text-muted-foreground select-none">
                <input
                  type="checkbox"
                  className="accent-primary"
                  checked={includeUnpaid}
                  onChange={e => { setIncludeUnpaid(e.target.checked); setPage(1); setSelectedIds([]) }}
                />
                包含未{isSale ? '收' : '付'}款订单（先票后款）
              </label>
            </div>
          </div>

          {trackingQuery.isError ? (
            <QueryErrorState title="开票跟踪加载失败" error={trackingQuery.error} onRetry={() => void trackingQuery.refetch()} />
          ) : (
            <DataTable
              fluid
              virtualized
              scrollLabel="订单开票跟踪表"
              columns={orderColumns}
              data={orderRows}
              loading={trackingQuery.isLoading}
              isFetching={trackingQuery.isFetching}
              rowKey="orderId"
              emptyText={
                includeUnpaid
                  ? `暂无符合条件的${isSale ? '销售' : '采购'}订单`
                  : `暂无走指定账户的${isSale ? '销售' : '采购'}订单（如需提前登记未打款订单，可勾选右上角「包含未${isSale ? '收' : '付'}款订单」）`
              }
              columnStorageKey={`invoice-order-tracking-${direction}`}
            />
          )}

          {!trackingQuery.isError && !trackingQuery.isLoading && trackingData && (
            <ListSummary total={trackingData.pagination.total} unit="单" loaded={orderRows.length} />
          )}
        </>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <OrderStatusFilter
              variant="segmented"
              label="发票方向"
              value={String(ledgerType)}
              options={[
                { value: '2', label: '销项发票（销售开出）' },
                { value: '1', label: '进项发票（采购收到）' },
              ]}
              onChange={v => setLedgerType(Number(v) as 1 | 2)}
            />
            <InvoiceSearch scope="发票记录" fields="发票号码 / 往来单位 / 关联单号"
              value={ledgerKeyword} onChange={setLedgerKeyword} />
          </div>

          {ledgerQuery.isError ? (
            <QueryErrorState title="发票记录加载失败" error={ledgerQuery.error} onRetry={() => void ledgerQuery.refetch()} />
          ) : (
            <DataTable
              fluid
              virtualized
              scrollLabel="发票记录表"
              columns={ledgerColumns}
              data={ledgerList}
              loading={ledgerQuery.isLoading}
              isFetching={ledgerQuery.isFetching}
              rowKey="id"
              emptyText="暂无发票记录"
              columnStorageKey={`invoice-ledger-${ledgerType}`}
            />
          )}

          {!ledgerQuery.isError && !ledgerQuery.isLoading && (
            <ListSummary total={ledgerTotal} unit="张" loaded={ledgerList.length} />
          )}
        </>
      )}

      <QuickRegisterDialog
        request={creation}
        open={registerOrders.length > 0}
        direction={direction}
        orders={registerOrders}
        onClose={() => { creation.dismiss(); setRegisterOrders([]); setSelectedIds([]) }}
      />

      <LedgerEditDialog
        request={creation}
        open={ledgerEditOpen}
        invoiceType={ledgerEditTarget ? (ledgerEditTarget.invoiceType as 1 | 2) : ledgerType}
        edit={ledgerEditTarget}
        onClose={() => { creation.dismiss(); setLedgerEditOpen(false); setLedgerEditTarget(null) }}
      />

      <ConfirmDialog
        open={canManage && !!redFlushTarget}
        variant="destructive"
        title={`作废/红冲发票「${redFlushTarget?.invoiceNo || `#${redFlushTarget?.id}`}」`}
        description="确认后该发票将标记为已红冲，对应订单的已开/收票金额将自动扣回。"
        confirmText={redFlushTarget && statusChange.current?.invoiceId === redFlushTarget.id ? '核对后按原操作重试' : '确认红冲'}
        loading={redFlushing || statusChange.check.isPending}
        onConfirm={() => {
          if (!redFlushTarget) return
          changeStatus({ id: redFlushTarget.id, invoiceType: redFlushTarget.invoiceType, action: 'redFlush' }, {
            onSuccess: () => { toast.success('已红冲'); setRedFlushTarget(null) },
            onError: () => setRedFlushTarget(null),
          })
        }}
        onCancel={() => setRedFlushTarget(null)}
      />

      <ConfirmDialog
        open={canManage && !!deleteTarget}
        variant="destructive"
        title={`删除发票记录「${deleteTarget?.invoiceNo || `#${deleteTarget?.id}`}」`}
        description="删除后该发票记录将从台账移除，对应订单的待开/收票金额会自动恢复。"
        confirmText="确认删除"
        loading={deleting}
        onConfirm={() => {
          if (!deleteTarget) return
          deleteInvoice(deleteTarget.id, {
            onSuccess: () => { toast.success('已删除'); setDeleteTarget(null) },
          })
        }}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  )
}
