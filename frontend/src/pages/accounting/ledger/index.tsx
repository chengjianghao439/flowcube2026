import { PeriodPicker } from '@/components/shared/PeriodPicker'
import { Button } from '@/components/ui/button'
import { amount } from '@/lib/format'
import { FilterCard } from '@/components/shared/FilterCard'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { EmptyState } from '@/components/shared/EmptyState'
import { ReportTable } from '@/components/shared/ReportTable'
/**
 * 总账 / 试算平衡（文档 10 · Phase 2）
 * 科目余额表：期初/本期发生/期末，借贷两栏；底部合计 + 借贷平衡指示。点科目看明细账。
 * 前端不算会计（余额方向/平衡一律以接口为准）。
 */
import { useId, useState } from 'react'
import { Scale, FileText } from 'lucide-react'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import PageHeader from '@/components/shared/PageHeader'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { cn } from '@/lib/utils'
import { toast } from '@/lib/toast'
import { downloadExport } from '@/lib/exportDownload'
import { isLedgerPeriod, useTrialBalance, useAccountLedger, useAuxLedger } from '@/hooks/useLedger'
import { useVoucher } from '@/hooks/useVouchers'
import { beijingPeriod, formatDisplayDate } from '@/lib/dateTime'

// 统一走 lib/format 的 amount（会计口径：千分位 + 两位小数、不带 ¥）
const m = amount
const cell = (v: number) => (v ? m(v) : '')

function QuickVoucherDialog({ voucherId, onClose }: { voucherId: number | null; onClose: () => void }) {
  const { data: v, isLoading } = useVoucher(voucherId)
  return (
    <Dialog open={!!voucherId} onOpenChange={o => { if (!o) onClose() }}>
      <DialogContent className="fc-form-dialog sm:max-w-4xl">
        <DialogHeader description="由明细账穿透查看对应记账凭证。">
          <DialogTitle>记账凭证 {v?.voucherNo ?? ''}</DialogTitle>
        </DialogHeader>
        <div className="fc-form-dialog-body space-y-3">
          {isLoading || !v ? <div className="py-6 text-center text-sm text-muted-foreground">加载中…</div> : (
            <>
              <div className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-3">
                <div><span className="text-muted-foreground">日期：</span>{formatDisplayDate(v.voucherDate, '')}</div>
                <div><span className="text-muted-foreground">来源：</span>{v.sourceTypeName}</div>
                <div><span className="text-muted-foreground">单号：</span>{v.sourceNo || '—'}</div>
              </div>
              <div className="overflow-x-auto rounded-lg border border-border/60">
                <ReportTable className="w-full text-sm">
                  <thead className="text-muted-foreground">
                    <tr>
                      <th className="px-3 py-2 text-left">摘要</th>
                      <th className="px-3 py-2 text-left">科目</th>
                      <th className="px-3 py-2 text-left">往来</th>
                      <th className="px-3 py-2 text-right">借方</th>
                      <th className="px-3 py-2 text-right">贷方</th>
                    </tr>
                  </thead>
                  <tbody>
                    {v.entries?.map(e => (
                      <tr key={e.id} className="border-t border-border/40">
                        <td className="px-3 py-2">{e.summary || '—'}</td>
                        <td className="px-3 py-2"><span className="font-mono text-doc-code-muted">{e.accountCode}</span> {e.accountName}</td>
                        <td className="px-3 py-2 text-muted-foreground">{e.auxName || '—'}</td>
                        <td className="px-3 py-2 text-right tabular-nums">{e.direction === 1 ? m(e.amount) : ''}</td>
                        <td className="px-3 py-2 text-right tabular-nums">{e.direction === 2 ? m(e.amount) : ''}</td>
                      </tr>
                    ))}
                  </tbody>
                </ReportTable>
              </div>
            </>
          )}
        </div>
        <DialogFooter><Button variant="outline" onClick={onClose}>关闭</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function LedgerDialog({ accountId, code, name, period, auxName, onClose }: { accountId: number | null; code?: string; name?: string; period: string; auxName?: string | null; onClose: () => void }) {
  const { data, isLoading, isError, error, refetch } = useAccountLedger(accountId, period, auxName ? { auxName } : undefined)
  const [drillVoucherId, setDrillVoucherId] = useState<number | null>(null)
  return (
    <>
    <Dialog open={!!accountId} onOpenChange={o => { if (!o) onClose() }}>
      <DialogContent className="fc-form-dialog sm:max-w-5xl">
        <DialogHeader description={isLoading ? <span role="status">加载中…</span> : '核对科目逐笔发生额与余额，点击凭证号可穿透查看记账凭证。'}><DialogTitle>明细账 · {code} {name}{auxName ? ` · ${auxName}` : ''} <span className="text-sm font-normal text-muted-foreground">（{period}）</span></DialogTitle></DialogHeader>
        <div className="fc-form-dialog-body space-y-4">
          {isError ? <div role="alert"><QueryErrorState title="明细账加载失败" error={error} onRetry={() => void refetch()} compact /></div> : data && (
            <div className="overflow-x-auto rounded-lg border border-border/60">
              <ReportTable className="w-full text-sm">
                <thead className="sticky top-0 text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 text-left font-medium">日期</th>
                    <th className="px-3 py-2 text-left font-medium">凭证号</th>
                    <th className="px-3 py-2 text-left font-medium">摘要</th>
                    <th className="px-3 py-2 text-right font-medium">借方</th>
                    <th className="px-3 py-2 text-right font-medium">贷方</th>
                    <th className="px-3 py-2 text-right font-medium">余额</th>
                  </tr>
                </thead>
                <tbody>
                  <tr className="border-t border-border/40 bg-muted/20">
                    <td className="px-3 py-2 text-muted-foreground" colSpan={5}>期初余额</td>
                    <td className="px-3 py-2 text-right tabular-nums">{m(data.openingBalance)}</td>
                  </tr>
                  {data.list.map((e, i) => (
                    <tr key={i} className="border-t border-border/40">
                      <td className="px-3 py-2 whitespace-nowrap tabular-nums">{formatDisplayDate(e.voucherDate, '')}</td>
                      <td className="px-3 py-2 font-mono text-doc-code-muted">
                        <button type="button" className="underline-offset-2 hover:text-primary hover:underline" onClick={() => setDrillVoucherId(e.voucherId)}>
                          {e.voucherNo}
                        </button>
                      </td>
                      <td className="px-3 py-2">{e.summary || '—'}{e.auxName ? <span className="text-muted-foreground"> · {e.auxName}</span> : ''}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{cell(e.debit)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{cell(e.credit)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{m(e.balance)}</td>
                    </tr>
                  ))}
                  <tr className="border-t-2 border-border bg-muted/30 font-medium">
                    <td className="px-3 py-2" colSpan={5}>期末余额</td>
                    <td className="px-3 py-2 text-right tabular-nums">{m(data.closingBalance)}</td>
                  </tr>
                </tbody>
              </ReportTable>
            </div>
          )}
        </div>
        <DialogFooter><Button variant="outline" onClick={onClose}>关闭</Button></DialogFooter>
      </DialogContent>
    </Dialog>
    <QuickVoucherDialog voucherId={drillVoucherId} onClose={() => setDrillVoucherId(null)} />
    </>
  )
}

export default function LedgerPage() {
  const [period, setPeriod] = useState(beijingPeriod)
  const [view, setView] = useState<'trial' | 'aux'>('trial')
  const [auxCode, setAuxCode] = useState('1122')
  const periodId = useId()
  const validPeriod = isLedgerPeriod(period)
  const { data, isLoading, isError, error, refetch } = useTrialBalance(period)
  const auxQ = useAuxLedger(period, auxCode, view === 'aux')
  const [detail, setDetail] = useState<{ accountId: number; code?: string; name?: string; auxName?: string | null } | null>(null)
  const list = data?.list ?? []
  const t = data?.totals

  return (
    <div>
      <PageHeader title="总账与试算平衡"
        description="核对科目期初、本期发生与期末余额，支持往来辅助核算与凭证穿透。"
        actions={validPeriod ? (
          <Button variant="outline" onClick={() => {
            downloadExport('/accounting/reports/export', { type: view === 'aux' ? 'aux-ledger' : 'trial-balance', period, ...(view === 'aux' ? { accountCode: auxCode } : {}) })
              .catch(e => toast.error((e as Error).message))
          }}>导出 Excel</Button>
        ) : undefined}
      />

      <FilterCard className="mb-4">
        <ToggleGroup type="single" aria-label="账簿视图" value={view} onValueChange={v => { if (v === 'trial' || v === 'aux') setView(v) }}>
          <ToggleGroupItem value="trial">试算平衡表</ToggleGroupItem>
          <ToggleGroupItem value="aux">往来辅助余额表</ToggleGroupItem>
        </ToggleGroup>
        {view === 'aux' && (
          <Select value={auxCode} onValueChange={setAuxCode}>
            <SelectTrigger className="h-9 w-44"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="1122">1122 应收账款</SelectItem>
              <SelectItem value="2202">2202 应付账款</SelectItem>
              <SelectItem value="1221">1221 其他应收款</SelectItem>
            </SelectContent>
          </Select>
        )}
        <label htmlFor={periodId} className="text-sm text-muted-foreground">会计期间</label>
        <PeriodPicker
          id={periodId}
          value={period}
          onChange={setPeriod}
          allowRawInput
          aria-invalid={!validPeriod || undefined}
          aria-describedby={!validPeriod ? `${periodId}-error` : undefined}
        />
        {!validPeriod && <p id={`${periodId}-error`} role="alert" className="text-xs text-destructive-ink">请输入六位会计期间（YYYYMM），月份为 01–12。</p>}
        {view === 'trial' && validPeriod && !isError && data && (
          <span className="ml-2 flex items-center gap-2">
            {data.balanced.period && data.balanced.closing
              ? <SoftStatusLabel label="试算平衡" tone="success" />
              : <SoftStatusLabel label="不平衡" tone="danger" />}
          </span>
        )}
      </FilterCard>

      {view === 'aux' && validPeriod && (
        auxQ.isError ? <div role="alert"><QueryErrorState title="往来辅助余额表加载失败" error={auxQ.error} onRetry={() => void auxQ.refetch()} compact /></div> : (
          <div className="card-base overflow-x-auto p-0">
            <ReportTable className="w-full text-sm">
              <thead>
                <tr className="border-b border-border bg-muted/40 text-xs text-muted-foreground">
                  <th className="px-3 py-2 text-left font-medium">往来单位</th>
                  <th className="px-3 py-2 text-right font-medium">期初余额</th>
                  <th className="px-3 py-2 text-right font-medium">本期借方</th>
                  <th className="px-3 py-2 text-right font-medium">本期贷方</th>
                  <th className="px-3 py-2 text-right font-medium">期末余额</th>
                </tr>
              </thead>
              <tbody>
                {auxQ.isLoading ? (
                  <tr><td colSpan={5} role="status" className="py-10 text-center text-muted-foreground">加载中…</td></tr>
                ) : !(auxQ.data?.list?.length) ? (
                  <tr><td colSpan={5} className="py-10 text-center text-muted-foreground">该科目本期间暂无往来发生额</td></tr>
                ) : auxQ.data.list.map((r, idx) => (
                  <tr key={idx} className="border-b border-border/40 hover:bg-primary/5">
                    <td className="px-3 py-2">
                      <button type="button" className="hover:text-primary hover:underline"
                        onClick={() => auxQ.data && setDetail({ accountId: auxQ.data.account.id, code: auxQ.data.account.code, name: auxQ.data.account.name, auxName: r.auxName })}>
                        {r.auxName}
                      </button>
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums">{m(r.opening)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{cell(r.periodDebit)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{cell(r.periodCredit)}</td>
                    <td className="px-3 py-2 text-right tabular-nums font-medium">{m(r.closing)}</td>
                  </tr>
                ))}
              </tbody>
              {auxQ.data && auxQ.data.list.length > 0 && (
                <tfoot>
                  <tr className="border-t-2 border-border bg-muted/30 font-medium">
                    <td className="px-3 py-2">合计</td>
                    <td className="px-3 py-2 text-right tabular-nums">{m(auxQ.data.totals.opening)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{m(auxQ.data.totals.periodDebit)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{m(auxQ.data.totals.periodCredit)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{m(auxQ.data.totals.closing)}</td>
                  </tr>
                </tfoot>
              )}
            </ReportTable>
          </div>
        )
      )}

      {view === 'trial' && validPeriod && isError && <div role="alert"><QueryErrorState title="试算平衡表加载失败" error={error} onRetry={() => void refetch()} compact /></div>}
      {view === 'trial' && validPeriod && !isError && <div className="card-base overflow-x-auto p-0">
        <ReportTable className="w-full text-sm">
          <thead>
            <tr className="border-b border-border bg-muted/40 text-xs text-muted-foreground">
              <th rowSpan={2} className="px-3 py-2 text-left font-medium">科目</th>
              <th rowSpan={2} className="px-3 py-2 text-left font-medium">类别</th>
              <th colSpan={2} className="px-3 py-1.5 text-center font-medium">期初余额</th>
              <th colSpan={2} className="px-3 py-1.5 text-center font-medium">本期发生</th>
              <th colSpan={2} className="px-3 py-1.5 text-center font-medium">期末余额</th>
            </tr>
            <tr className="border-b border-border bg-muted/40 text-xs text-muted-foreground">
              <th className="px-3 py-1.5 text-right font-medium">借方</th>
              <th className="px-3 py-1.5 text-right font-medium">贷方</th>
              <th className="px-3 py-1.5 text-right font-medium">借方</th>
              <th className="px-3 py-1.5 text-right font-medium">贷方</th>
              <th className="px-3 py-1.5 text-right font-medium">借方</th>
              <th className="px-3 py-1.5 text-right font-medium">贷方</th>
            </tr>
          </thead>
          <tbody>
            {isLoading ? (
              <tr><td colSpan={8} role="status" className="py-12 text-center text-sm text-muted-foreground">加载中…</td></tr>
            ) : list.length === 0 ? (
              <tr><td colSpan={8} className="p-0"><EmptyState compact icon={<Scale className="h-8 w-8" />} title="该期间暂无发生额" description="先在「记账凭证」生成本期凭证" /></td></tr>
            ) : list.map(r => (
              <tr key={r.accountId} className={`group border-b border-border/40 hover:bg-primary/5 ${r.isLeaf ? '' : 'bg-muted/15'}`}>
                <td className="px-3 py-2">
                  <button type="button" className="flex items-center gap-1.5 rounded-sm text-left hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => setDetail({ accountId: r.accountId, code: r.code, name: r.name })} title="查看明细账">
                    <span className="font-mono text-doc-code-muted">{r.code}</span>
                    <span className={r.isLeaf ? '' : 'font-semibold'}>{r.name}</span>
                    <FileText className="h-3 w-3 opacity-0 transition-opacity group-hover:opacity-60" />
                  </button>
                </td>
                <td className="px-3 py-2"><SoftStatusLabel label={r.categoryName.replace(/\(.*\)/, '')} tone="info" /></td>
                <td className="border-l border-border/40 px-3 py-2 text-right tabular-nums">{cell(r.openingDebit)}</td>
                <td className="px-3 py-2 text-right tabular-nums">{cell(r.openingCredit)}</td>
                <td className="border-l border-border/40 px-3 py-2 text-right tabular-nums">{cell(r.periodDebit)}</td>
                <td className="px-3 py-2 text-right tabular-nums">{cell(r.periodCredit)}</td>
                <td className="border-l border-border/40 px-3 py-2 text-right tabular-nums">{cell(r.closingDebit)}</td>
                <td className="px-3 py-2 text-right tabular-nums">{cell(r.closingCredit)}</td>
              </tr>
            ))}
          </tbody>
          {t && list.length > 0 && (
            <tfoot>
              <tr className="border-t-2 border-border bg-muted/30 font-medium">
                <td className="px-3 py-2" colSpan={2}>合计</td>
                <td className={cn('border-l border-border/40 px-3 py-2 text-right tabular-nums')}>{m(t.openingDebit)}</td>
                <td className="px-3 py-2 text-right tabular-nums">{m(t.openingCredit)}</td>
                <td className={cn('border-l border-border/40 px-3 py-2 text-right tabular-nums', t.periodDebit !== t.periodCredit && 'text-destructive-ink')}>{m(t.periodDebit)}</td>
                <td className={cn('px-3 py-2 text-right tabular-nums', t.periodDebit !== t.periodCredit && 'text-destructive-ink')}>{m(t.periodCredit)}</td>
                <td className={cn('border-l border-border/40 px-3 py-2 text-right tabular-nums', t.closingDebit !== t.closingCredit && 'text-destructive-ink')}>{m(t.closingDebit)}</td>
                <td className={cn('px-3 py-2 text-right tabular-nums', t.closingDebit !== t.closingCredit && 'text-destructive-ink')}>{m(t.closingCredit)}</td>
              </tr>
            </tfoot>
          )}
        </ReportTable>
      </div>}

      <LedgerDialog accountId={detail?.accountId ?? null} code={detail?.code} name={detail?.name} auxName={detail?.auxName} period={period} onClose={() => setDetail(null)} />
    </div>
  )
}
