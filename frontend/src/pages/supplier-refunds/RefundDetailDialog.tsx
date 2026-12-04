import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useWorkspaceStore } from '@/store/workspaceStore';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import DataTable from '@/components/shared/DataTable';
import { SoftStatusLabel } from '@/components/shared/StatusBadge';
import { QueryErrorState } from '@/components/shared/QueryErrorState';
import type { StatusTone } from '@/lib/statusTone';
import { useSupplierRefundOperation } from '@/hooks/useSupplierRefundOperation';
import { useSupplierRefundRead } from '@/hooks/useSupplierRefundRead';
import { mayRefund, refundCashLabel, refundCashMoney } from '@/lib/supplierRefundRecovery';
import { PERMISSIONS as P } from '@/lib/permission-codes';
import { SUPPLIER_REFUND_ACTION_RULES, SUPPLIER_REFUND_STATUS_NAME } from '@/generated/status';
import type { SupplierRefund } from '@/types/supplier-refund';
import { createRequestKey } from '@/lib/requestKey';
import { regenerateRefundApi } from '@/api/supplier-refunds';
import { RefundRecoveryPanel } from './RecoveryPanel';
function RefundAction({ kind, row, scope, ready }: {
    kind: 'confirm' | 'receive' | 'cancel';
    row: SupplierRefund;
    scope: ReturnType<typeof useSupplierRefundRead>;
    ready: boolean;
}) {
    const [open, setOpen] = useState(false), [reason, setReason] = useState(''), [operationUuid] = useState(() => crypto.randomUUID()), [requestKey] = useState(() => createRequestKey('supplier-' + kind));
    const right = kind === 'confirm' ? P.SUPPLIER_REFUND_CONFIRM : kind === 'receive' ? P.SUPPLIER_REFUND_RECEIVE : P.SUPPLIER_REFUND_CREATE;
    const allowed = () => scope.current() && ready && mayRefund(right) && SUPPLIER_REFUND_ACTION_RULES[kind].from.some(s => s === row.status) && (kind !== 'confirm' || row.confirmAllowed === true) && (kind === 'cancel' || refundCashMoney(row.amount) !== null && (row.allocations || []).every(a => refundCashMoney(a.amount) !== null));
    const write = useSupplierRefundOperation(`supplier-refund:${row.id}:${kind}`, scope.active, allowed);
    const label = kind === 'confirm' ? '确认退款单' : kind === 'receive' ? '登记实际已收到' : '取消退款单';
    async function submit() { if (!allowed())
        return; await write.submit({ kind, draftIdentity: `supplier-refund:${row.id}:${kind}`, refundId: row.id, path: `/supplier-refunds/${row.id}/${kind}`, action: `supplier.refund.${kind}.${row.id}`, operationUuid, requestKey, refundDate: row.refund_date, sourceFingerprint: row.source_fingerprint, source: { purchaseReturnId: row.purchase_return_id, purchaseOrderId: row.purchase_order_id, paymentRecordId: row.payment_record_id, supplierId: row.supplier_id, warehouseId: row.warehouse_id, incomeAccountId: row.income_account_id, amount: row.amount }, body: { operationUuid, ...(reason.trim() ? { reason: reason.trim() } : {}) } }); }
    const description = kind === 'confirm'
        ? '确认只冻结退款单与原付款分配，不登记收款，不动实物库存。'
        : kind === 'receive'
            ? `请确认银行款项实际已收到。按原单真实回款日 ${row.refund_date} 与收入账户登记 ${refundCashLabel(row.amount)}；原日期不能改为今天。业务保存与凭证核对分别显示。`
            : '仅草稿或待收退款可以取消并释放额度；已收到资金不能撤销。';
    return <section className={open ? 'w-full' : undefined}>
      {allowed() && !open && <Button type="button" variant={kind === 'cancel' ? 'outline' : 'outline'} className={kind === 'cancel' ? 'border-destructive/30 text-destructive-ink hover:bg-destructive/5' : undefined} disabled={write.busy || write.blocked} onClick={() => { if (allowed()) setOpen(true); }}>{label}</Button>}
      {open && scope.active && (
        <div className={`space-y-3 rounded-lg border p-4 ${kind === 'cancel' ? 'border-destructive/30 bg-destructive/5' : 'border-border bg-muted/20'}`}>
          <div className="space-y-1">
            <h3 className="text-sm font-semibold text-foreground">{label} <span className="text-doc-code">{row.refund_no}</span></h3>
            <p className="text-xs leading-5 text-muted-foreground">{description}</p>
          </div>
          <label className="block space-y-1.5 text-sm font-medium">
            <span>说明（选填）</span>
            <Input aria-label={`${label}说明`} disabled={write.busy || write.blocked} value={reason} maxLength={500} onChange={e => { if (scope.current()) setReason(e.target.value); }} />
          </label>
          {(write.pending || write.error) && <RefundRecoveryPanel write={write} />}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" size="sm" variant="outline" disabled={write.busy} onClick={() => { if (scope.current()) setOpen(false); }}>收起</Button>
            <Button type="button" size="sm" variant={kind === 'cancel' ? 'destructive' : 'default'} disabled={!allowed() || write.busy || write.blocked} onClick={() => void submit()}>
              {write.busy ? '处理中…' : kind === 'receive' ? '确认实际已收到' : kind === 'confirm' ? '确认冻结退款' : '确认取消退款'}
            </Button>
          </div>
        </div>
      )}
      {!open && (write.pending || write.error) && <div className="mt-2"><RefundRecoveryPanel write={write}/></div>}
      {write.result && <p role="status" className="mt-2 rounded-md border border-success/30 bg-success/5 px-3 py-2 text-sm text-success-ink">{kind === 'receive' ? '原回款已登记；凭证状态请重新读取合法详情核对' : kind === 'confirm' ? '原退款单已确认，尚未收款' : '原退款单已取消'}</p>}
    </section>;
}
export default function RefundDetailDialog({ row, ready, error, onRetry, onClose }: {
    row: SupplierRefund;
    ready: boolean;
    error?: unknown;
    onRetry?: () => void;
    onClose: () => void;
}) {
    const scope = useSupplierRefundRead(), [busy, setBusy] = useState(false), [voucher, setVoucher] = useState('');
    async function regenerate() { if (!scope.current() || !ready || row.status !== 3 || !mayRefund(P.ACCOUNTING_VOUCHER_MANAGE) || busy)
        return; setBusy(true); try {
        const result = await regenerateRefundApi(row.id, scope.config);
        if (!scope.current())
            return;
        setVoucher(result.status === 'generated' ? '凭证已生成' : result.status === 'notRequired' ? '零分投影已核对/无需分位凭证' : '回款已登记，凭证仍待核对');
    }
    catch (e) {
        if (scope.current())
            setVoucher(e instanceof Error ? e.message : '凭证待核对');
    }
    finally {
        if (scope.current())
            setBusy(false);
    } }
    const navigate = useNavigate();
    const status = SUPPLIER_REFUND_STATUS_NAME[row.status];
    return <Dialog open={scope.active} onOpenChange={v => { if (!v && scope.current()) onClose(); }}>
      <DialogContent className="fc-form-dialog sm:max-w-3xl">
        <DialogHeader description={<>{!error && !ready && <span role="status">详情重新核对中，已有输入保留，写动作暂停。 </span>}{scope.error && <span role="alert">{scope.error} </span>}{refundCashMoney(row.amount) === null && <span role="alert">历史退款含不足一分的尾差，请先核对；确认与登记暂停，原结果查询和可用取消动作保留。 </span>}退款与实物退货独立：此处不出库、不回冲退货数量，不登记负付款。</>}><DialogTitle>供应商退款 <span className="text-doc-code">{row.refund_no}</span></DialogTitle></DialogHeader>
        <div className="fc-form-dialog-body space-y-4">
          {error ? <QueryErrorState compact error={error} title="原退款详情核对失败" description="已有输入保留，写动作暂停。" onRetry={() => onRetry?.()} /> : null}
          <div className="flex flex-wrap items-center justify-between gap-3"><SoftStatusLabel label={status || '状态待核对'} tone={({ 1: 'draft', 2: 'active', 3: 'success', 4: 'danger' } as Record<number, StatusTone>)[row.status] || 'warning'} /><p className="text-sm">退款金额 <span className="ml-2 text-lg font-semibold tabular-nums">{refundCashLabel(row.amount)}</span></p></div>
          <dl className="grid gap-x-6 gap-y-3 border-y border-border py-4 text-sm sm:grid-cols-2">
            <div><dt className="text-xs text-muted-foreground">供应商</dt><dd className="mt-1 break-words">{row.supplier_name || '原单未记录供应商名称'}</dd></div>
            <div><dt className="text-xs text-muted-foreground">仓库</dt><dd className="mt-1">{row.warehouse_name || `原仓库 #${row.warehouse_id}`}</dd></div>
            <div><dt className="text-xs text-muted-foreground">原采购退货</dt><dd className="mt-1"><button type="button" className="text-doc-code text-primary underline underline-offset-2" onClick={() => { const p = `/returns/purchase/${row.purchase_return_id}`; useWorkspaceStore.getState().addTab({ key: p, path: p, title: row.purchase_return_no || `退货 #${row.purchase_return_id}` }); onClose(); navigate(p); }}>{row.purchase_return_no || `#${row.purchase_return_id}`}</button></dd></div>
            <div><dt className="text-xs text-muted-foreground">原采购</dt><dd className="mt-1"><button type="button" className="text-doc-code text-primary underline underline-offset-2" onClick={() => { const p = `/purchase/${row.purchase_order_id}`; useWorkspaceStore.getState().addTab({ key: p, path: p, title: row.purchase_order_no || `采购 #${row.purchase_order_id}` }); onClose(); navigate(p); }}>{row.purchase_order_no || `#${row.purchase_order_id}`}</button></dd></div>
            <div><dt className="text-xs text-muted-foreground">真实银行回款日</dt><dd className="mt-1 tabular-nums">{row.refund_date}</dd></div>
            <div><dt className="text-xs text-muted-foreground">收入账户</dt><dd className="mt-1">{row.income_account_name || `原账户 #${row.income_account_id}`}</dd></div>
            {row.remark && <div className="sm:col-span-2"><dt className="text-xs text-muted-foreground">退款事由</dt><dd className="mt-1 break-words whitespace-pre-wrap">{row.remark}</dd></div>}
          </dl>
          <section aria-label="原付款分配" className="space-y-2"><h2 className="text-sm font-semibold">原付款分配</h2><DataTable data={row.allocations || []} rowKey="entry_id" columns={[
            { key: 'entry_id', title: '准确原分配', width: 140, render: v => <span className="font-mono tabular-nums">{String(v)}</span> },
            { key: 'receipt_id', title: '原收付款来源', render: (v, allocation) => allocation.source_no || (v === null ? '原独立付款' : `原收付款单 #${v}`) },
            { key: 'amount', title: '退款金额', align: 'right', width: 150, render: v => <span className="tabular-nums">{refundCashLabel(v)}</span> },
          ]} /></section>
          {ready && row.status === 1 && !row.confirmAllowed && <p role="status" className="text-sm text-muted-foreground">{row.confirmUnavailableReason || '暂不能确认冻结，请核对当前权限和原退款单状态。'}</p>}
          <div className="flex flex-wrap gap-2">{(['confirm', 'receive', 'cancel'] as const).map(kind => <RefundAction key={kind} kind={kind} row={row} scope={scope} ready={ready} />)}</div>
          {row.status === 3 && <section className="space-y-2 border-t border-border pt-4 text-sm"><p>实际回款事实已保存，资金流水 <span className="font-mono tabular-nums">#{row.fund_transaction_id}</span>。</p><p className="leading-6 text-muted-foreground">{Number.isSafeInteger(row.voucher_id) && Number(row.voucher_id) > 0 && !row.voucher_generate_error ? '凭证已生成' : row.voucher_generate_error === '零分投影已核对/无需凭证' ? '零分投影已核对/无需分位凭证' : '回款已登记，凭证待核对'}。现金按分登记；历史不足一分的原值保留待核，凭证状态另行核对。</p>{mayRefund(P.ACCOUNTING_VOUCHER_MANAGE) && <Button type="button" variant="outline" disabled={!ready || busy || !scope.current()} onClick={() => void regenerate()}>{busy ? '核对中…' : '核对退款凭证'}</Button>}{voucher && <p role="status" className="text-sm text-muted-foreground">{voucher}</p>}</section>}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => { if (scope.current()) onClose(); }}>关闭</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>;
}
