import TableActionsMenu, { type TableActionItem } from '@/components/shared/TableActionsMenu'
import { OrderStatusFilter } from '@/components/shared/OrderStatusFilter'
import ListSummary from '@/components/shared/ListSummary'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { DatePicker } from '@/components/shared/DatePicker'
import { amount } from '@/lib/format'
import { ReportTable } from '@/components/shared/ReportTable'
/**
 * 记账凭证（文档 10 · Phase 1）
 *
 * 凭证由 voucher-engine 从既有业务事实全量重算生成（幂等、借贷平衡、只读业务表）。本页提供：
 * 列表筛选、详情（借贷分录）、一键「生成本期凭证」、导出（通用/金蝶）、手工凭证录入、红字冲销。
 * 前端不复制任何会计规则（借贷方向/金额/勾稽一律以接口为准）。
 */

import { useId, useMemo, useRef, useState } from 'react'
import { QueryChips } from '@/components/shared/QueryChips'
import { Plus, Trash2, CheckCircle2, AlertTriangle } from 'lucide-react'
import { PeriodPicker } from '@/components/shared/PeriodPicker'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from '@/components/ui/dropdown-menu'
import PageHeader from '@/components/shared/PageHeader'
import DataTable from '@/components/shared/DataTable'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import { cn } from '@/lib/utils'
import { toast } from '@/lib/toast'
import { todayYmd, beijingPeriod, formatDisplayDate } from '@/lib/dateTime'
import { downloadExport } from '@/lib/exportDownload'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { useNavigate } from 'react-router-dom'
import { useWorkspaceStore } from '@/store/workspaceStore'
import {
  useVouchers, useVoucher, useReconciliation,
  useGenerateVouchers, useCreateManualVoucher, useReverseVoucher, useDeleteVoucher,
  useApproveVoucher, useUnapproveVoucher, useRenumberVouchers,
} from '@/hooks/useVouchers'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { getOpeningBalancesApi, saveOpeningBalancesApi } from '@/api/accounting'
import { useCompanyQueryKey } from '@/hooks/useCompanyQueryKey'
import { useAccountFlat } from '@/hooks/useAccounts'
import type { TableColumn } from '@/types'
import {
  VOUCHER_STATUS_LABELS, VOUCHER_SOURCE_OPTIONS,
  type Voucher, type ManualEntryInput,
} from '@/types/accounting'
import VoucherQueryDialog, { type VoucherQueryValues } from './VoucherQueryDialog'

const VOUCHER_STATUS_OPTIONS = [
  { value: '', label: '全部凭证' },
  ...Object.entries(VOUCHER_STATUS_LABELS).map(([value, label]) => ({ value, label })),
]

const PAGE_SIZE = 20
const fmtDate = (v: string) => formatDisplayDate(v, '')
const voucherSourceLabel = ({ sourceType, sourceTypeName }: Pick<Voucher, 'sourceType' | 'sourceTypeName'>) =>
  (sourceTypeName && sourceTypeName !== sourceType ? sourceTypeName : VOUCHER_SOURCE_OPTIONS.find(o => o.value === sourceType)?.label) || '来源待核'
const statusTone = (s: number) => (s === 3 ? 'danger' : s === 2 ? 'active' : 'success')

// ─── 勾稽对账卡片 ─────────────────────────────────────────────────────────────
function ReconciliationCard() {
  const { data, isError, error, refetch } = useReconciliation()
  const { can } = usePermission()
  const navigate = useNavigate()
  const addTab = useWorkspaceStore(s => s.addTab)
  // 勾稽报出的未入账应付，入口在账款侧（现结）与对账侧（月结）——从凭证页直接过去核对
  const openPayables = (path: string, title: string) => { addTab({ key: path, title, path }); navigate(path) }
  const items = data?.items ?? []
  const unposted = data?.unpostedLedger
  if (isError) return <QueryErrorState compact title="勾稽核对加载失败" error={error} onRetry={() => void refetch()} />
  if (!items.length) return null
  // 三项都平 ≠ 账就对了：非单据应付（运费/手工）在没有凭证来源时会同时从凭证侧和业务侧消失，
  // 三项因此显示为平。所以「未入账应付 > 0」必须独立于三项结果单独提示——否则页面给出的是
  // 全绿的假安心，而漏掉的正是这笔负债。
  const unpostedTotal = Number(unposted?.total ?? 0)
  const unclassified = Number(unposted?.unclassified ?? 0)
  const unclassifiedCount = Number(unposted?.unclassifiedCount ?? 0)
  const uncovered = Number(unposted?.uncovered ?? 0)
  const uncoveredCount = Number(unposted?.uncoveredCount ?? 0)
  return (
    <div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {items.map(it => (
          <div key={it.name} className={cn('card-base p-3', !it.matched && 'border-warning/40')}>
            <div className="flex items-center justify-between">
              <span className="text-xs text-muted-foreground">{it.name}</span>
              {it.matched
                ? <SoftStatusLabel label="勾稽一致" tone="success" />
                : <SoftStatusLabel label="有差异" tone="warning" />}
            </div>
            <div className="mt-2 flex items-center gap-2 text-sm">
              {it.matched
                ? <CheckCircle2 className="h-4 w-4 text-success-ink" />
                : <AlertTriangle className="h-4 w-4 text-warning-ink" />}
              <span className="tabular-nums">凭证 {amount(it.voucher)}</span>
              <span className="text-muted-foreground tabular-nums">/ 业务 {amount(it.business)}</span>
              {!it.matched && <span className="text-warning-ink tabular-nums">差 {amount(it.diff)}</span>}
            </div>
          </div>
        ))}
      </div>
      {(data?.inventoryReconciliation || data?.fundBalanceReconciliation) && (
        <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
          {data.inventoryReconciliation && (
            <div className={cn('card-base p-3', !data.inventoryReconciliation.matched && 'border-warning/40')}>
              <div className="flex items-center justify-between">
                <span className="text-xs text-muted-foreground">{data.inventoryReconciliation.name || '1405 存货总账对账'}</span>
                {data.inventoryReconciliation.matched
                  ? <SoftStatusLabel label="账实一致" tone="success" />
                  : <SoftStatusLabel label="有差异" tone="warning" />}
              </div>
              <div className="mt-2 flex items-center gap-2 text-sm tabular-nums">
                {data.inventoryReconciliation.matched
                  ? <CheckCircle2 className="h-4 w-4 text-success-ink" />
                  : <AlertTriangle className="h-4 w-4 text-warning-ink" />}
                <span>总账 {amount(data.inventoryReconciliation.voucher)}</span>
                <span className="text-muted-foreground">/ 存货实盘 {amount(data.inventoryReconciliation.business)}</span>
                {!data.inventoryReconciliation.matched && <span className="text-warning-ink">差 {amount(data.inventoryReconciliation.diff)}</span>}
              </div>
            </div>
          )}
          {data.fundBalanceReconciliation && (
            <div className={cn('card-base p-3', !data.fundBalanceReconciliation.matched && 'border-warning/40')}>
              <div className="flex items-center justify-between">
                <span className="text-xs text-muted-foreground">{data.fundBalanceReconciliation.name || '1001+1002 资金账户余额勾稽'}</span>
                {data.fundBalanceReconciliation.matched
                  ? <SoftStatusLabel label="账实一致" tone="success" />
                  : <SoftStatusLabel label="有差异" tone="warning" />}
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-2 text-sm tabular-nums">
                {data.fundBalanceReconciliation.matched
                  ? <CheckCircle2 className="h-4 w-4 text-success-ink" />
                  : <AlertTriangle className="h-4 w-4 text-warning-ink" />}
                <span>总账 {amount(data.fundBalanceReconciliation.ledgerBalance)}</span>
                <span className="text-muted-foreground">/ 账户余额 {amount(data.fundBalanceReconciliation.accountBalance)}</span>
                {!data.fundBalanceReconciliation.matched && <span className="text-warning-ink">差 {amount(data.fundBalanceReconciliation.diff)}</span>}
              </div>
              {!data.fundBalanceReconciliation.matched && (data.fundBalanceReconciliation.openingFundTotal !== 0 || data.fundBalanceReconciliation.adjustFlowNet !== 0) && (
                <div className="mt-1 text-xs text-muted-foreground tabular-nums">
                  参考拆解：资金账户期初 {amount(data.fundBalanceReconciliation.openingFundTotal)}，余额调整流水净额 {amount(data.fundBalanceReconciliation.adjustFlowNet)}（可通过「期初建账」补齐 1001/1002 期初）
                </div>
              )}
            </div>
          )}
        </div>
      )}
      {data?.supplierRefunds && <div className="mt-3 card-base p-3 text-sm space-y-1">
        <div className="font-medium">供应商退款</div>
        <div className="tabular-nums">实际回款 {data.supplierRefunds.cashAmount4} / 按分计算的凭证金额 {data.supplierRefunds.projectedAmount2} / 舍入差 {data.supplierRefunds.roundingDifference4}</div>
        <div className="tabular-nums">净已付 {data.supplierRefunds.netPaid4} / 账款已付 {data.supplierRefunds.currentPaid4} / 差 {data.supplierRefunds.paidDifference4}</div>
        <div className="text-muted-foreground">净已付为原正付款减已收到供应商退款；采购总额仍沿原毛额口径。{!data.supplierRefunds.matched && `有 ${data.supplierRefunds.mismatchedPaymentCount ?? '部分'} 笔账款不一致，请逐笔财务核对。`}</div>
      </div>}
      {unpostedTotal > 0 && (
        <div role="alert" className="mt-3 card-base border-warning/40 p-3">
          <div className="flex items-center justify-between">
            <span className="text-xs text-muted-foreground">未入账应付（运费结算 / 手工录入）</span>
            <SoftStatusLabel label="待处理" tone="warning" />
          </div>
          <div className="mt-2 flex items-start gap-2 text-sm">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning-ink" />
            <div className="space-y-1">
              <div className="text-warning-ink tabular-nums">尚有 {amount(unpostedTotal)} 应付未入账</div>
              {unclassified > 0 && (
                <div className="text-muted-foreground tabular-nums">
                  其中 {amount(unclassified)}（{unclassifiedCount} 笔）是历史记录未分类：缺借方科目，
                  系统不猜科目，需财务确认科目后走补录通道
                </div>
              )}
              {uncovered > 0 && (
                <div className="text-muted-foreground tabular-nums">
                  其中 {amount(uncovered)}（{uncoveredCount} 笔）已有借方科目、但凭证净额没盖住：
                  若还没生成过凭证，点上方「生成本期凭证」即入账（重复生成不会重复记账）；
                  若已生成过，则可能是被红字冲销或只记了一部分，需查凭证后补记
                </div>
              )}
              {/* 报出来的是「哪一笔」查不到，就得指到能查的地方去：现结在账款页、月结在对账页 */}
              {can(PERMISSIONS.PAYMENT_VIEW) && (
                <div className="flex flex-wrap items-center gap-2 pt-0.5">
                  <span className="text-muted-foreground">去核对：</span>
                  <Button size="sm" variant="outline" onClick={() => openPayables('/payments/payable', '现结供应商账款')}>
                    现结供应商账款
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => openPayables('/reports/reconciliation/payable', '月结供应商对账')}>
                    月结供应商对账
                  </Button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

// ─── 生成本期凭证弹窗 ─────────────────────────────────────────────────────────
function GenerateDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const periodId = useId()
  const [period, setPeriod] = useState(beijingPeriod())
  const [allPeriods, setAllPeriods] = useState(false)
  const { mutate: gen, isPending } = useGenerateVouchers()
  function submit() {
    gen(allPeriods ? null : period, {
      onSuccess: (s) => {
        toast.success(`生成完成：新增 ${s.created} · 更新 ${s.updated} · 未变 ${s.unchanged}`)
        onClose()
      },
    })
  }
  return (
    <Dialog open={open} onOpenChange={v => { if (!v && !isPending) onClose() }}>
      <DialogContent className="fc-form-dialog sm:max-w-xl">
        <DialogHeader description={<>{<>
            从采购结算/销售收入成本/收付款/费用报销/退货/盘点/运费结算/手工应付等业务事实全量重算生成凭证。可反复执行，重复生成不会产生多余凭证。
          </>}</>}><DialogTitle>生成本期凭证</DialogTitle></DialogHeader>
        <div className="fc-form-dialog-body space-y-4 py-1">

          <div className="space-y-1.5">
            <Label htmlFor={periodId}>会计期间（YYYYMM）</Label>
            <div>
              <PeriodPicker
                id={periodId}
                value={period}
                onChange={setPeriod}
                placeholder="如 202608"
                disabled={isPending || allPeriods}
                aria-label="会计期间"
              />
            </div>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={allPeriods} onChange={e => setAllPeriods(e.target.checked)} className="accent-primary" disabled={isPending} />
            生成/重算全部期间
          </label>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={isPending}>取消</Button>
          <Button onClick={submit} disabled={isPending || (!allPeriods && period.length !== 6)}>
            {isPending ? '生成中…' : '开始生成'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ─── 凭证详情弹窗 ─────────────────────────────────────────────────────────────
function DetailDialog({ id, onClose }: { id: number | null; onClose: () => void }) {
  const { data: v, isLoading, isError, error, refetch } = useVoucher(id)
  return (
    <Dialog open={!!id} onOpenChange={o => { if (!o) onClose() }}>
      <DialogContent className="fc-form-dialog sm:max-w-6xl">
        <DialogHeader description={!isError && (isLoading || !v) ? <span role="status">加载中…</span> : '核对凭证分录、来源与状态。'}>
          <DialogTitle className="flex items-center gap-2">
            凭证 {!isError && v?.voucherNo}
            {v && !isError && <SoftStatusLabel label={VOUCHER_STATUS_LABELS[v.status]} tone={statusTone(v.status)} />}
            {!isError && v?.isReversal === 1 && <SoftStatusLabel label="红字" tone="danger" />}
          </DialogTitle>
        </DialogHeader>
        <div className="fc-form-dialog-body space-y-4">
          {isError ? <QueryErrorState compact error={error} onRetry={() => void refetch()} /> : isLoading || !v ? null : (
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
                <div className="tabular-nums"><span className="text-muted-foreground">日期：</span>{fmtDate(v.voucherDate)}</div>
                <div title={v.sourceType}><span className="text-muted-foreground">来源：</span>{voucherSourceLabel(v)}</div>
                <div className="col-span-2"><span className="text-muted-foreground">来源单号：</span>{v.sourceNo || '—'}</div>
                <div className="col-span-2 sm:col-span-4"><span className="text-muted-foreground">摘要：</span>{v.summary || '—'}</div>
              </div>
              <div className="overflow-x-auto rounded-lg border border-border/60">
                <ReportTable className="w-full text-sm">
                  <thead className="text-muted-foreground">
                    <tr>
                      <th className="px-3 py-2 text-left font-medium">摘要</th>
                      <th className="px-3 py-2 text-left font-medium">科目</th>
                      <th className="px-3 py-2 text-left font-medium">往来</th>
                      <th className="px-3 py-2 text-right font-medium">借方</th>
                      <th className="px-3 py-2 text-right font-medium">贷方</th>
                    </tr>
                  </thead>
                  <tbody>
                    {v.entries?.map(e => (
                      <tr key={e.id} className="border-t border-border/40">
                        <td className="px-3 py-2">{e.summary || '—'}</td>
                        <td className="px-3 py-2"><span className="font-mono text-doc-code-muted">{e.accountCode}</span> {e.accountName}</td>
                        <td className="px-3 py-2 text-muted-foreground">{e.auxName || '—'}</td>
                        <td className="px-3 py-2 text-right tabular-nums">{e.direction === 1 ? amount(e.amount) : ''}</td>
                        <td className="px-3 py-2 text-right tabular-nums">{e.direction === 2 ? amount(e.amount) : ''}</td>
                      </tr>
                    ))}
                    <tr className="border-t-2 border-border bg-muted/20 font-medium">
                      <td className="px-3 py-2" colSpan={3}>合计</td>
                      <td className="px-3 py-2 text-right tabular-nums">{amount(v.totalDebit)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{amount(v.totalCredit)}</td>
                    </tr>
                  </tbody>
                </ReportTable>
              </div>
            </div>
          )}
        </div>
        <DialogFooter>
          {v && !isError && <Button variant="outline" onClick={() => window.print()}>打印凭证</Button>}
          <Button variant="outline" onClick={onClose}>关闭</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ─── 手工凭证录入弹窗 ─────────────────────────────────────────────────────────
type Row = { accountId: number | null; direction: number; amount: string; summary: string; auxName: string }
const emptyRow = (direction = 1): Row => ({ accountId: null, direction, amount: '', summary: '', auxName: '' })

function ManualDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const titleRef = useRef<HTMLHeadingElement>(null)
  const fieldId = useId()
  const { data: accounts = [] } = useAccountFlat({ onlyLeaf: true, onlyActive: true })
  const { mutate: create, isPending } = useCreateManualVoucher()
  const [voucherDate, setVoucherDate] = useState(() => todayYmd())
  const [summary, setSummary] = useState('')
  const [rows, setRows] = useState<Row[]>([emptyRow(1), emptyRow(2)])

  function reset() {
    setVoucherDate(todayYmd()); setSummary(''); setRows([emptyRow(1), emptyRow(2)])
  }
  function setRow(i: number, patch: Partial<Row>) { setRows(rs => rs.map((r, idx) => idx === i ? { ...r, ...patch } : r)) }

  const debit = rows.filter(r => r.direction === 1).reduce((s, r) => s + (Number(r.amount) || 0), 0)
  const credit = rows.filter(r => r.direction === 2).reduce((s, r) => s + (Number(r.amount) || 0), 0)
  const balanced = Math.abs(debit - credit) < 0.005 && debit > 0
  const complete = rows.every(r => r.accountId && Number(r.amount) > 0)

  function submit() {
    const acctMap = new Map(accounts.map(a => [a.id, a]))
    const entries: ManualEntryInput[] = rows.map(r => {
      const acct = r.accountId ? acctMap.get(r.accountId) : null
      const auxName = r.auxName.trim() || null
      return {
        accountId: r.accountId as number,
        direction: r.direction,
        amount: Number(r.amount),
        summary: r.summary || null,
        ...(acct?.auxType === 1 && auxName ? { auxType: 1, auxName } : {}),
      }
    })
    create({ voucherDate, summary: summary || null, entries }, {
      onSuccess: (res) => { toast.success(`手工凭证 ${res.voucherNo} 已创建`); reset(); onClose() },
    })
  }

  return (
    <Dialog open={open} onOpenChange={v => { if (!v && !isPending) onClose() }}>
      <DialogContent className="fc-form-dialog sm:max-w-6xl" onOpenAutoFocus={event => {
        event.preventDefault()
        titleRef.current?.focus()
      }}>
        <DialogHeader>
          <DialogTitle ref={titleRef} tabIndex={-1}>手工凭证录入</DialogTitle>
        </DialogHeader>
        <div className="fc-form-dialog-body space-y-4 desktop-entry-controls">
          <div className="space-y-3 py-1">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <Label htmlFor={`${fieldId}-date`}>记账日期 *</Label>
                <DatePicker id={`${fieldId}-date`} value={voucherDate} onChange={setVoucherDate} disabled={isPending} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={`${fieldId}-summary`}>摘要</Label>
                <Input id={`${fieldId}-summary`} value={summary} onChange={e => setSummary(e.target.value)} placeholder="整张凭证摘要（选填）" disabled={isPending} />
              </div>
            </div>

            <div className="space-y-2">
              {rows.map((r, i) => (
                <div key={i} className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
                  <Select value={r.accountId ? String(r.accountId) : ''} onValueChange={val => setRow(i, { accountId: Number(val) })} disabled={isPending}>
                    <SelectTrigger className="h-9 min-w-[180px] flex-1" aria-label={`第 ${i + 1} 行科目`}><SelectValue placeholder="选择科目" /></SelectTrigger>
                    <SelectContent>
                      {accounts.map(a => <SelectItem key={a.id} value={String(a.id)}>{a.code} {a.name}</SelectItem>)}
                    </SelectContent>
                  </Select>
                  <Select value={String(r.direction)} onValueChange={val => setRow(i, { direction: Number(val) })} disabled={isPending}>
                    <SelectTrigger className="h-9 w-20" aria-label={`第 ${i + 1} 行借贷方向`}><SelectValue /></SelectTrigger>
                    <SelectContent><SelectItem value="1">借</SelectItem><SelectItem value="2">贷</SelectItem></SelectContent>
                  </Select>
                  <Input type="number" value={r.amount} onChange={e => setRow(i, { amount: e.target.value })}
                    placeholder="金额" aria-label={`第 ${i + 1} 行金额`} className="w-32 text-right tabular-nums" disabled={isPending} />
                  <Input value={r.summary} onChange={e => setRow(i, { summary: e.target.value })}
                    placeholder="行摘要" aria-label={`第 ${i + 1} 行摘要`} className="w-36" disabled={isPending} />
                  {accounts.find(a => a.id === r.accountId)?.auxType === 1 && (
                    <Input value={r.auxName} onChange={e => setRow(i, { auxName: e.target.value })}
                      placeholder="往来单位" aria-label={`第 ${i + 1} 行往来单位`} className="w-32" disabled={isPending} />
                  )}
                  <Button variant="ghost" size="sm" className="h-9 w-9 p-0 text-muted-foreground hover:text-destructive-ink" aria-label="删除本行分录"
                    onClick={() => setRows(rs => rs.length > 2 ? rs.filter((_, idx) => idx !== i) : rs)} disabled={isPending || rows.length <= 2}>
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
              ))}
              <Button variant="outline" size="sm" onClick={() => setRows(rs => [...rs, emptyRow(rs.length % 2 === 0 ? 1 : 2)])} disabled={isPending}>
                <Plus className="mr-1 h-3.5 w-3.5" />添加分录
              </Button>
            </div>

            <div className="flex items-center justify-end gap-4 rounded-md bg-muted/30 px-3 py-2 text-sm">
              <span>借方合计 <span className="tabular-nums font-medium">{amount(debit)}</span></span>
              <span>贷方合计 <span className="tabular-nums font-medium">{amount(credit)}</span></span>
              {balanced
                ? <SoftStatusLabel label="借贷平衡" tone="success" />
                : <SoftStatusLabel label="借贷不平" tone="danger" />}
            </div>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={isPending}>取消</Button>
          <Button onClick={submit} disabled={isPending || !balanced || !complete}>{isPending ? '保存中…' : '保存凭证'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ─── 期初建账余额弹窗 ─────────────────────────────────────────────────────────
function OpeningBalanceDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const qc = useQueryClient()
  const { data, isLoading } = useQuery({
    queryKey: useCompanyQueryKey(['acct-opening-balances']),
    queryFn: getOpeningBalancesApi,
    enabled: open,
  })
  const [edits, setEdits] = useState<Record<number, { d: string; c: string }>>({})
  const rows = data?.list ?? []
  const getVal = (id: number, field: 'd' | 'c', fallback: number) =>
    edits[id]?.[field] ?? (fallback ? String(fallback) : '')
  const setVal = (id: number, field: 'd' | 'c', v: string, row: { openingDebit: number; openingCredit: number }) =>
    setEdits(prev => ({
      ...prev,
      [id]: {
        d: field === 'd' ? v : (prev[id]?.d ?? (row.openingDebit ? String(row.openingDebit) : '')),
        c: field === 'c' ? v : (prev[id]?.c ?? (row.openingCredit ? String(row.openingCredit) : '')),
      },
    }))
  const totalDebit = rows.reduce((s, r) => s + (Number(getVal(r.accountId, 'd', r.openingDebit)) || 0), 0)
  const totalCredit = rows.reduce((s, r) => s + (Number(getVal(r.accountId, 'c', r.openingCredit)) || 0), 0)
  const balanced = Math.abs(totalDebit - totalCredit) < 0.005
  const saveMut = useMutation({
    mutationFn: () => saveOpeningBalancesApi(
      rows
        .map(r => ({
          accountId: r.accountId,
          openingDebit: Number(getVal(r.accountId, 'd', r.openingDebit)) || 0,
          openingCredit: Number(getVal(r.accountId, 'c', r.openingCredit)) || 0,
        }))
        .filter(it => it.openingDebit > 0 || it.openingCredit > 0),
    ),
    onSuccess: () => {
      toast.success('期初余额已保存')
      qc.invalidateQueries({ queryKey: ['acct-opening-balances'] })
      qc.invalidateQueries({ queryKey: ['acct-vouchers'] })
      qc.invalidateQueries({ queryKey: ['acct-ledger'] })
      onClose()
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : '保存失败'),
  })
  return (
    <Dialog open={open} onOpenChange={v => { if (!v && !saveMut.isPending) onClose() }}>
      <DialogContent className="fc-form-dialog sm:max-w-4xl">
        <DialogHeader description="录入建账期初余额（借贷必须平衡），自动联动试算平衡表与资产负债表年初数。">
          <DialogTitle>科目期初建账</DialogTitle>
        </DialogHeader>
        <div className="fc-form-dialog-body space-y-3">
          {isLoading ? <div className="py-8 text-center text-sm text-muted-foreground">加载中…</div> : (
            <div className="max-h-[55vh] overflow-y-auto rounded-lg border border-border/60">
              <ReportTable className="w-full text-sm">
                <thead className="sticky top-0 bg-muted/40 text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 text-left">科目</th>
                    <th className="px-3 py-2 text-right w-40">期初借方</th>
                    <th className="px-3 py-2 text-right w-40">期初贷方</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map(r => (
                    <tr key={r.accountId} className="border-t border-border/40">
                      <td className="px-3 py-1.5"><span className="font-mono text-doc-code-muted">{r.code}</span> {r.name}</td>
                      <td className="px-3 py-1.5">
                        <Input type="number" min="0" step="0.01" className="h-8 text-right tabular-nums"
                          value={getVal(r.accountId, 'd', r.openingDebit)}
                          onChange={e => setVal(r.accountId, 'd', e.target.value, r)} />
                      </td>
                      <td className="px-3 py-1.5">
                        <Input type="number" min="0" step="0.01" className="h-8 text-right tabular-nums"
                          value={getVal(r.accountId, 'c', r.openingCredit)}
                          onChange={e => setVal(r.accountId, 'c', e.target.value, r)} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </ReportTable>
            </div>
          )}
          <div className="flex items-center justify-end gap-4 rounded-md bg-muted/30 px-3 py-2 text-sm">
            <span>借方合计 <span className="tabular-nums font-medium">{amount(totalDebit)}</span></span>
            <span>贷方合计 <span className="tabular-nums font-medium">{amount(totalCredit)}</span></span>
            {balanced ? <SoftStatusLabel label="期初平衡" tone="success" /> : <SoftStatusLabel label={`差额 ${amount(totalDebit - totalCredit)}`} tone="danger" />}
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={saveMut.isPending}>取消</Button>
          <Button onClick={() => saveMut.mutate()} disabled={saveMut.isPending || !balanced}>{saveMut.isPending ? '保存中…' : '保存期初'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ─── 主页面 ───────────────────────────────────────────────────────────────────
export default function VouchersPage() {
  const { can } = usePermission()
  const canManage = can(PERMISSIONS.ACCOUNTING_VOUCHER_MANAGE)
  const canExport = can(PERMISSIONS.ACCOUNTING_VOUCHER_EXPORT)

  const [period, setPeriod] = useState('')
  const [sourceType, setSourceType] = useState('')
  const [status, setStatus] = useState('')
  const [keyword, setKeyword] = useState('')
  const [queryOpen, setQueryOpen] = useState(false)
  const query = useMemo(() => ({
    period: period || undefined, sourceType: sourceType || undefined,
    status: status ? Number(status) : undefined, keyword: keyword || undefined,
    page: 1, pageSize: PAGE_SIZE,
  }), [period, sourceType, status, keyword])
  const { data, isLoading, isFetching, isError, error, refetch } = useVouchers(query)
  const list = data?.list ?? []
  const total = data?.pagination?.total ?? 0

  // ── 查询弹窗筛选值 ──
  const initialQuery = useMemo(() => ({ period, sourceType, status, keyword }), [period, sourceType, status, keyword])
  function applyQuery(v: VoucherQueryValues) {
    setPeriod(v.period)
    setSourceType(v.sourceType)
    setStatus(v.status)
    setKeyword(v.keyword);
    setQueryOpen(false)
  }
  function clearAll() { setPeriod(''); setSourceType(''); setStatus(''); setKeyword(''); }

  // 当前生效筛选摘要（可逐项移除）
  const chips = [
    period && { key: 'period', label: `期间：${period}`, onRemove: () => setPeriod('') },
    sourceType && { key: 'sourceType', label: `来源：${VOUCHER_SOURCE_OPTIONS.find(o => o.value === sourceType)?.label ?? sourceType}`, onRemove: () => setSourceType('') },
    keyword && { key: 'keyword', label: `关键字：${keyword}`, onRemove: () => setKeyword('') },
  ].filter(Boolean) as { key: string; label: string; onRemove: () => void }[]

  const [genOpen, setGenOpen] = useState(false)
  const [manualOpen, setManualOpen] = useState(false)
  const [openingOpen, setOpeningOpen] = useState(false)
  const [detailId, setDetailId] = useState<number | null>(null)
  const [reverseTarget, setReverseTarget] = useState<Voucher | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<Voucher | null>(null)
  const { mutate: reverse, isPending: reversing } = useReverseVoucher()
  const { mutate: del, isPending: deleting } = useDeleteVoucher()
  const { mutate: approveVoucher } = useApproveVoucher()
  const { mutate: unapproveVoucher } = useUnapproveVoucher()
  const { mutate: renumberVouchers, isPending: renumbering } = useRenumberVouchers()

  function doExport(format: 'generic' | 'kingdee') {
    downloadExport('/accounting/vouchers/export', { ...(period ? { period } : {}), format })
      .catch(e => toast.error((e as Error).message))
  }

  const columns: TableColumn<Voucher>[] = [
    { key: 'voucherNo', title: '凭证号', width: 150, render: (_v, r) => <span className="font-mono text-doc-code-muted">{r.voucherNo}</span> },
    { key: 'voucherDate', title: '日期', width: 110, render: (_v, r) => <span className="tabular-nums">{fmtDate(r.voucherDate)}</span> },
    { key: 'sourceTypeName', title: '来源', width: 120, render: (_v, r) => <SoftStatusLabel label={voucherSourceLabel(r)} tone={r.sourceType === 'manual' ? 'draft' : 'info'} /> },
    { key: 'summary', title: '摘要', render: (_v, r) => <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere]">{r.summary || '—'}</span> },
    { key: 'totalDebit', title: '借方', width: 120, align: 'right', render: (_v, r) => <span className="tabular-nums">{amount(r.totalDebit)}</span> },
    { key: 'totalCredit', title: '贷方', width: 120, align: 'right', render: (_v, r) => <span className="tabular-nums">{amount(r.totalCredit)}</span> },
    { key: 'status', title: '状态', width: 100, render: (_v, r) => (
      <span className="flex items-center gap-1">
        <SoftStatusLabel label={VOUCHER_STATUS_LABELS[r.status]} tone={statusTone(r.status)} />
        {r.isReversal === 1 && <SoftStatusLabel label="红字" tone="danger" />}
      </span>
    ) },
    { key: 'actions', title: '操作', width: 140, render: (_v, row) => {
      const items: TableActionItem[] = []
      if (canManage && row.status === 1 && row.isReversal !== 1) {
        items.push({ label: '审核', onClick: () => approveVoucher(row.id, { onSuccess: () => toast.success(`凭证 ${row.voucherNo} 已审核`) }) })
      }
      if (canManage && row.status === 2) {
        items.push({ label: '反审核', onClick: () => unapproveVoucher(row.id, { onSuccess: () => toast.success(`凭证 ${row.voucherNo} 已反审核`) }) })
      }
      if (canManage && row.status !== 3 && row.isReversal !== 1) {
        items.push({ label: '冲销', destructive: true, afterMenuClose: true, onClick: () => setReverseTarget(row) })
      }
      if (canManage && row.sourceType === 'manual' && !row.isReversal && !row.reversedId && row.status === 1) {
        items.push({ label: '删除这张凭证', destructive: true, afterMenuClose: true, onClick: () => setDeleteTarget(row) })
      }
      return <TableActionsMenu rowLabel={row.voucherNo} primaryVariant="outline" primaryLabel="查看" onPrimaryClick={() => setDetailId(row.id)} items={items} />
    } },
  ]

  return (
    <div className="space-y-4">
      <PageHeader
        title="记账凭证"
        description="查看、生成、录入与导出记账凭证。"
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {canExport && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline">导出 Excel</Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onClick={() => doExport('generic')}>通用记账凭证 Excel（按期间）</DropdownMenuItem>
                  <DropdownMenuItem onClick={() => doExport('kingdee')}>金蝶 KIS 格式（按期间）</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            <Button variant="outline" onClick={() => setQueryOpen(true)}>查询</Button>
            {canManage && (
              <Button variant="outline" onClick={() => setOpeningOpen(true)}>期初建账</Button>
            )}
            {canManage && (
              <Button variant="outline" disabled={renumbering} onClick={() => {
                const targetPeriod = period || beijingPeriod()
                renumberVouchers(targetPeriod, { onSuccess: (r) => toast.success(`${targetPeriod} 期间断号整理完成，更新 ${r.updated} 张凭证`) })
              }}>整理断号</Button>
            )}
            {canManage && <Button variant="outline" onClick={() => setGenOpen(true)}>生成本期凭证</Button>}
            {canManage && <Button variant="default" onClick={() => setManualOpen(true)}>手工录入</Button>}
          </div>
        }
      />


      <ReconciliationCard />
      <div className="fc-filter-bar">
        <div className="sample-status-strip"><OrderStatusFilter label="凭证状态分类" value={status} options={VOUCHER_STATUS_OPTIONS} onChange={setStatus} /></div>
        {chips.length > 0 && (
          <div className="fc-filter-bar-filters">
            <QueryChips
              inline
              chips={chips.map(c => ({ key: c.key, text: c.label, onClear: c.onRemove }))}
              onClearAll={clearAll}
            />
          </div>
        )}
      </div>

      {isError ? <QueryErrorState error={error} onRetry={() => void refetch()} /> : <DataTable fluid virtualized scrollLabel="记账凭证表格" columns={columns} data={list} loading={isLoading} isFetching={isFetching} retainFocusedRow={!!(detailId || reverseTarget || deleteTarget)} emptyText="暂无凭证，点击「生成本期凭证」" columnStorageKey="acct-vouchers" />}

      {!isError && !isLoading && data && <ListSummary total={total} unit="张" loaded={data.list.length} truncated={Boolean((data as { truncated?: boolean }).truncated)} />}

      <GenerateDialog open={genOpen} onClose={() => setGenOpen(false)} />
      <ManualDialog open={manualOpen} onClose={() => setManualOpen(false)} />
      <OpeningBalanceDialog open={openingOpen} onClose={() => setOpeningOpen(false)} />
      <DetailDialog id={detailId} onClose={() => setDetailId(null)} />

      <VoucherQueryDialog
        open={queryOpen}
        initial={initialQuery}
        onClose={() => setQueryOpen(false)}
        onApply={applyQuery}
      />

      <ConfirmDialog
        open={!!reverseTarget}
        title={`冲销凭证「${reverseTarget?.voucherNo}」`}
        description="将生成一张借贷方向相反、金额相等的红字冲销凭证，原凭证标记为已冲销。原凭证不会被物理删除。"
        confirmText="确认冲销"
        loading={reversing}
        onConfirm={() => reverseTarget && reverse(reverseTarget.id, { onSuccess: () => { toast.success('已生成红字冲销凭证'); setReverseTarget(null) } })}
        onCancel={() => setReverseTarget(null)}
      />
      <ConfirmDialog
        open={!!deleteTarget}
        variant="destructive"
        title={`删除手工凭证「${deleteTarget?.voucherNo}」`}
        description="仅手工凭证可删除，自动生成的凭证请用冲销或重新生成。删除不可恢复。"
        confirmText="确认删除"
        loading={deleting}
        onConfirm={() => deleteTarget && del(deleteTarget.id, { onSuccess: () => { toast.success('已删除'); setDeleteTarget(null) } })}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  )
}
