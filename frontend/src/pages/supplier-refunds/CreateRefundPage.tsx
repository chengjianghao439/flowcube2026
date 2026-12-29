import { RecoveryListButton } from '@/components/shared/RecoveryListButton'
import { useContext, useId, useRef, useState } from 'react';
import { OrderFieldError } from '@/components/shared/OrderFieldError';
import { focusOrderEntryField } from '@/lib/orderEntryNavigation';
import { useLocation, useNavigate } from 'react-router-dom';
import { TabPathContext } from '@/components/layout/TabPathContext';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { DatePicker } from '@/components/shared/DatePicker';
import { ActionBar } from '@/components/shared/ActionBar';
import { SectionCard } from '@/components/shared/SectionCard';
import DataTable from '@/components/shared/DataTable';
import { Label } from '@/components/ui/label';
import { QueryErrorState } from '@/components/shared/QueryErrorState';
import type { SupplierRefundSource } from '@/types/supplier-refund';
import { supplierRefundSourceApi } from '@/api/supplier-refunds';
import { getActiveAccountsApi } from '@/api/finance';
import { useSupplierRefundRead, useRefundReadQuery } from '@/hooks/useSupplierRefundRead';
import { useSupplierRefundOperation } from '@/hooks/useSupplierRefundOperation';
import { canonicalRefund, inputRefundCashMoney, refundCashMoney, refundCashLabel, refundMoney, mayRefund } from '@/lib/supplierRefundRecovery';
import { PERMISSIONS as P } from '@/lib/permission-codes';
import { createRequestKey } from '@/lib/requestKey';
import { buildWorkspaceTabRegistrationFromPath } from '@/router/workspaceRouteMeta';
import { MAX_WORKSPACE_TABS, useWorkspaceStore } from '@/store/workspaceStore';
import { useDirtyGuard } from '@/hooks/useDirtyGuard';
import { RefundRecoveryPanel } from './RecoveryPanel';
// 原价沿 DECIMAL(18,8) 的十位整数与来源四/八位文本展示，不参与现金或回执解析。
function sourceUnitPriceLabel(value: unknown): string {
    return typeof value === 'string' && /^\d{1,10}\.(?:\d{4}|\d{8})$/.test(value) ? `¥${value}` : '—';
}
function CreateRefundDraft({ purchaseReturnId, identity }: {
    purchaseReturnId: number;
    identity: string;
}) {
    const fieldId = useId();
    const formRef = useRef<HTMLFieldSetElement>(null);
    const [validationAttempted, setValidationAttempted] = useState(false);
    const [submitted, setSubmitted] = useState<{ source: SupplierRefundSource; amount: string; account: { id: number; name: string } } | null>(null);
    const scope = useSupplierRefundRead(), navigate = useNavigate(), [operationUuid] = useState(() => crypto.randomUUID()), [requestKey] = useState(() => createRequestKey('supplier-refund'));
    const write = useSupplierRefundOperation(identity, scope.active, () => scope.current() && mayRefund(P.SUPPLIER_REFUND_CREATE, P.FINANCE_ACCOUNT_VIEW));
    const [date, setDate] = useState(''), [account, setAccount] = useState(''), [remark, setRemark] = useState(''), [amounts, setAmounts] = useState<Record<number, string>>({}), [error, setError] = useState('');
    const tabPath = useContext(TabPathContext);
    const hasDraftInput = !write.result && !!(date || account || remark || Object.values(amounts).some(v => v.trim() !== ''));
    useDirtyGuard(buildWorkspaceTabRegistrationFromPath(tabPath || `/supplier-refunds/new?purchaseReturnId=${purchaseReturnId}`).key, hasDraftInput);
    const source = useRefundReadQuery('supplier-refund-source', purchaseReturnId, scope, async () => { const r = await supplierRefundSourceApi(purchaseReturnId, scope.config); if (r.purchaseReturnId !== purchaseReturnId)
        throw Error('原采购退货身份不一致'); return r; }, !write.pending && !write.blocked);
    const accountRight = mayRefund(P.FINANCE_ACCOUNT_VIEW);
    const accounts = useRefundReadQuery('supplier-refund-accounts', 'active', scope, () => getActiveAccountsApi(scope.config), accountRight && !write.pending && !write.blocked);
    const canonical = source.data?.entries.flatMap(e => { const amount = inputRefundCashMoney(amounts[e.entryId] || ''); return amount ? [{ entryId: e.entryId, amount }] : []; }) || [];
    const sum = canonical.reduce((n, a) => n + refundMoney(a.amount)!, 0n), amount = `${sum / 10000n}.${String(sum % 10000n).padStart(4, '0')}`;
    const sourceCashReady = !!source.data && [source.data.grossAmount, source.data.availableAmount, source.data.currentPaidAmount, ...source.data.entries.flatMap(e => [e.originalAmount, e.availableAmount])].every(v => refundCashMoney(v) !== null);
    const ready = sourceCashReady && source.ready && accounts.ready && scope.current() && !write.blocked && mayRefund(P.SUPPLIER_REFUND_CREATE, P.FINANCE_ACCOUNT_VIEW);
    const selectedAccount = accounts.data?.find(a => a.id === Number(account));
    const showFieldErrors = validationAttempted && ready && !write.busy;
    const dateError = !date ? '请填写真实银行回款日' : '';
    const accountError = !selectedAccount ? '请选择收入账户' : '';
    const invalidAmounts = Object.entries(amounts).filter(([, value]) => value !== '' && !inputRefundCashMoney(value));
    const allocations = source.data?.entries ?? [];
    const allocationErrors = new Map<number, string>();
    for (const entry of allocations) {
        const raw = amounts[entry.entryId] || '';
        const parsed = raw && inputRefundCashMoney(raw);
        if (raw && !parsed) allocationErrors.set(entry.entryId, '请输入正数退款金额，最多两位小数');
        else if (parsed && sourceCashReady && refundMoney(parsed)! > refundMoney(entry.availableAmount)!) {
            allocationErrors.set(entry.entryId, '本笔退款金额不能超过原分配剩余额度');
        }
    }
    const totalError = invalidAmounts.some(([id]) => !allocations.some(entry => entry.entryId === Number(id))) ? '请核对原付款分配中的退款金额'
        : allocationErrors.size ? ''
        : !sum ? '请至少填写一笔退款金额'
        : source.data && sourceCashReady && (sum > refundMoney(source.data.availableAmount)! || sum > refundMoney(source.data.currentPaidAmount)!)
            ? '退款合计不能超过本退货剩余额度或当前净已付' : '';
    async function save() {
        if (!ready || !source.data)
            return;
        setValidationAttempted(true);
        const s = source.data;
        if (dateError || !selectedAccount || allocationErrors.size || totalError) {
            const firstAllocation = allocationErrors.keys().next().value;
            const target = dateError ? 'date' : !selectedAccount ? 'account' : firstAllocation !== undefined ? `allocation-${firstAllocation}` : 'total';
            focusOrderEntryField(formRef.current, target);
            return;
        }
        setError('');
        setSubmitted({ source: s, amount, account: selectedAccount });
        await write.submit({ kind: 'create', draftIdentity: identity, operationUuid, requestKey, path: '/supplier-refunds', action: 'supplier.refund.create', refundDate: date, sourceFingerprint: canonicalRefund(s), source: { purchaseReturnId: s.purchaseReturnId, purchaseOrderId: s.purchaseOrderId, paymentRecordId: s.paymentRecordId, supplierId: s.supplierId, warehouseId: s.warehouseId, incomeAccountId: Number(account), amount }, body: { operationUuid, purchaseReturnId: s.purchaseReturnId, incomeAccountId: Number(account), refundDate: date, amount, allocations: canonical.sort((a, b) => a.entryId - b.entryId), remark } });
    }
    function openCreated() { const ack = write.result; if (!ack || !write.canApply(ack) || !scope.current())
        return; const registration = buildWorkspaceTabRegistrationFromPath(`/supplier-refunds?detailId=${ack.id}`), store = useWorkspaceStore.getState(); if (!store.tabs.some(t => t.key === registration.key) && store.tabs.length >= MAX_WORKSPACE_TABS) {
        setError('工作区标签已满，已创建记录保留');
        return;
    } if (store.addTab({ ...registration, title: '供应商退款' }))
        navigate(registration.path); }
    const frozenDisplay = submitted && (write.pending || write.result || write.blocked) && scope.current();
    const displaySource = source.data || (frozenDisplay ? submitted.source : undefined);
    const displayAmount = frozenDisplay ? submitted.amount : amount;
    const displayAccounts = frozenDisplay ? [submitted.account] : accounts.data;
    return <div className="desktop-document-form flex flex-col gap-3">
      <ActionBar title="供应商退款"
        rightActions={write.result ? <Button onClick={openCreated}>查看已创建退款单</Button> : <Button type="submit" form={`${fieldId}-form`} disabled={!ready || write.busy}>{write.busy ? '保存中…' : '保存退款草稿'}</Button>}
        description={scope.error || !accountRight || (source.data && !sourceCashReady) ? <>{scope.error && <span role="alert">{scope.error}。 </span>}{!accountRight && <span role="alert">选择收入账户需要账户查看权限，请联系管理人员核对授权。 </span>}{source.data && !sourceCashReady && <span role="alert">历史来源金额含不足一分的尾差，请先核对；原值保留，不会自动凑整退款。</span>}</> : '退款草稿来自准确采购退货，确认仅冻结退款；实际收款另行登记。'}  />

      {(source.isError || accounts.isError) && <QueryErrorState compact error={source.error || accounts.error} title="退款来源核对失败" description="准确来源或收入账户读取失败，原输入保留，写动作暂停。" onRetry={() => { source.retry(); accounts.retry(); }} />}
      {displaySource && <section aria-label="准确退款来源">
        <SectionCard title="退款来源" compact noPadding>
        <div className="space-y-3 border-b border-border/60 px-4 py-3.5">
          <div className="flex flex-wrap items-baseline gap-x-6 gap-y-1 text-sm">
            <p>原采购退货 <button type="button" className="text-doc-code text-primary underline underline-offset-2" onClick={() => { const p = `/returns/purchase/${displaySource.purchaseReturnId}`; useWorkspaceStore.getState().addTab({ key: p, path: p, title: displaySource.returnNo }); navigate(p); }}>{displaySource.returnNo}</button></p>
            <p>原采购 <button type="button" className="text-doc-code text-primary underline underline-offset-2" onClick={() => { const p = `/purchase/${displaySource.purchaseOrderId}`; useWorkspaceStore.getState().addTab({ key: p, path: p, title: displaySource.orderNo }); navigate(p); }}>{displaySource.orderNo}</button></p>
          </div>
          <dl className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div><dt className="text-xs text-muted-foreground">退货原价总额</dt><dd className="mt-1 text-base font-semibold tabular-nums">{refundCashLabel(displaySource.grossAmount)}</dd></div>
            <div><dt className="text-xs text-muted-foreground">本退货剩余额度</dt><dd className="mt-1 text-base font-semibold tabular-nums">{refundCashLabel(displaySource.availableAmount)}</dd></div>
            <div><dt className="text-xs text-muted-foreground">当前净已付</dt><dd className="mt-1 text-base font-semibold tabular-nums">{refundCashLabel(displaySource.currentPaidAmount)}</dd></div>
          </dl>
          <p className="text-sm leading-6 text-muted-foreground">这三项是不同口径，最终可退款由系统逐笔核对。无原单、手工应付、预付无分配或历史身份不完整请人工核对。</p>
        </div>
        <div className="[&>.desktop-table]:rounded-none [&>.desktop-table]:border-0 [&>.desktop-table]:shadow-none">
          <DataTable data={displaySource.items} rowKey="id" columns={[
            { key: 'productId', title: '商品编码', width: 160, render: (_, item) => { const code = displaySource?.itemLabels?.find(l => l.id === item.id)?.productCode; return code ? <span className="font-mono text-xs">{code}</span> : <span className="text-xs text-muted-foreground">历史编码未记录</span> } },
            { key: 'id', title: '商品名称与规格', render: (_, item) => { const label = displaySource?.itemLabels?.find(l => l.id === item.id); return <div className="space-y-1"><p>{label?.productName || '历史商品名称未记录，请人工核对'}</p>{(label?.articleNumber || label?.spec || label?.color) && <p className="text-xs text-muted-foreground">{[label.articleNumber && `供应商型号 ${label.articleNumber}`, label.spec && `型号 ${label.spec}`, label.color && `颜色 ${label.color}`].filter(Boolean).join(' · ')}</p>}<p className="text-xs text-muted-foreground">原退货行 {item.id} / 原采购行 {item.purchaseItemId}</p></div> } },
            { key: 'quantity', title: '基本量', width: 120, align: 'right', render: (_, item) => <span className="tabular-nums">{item.quantity} {item.unit}</span> },
            { key: 'unitPrice', title: '原成交单价', width: 140, align: 'right', render: value => <span className="tabular-nums">{sourceUnitPriceLabel(value)}</span> },
          ]} />
        </div>
        </SectionCard>
      </section>}
      <form id={`${fieldId}-form`} onSubmit={event => { event.preventDefault(); void save(); }}>
      <SectionCard title="退款登记" compact>
      <fieldset ref={formRef} disabled={!ready || write.busy} className="min-w-0 space-y-4">
        <div className="grid max-w-3xl gap-4 sm:grid-cols-2">
          <div className="space-y-1.5" data-entry-field="date">
            <Label htmlFor={`${fieldId}-date`}>真实银行回款日 *</Label>
            <DatePicker id={`${fieldId}-date`} aria-label="真实银行回款日" className="h-9" disabled={!ready || write.busy} value={date} onChange={value => { if (scope.current()) setDate(value); }}
              aria-invalid={showFieldErrors && !!dateError} aria-describedby={showFieldErrors && dateError ? `${fieldId}-date-error` : undefined} />
            <OrderFieldError id={`${fieldId}-date-error`}>{showFieldErrors && dateError}</OrderFieldError>
          </div>
          <div className="space-y-1.5" data-entry-field="account">
            <Label htmlFor={`${fieldId}-account`}>收入账户 *</Label>
            <Select value={account || '__none__'} disabled={!ready || write.busy} onValueChange={value => { if (scope.current()) setAccount(value === '__none__' ? '' : value); }}>
              <SelectTrigger id={`${fieldId}-account`} aria-label="收入账户" className="h-9"
                aria-invalid={showFieldErrors && !!accountError} aria-describedby={showFieldErrors && accountError ? `${fieldId}-account-error` : undefined}>
                <SelectValue placeholder="请选择收入账户" />
              </SelectTrigger>
              <SelectContent><SelectItem value="__none__">请选择收入账户</SelectItem>{displayAccounts?.map(a => <SelectItem key={a.id} value={String(a.id)}>{a.name}</SelectItem>)}</SelectContent>
            </Select>
            <OrderFieldError id={`${fieldId}-account-error`}>{showFieldErrors && accountError}</OrderFieldError>
          </div>
        </div>
        <section aria-label="准确原付款分配" className="space-y-3">
          <h2 className="text-sm font-semibold">原付款分配</h2>
          <p className="text-sm text-muted-foreground">逐笔填写退款金额（最多两位小数），不新增负付款。</p>
          {displaySource?.entries.map(e => {
            const allocationError = showFieldErrors && allocationErrors.get(e.entryId);
            const errorId = `${fieldId}-allocation-${e.entryId}-error`;
            return <div key={e.entryId} className="grid gap-3 border-t border-border pt-3 sm:grid-cols-[minmax(0,1fr)_14rem]">
            <div className="space-y-1 text-sm"><p><span className="font-mono font-medium">{e.receipt?.receiptNo || e.out.bizNo}</span> · 原分配 <span className="font-mono tabular-nums">{e.entryId}</span></p><p className="text-xs tabular-nums text-muted-foreground">原日期 {e.paymentDate} · 原本金 {refundCashLabel(e.originalAmount)} · 剩余 {refundCashLabel(e.availableAmount)}</p></div>
            <div className="space-y-1.5" data-entry-field={`allocation-${e.entryId}`}>
              <Label htmlFor={`${fieldId}-allocation-${e.entryId}`}>本笔退款金额</Label>
              <Input id={`${fieldId}-allocation-${e.entryId}`} aria-label={`原付款分配${e.entryId}退款金额`} className="text-right tabular-nums" inputMode="decimal"
                aria-invalid={!!allocationError} aria-describedby={allocationError ? errorId : undefined}
                value={amounts[e.entryId] || ''} onChange={event => { if (scope.current()) setAmounts(a => ({ ...a, [e.entryId]: event.target.value })); }} />
              <OrderFieldError id={errorId}>{allocationError}</OrderFieldError>
            </div>
          </div>})}
        </section>
        <div className="max-w-3xl space-y-1.5"><Label htmlFor={`${fieldId}-remark`}>退款事由</Label><Input id={`${fieldId}-remark`} aria-label="退款事由" value={remark} maxLength={500} onChange={e => { if (scope.current()) setRemark(e.target.value); }} /></div>
        {error && <p role="alert" className="text-sm text-destructive-ink">{error}</p>}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
          <div data-entry-field="total" tabIndex={-1}>
            <p className="text-sm">{frozenDisplay ? '原请求退款合计' : '本次退款合计'} <span className="ml-2 text-base font-semibold tabular-nums">{refundCashLabel(displayAmount)}</span></p>
            <OrderFieldError>{showFieldErrors && totalError}</OrderFieldError>
          </div>
        </div>
      </fieldset>
      </SectionCard>
      </form>
      <RefundRecoveryPanel write={write} />
      {write.result && <p role="status" className="rounded-md border border-success/30 bg-success/5 px-3 py-2 text-sm text-success-ink">退款单 <span className="font-mono">{write.result.refundNo}</span> 已创建，尚未实际收款。</p>}
    </div>;

}
export default function SupplierRefundCreatePage() {
    const tab = useContext(TabPathContext), location = useLocation(), path = tab || location.pathname + location.search, params = new URLSearchParams(path.split('?')[1] || ''), values = params.getAll('purchaseReturnId');
    const id = values.length === 1 && /^[1-9]\d*$/.test(values[0]) && Number.isSafeInteger(Number(values[0])) ? Number(values[0]) : null;
    if (path.split('?')[0] !== '/supplier-refunds/new' || !id)
        return <div className="desktop-document-form flex flex-col gap-3"><ActionBar title="供应商退款" rightActions={<RecoveryListButton path="/supplier-refunds" />} description={<span role="alert">退款来源定位无效或缺少完整原单查看权限，请从准确采购退货草稿打开；原输入保留。</span>} /></div>;
    return <CreateRefundDraft key={buildWorkspaceTabRegistrationFromPath(path).key} purchaseReturnId={id} identity={buildWorkspaceTabRegistrationFromPath(path).key}/>;
}
