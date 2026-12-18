import { useRef, useState, useSyncExternalStore } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { OrderStatusFilter } from '@/components/shared/OrderStatusFilter';
import { QueryDialog } from '@/components/shared/QueryDialog';
import { QueryFormLayout } from '@/components/shared/QueryFormLayout';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import PageHeader from '@/components/shared/PageHeader';
import DataTable from '@/components/shared/DataTable';
import ListSummary from '@/components/shared/ListSummary';
import { QueryErrorState } from '@/components/shared/QueryErrorState';
import { SoftStatusLabel } from '@/components/shared/StatusBadge';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import type { StatusTone } from '@/lib/statusTone';
import { useSupplierRefundRead, useRefundReadQuery } from '@/hooks/useSupplierRefundRead';
import { useApprovalDetailHandoff } from '@/hooks/useApprovalDetailHandoff';
import { useOwnRefundRecords } from '@/hooks/useSupplierRefundOperation';
import { listAllSupplierRefundsApi, supplierRefundDetailApi } from '@/api/supplier-refunds';
import { ApiClientError } from '@/api/client';
import { captureRefundOwner, refundCashLabel, mayReadRefund, refundEpoch, subscribeRefund } from '@/lib/supplierRefundRecovery';
import { SUPPLIER_REFUND_STATUS_NAME } from '@/generated/status';
import { PERMISSIONS as P } from '@/lib/permission-codes';
import type { SupplierRefund } from '@/types/supplier-refund';
import type { TableColumn } from '@/types';
import RefundDetailDialog from './RefundDetailDialog';
import { RefundRecoveryEntry } from './RefundRecoveryPage';
export { default as SupplierRefundCreatePage } from './CreateRefundPage';
const STATUS_FILTERS = [
    { value: '', label: '全部退款单' },
    ...Object.entries(SUPPLIER_REFUND_STATUS_NAME).map(([value, label]) => ({ value, label })),
];

export default function SupplierRefundPage() {
    // 换人、换会话或换服务器时旧页不得代读。仅权限变化时重验读取权，执行权单独校验。
    const [owner] = useState(captureRefundOwner);
    const epoch = useSyncExternalStore(subscribeRefund, refundEpoch);
    const current = captureRefundOwner();
    if (owner.userId !== current.userId || owner.baseURL !== current.baseURL || owner.sessionGeneration !== current.sessionGeneration)
        return <p role="alert" className="text-sm text-warning-ink">账号或服务器已变化，请重新打开供应商退款。</p>;
    return <SupplierRefundWorkspace key={epoch} />;
}

function SupplierRefundWorkspace() {
    const scope = useSupplierRefundRead(), navigate = useNavigate(), [selected, setSelected] = useState<number | null>(null), own = useOwnRefundRecords();
    const [status, setStatus] = useState('');
    const [queryByStage, setQueryByStage] = useState(false);
    const [draftStatus, setDraftStatus] = useState('');
    const [queryOpen, setQueryOpen] = useState(false);
    const readable = scope.current();
    const serverStatus = queryByStage && status ? Number(status) : undefined;
    const applyStatus = (next: string) => {
        if (!scope.current()) return;
        setStatus(next);
        if (!next) setQueryByStage(false);
    };
    // 连续列表独立消费取消信号，详情仍沿原读取合同。
    const listQuery = useQuery({
        queryKey: ['supplier-refunds', ...scope.key, serverStatus ?? 'all'],
        queryFn: ({ signal }) => listAllSupplierRefundsApi({ ...scope.config, signal }, scope.current, serverStatus),
        enabled: readable, subscribed: readable, staleTime: 0, gcTime: 0, refetchOnMount: 'always', retry: false,
    });
    const ready = readable && !listQuery.isFetching && !listQuery.isPaused && !listQuery.isError;
    const list = { ...listQuery, data: ready ? listQuery.data : undefined, ready: ready && listQuery.data !== undefined, retry: () => { if (scope.current()) void listQuery.refetch(); } };
    // 隐藏后原仓或原单权限可能已变。保留同人输入，当前活动周期重新核对前不展示旧详情。
    const [verified, setVerified] = useState<{ row: SupplierRefund; generation: number; activity: number } | null>(null);
    const readSequence = useRef(0);
    const read = async (id: number) => {
        if (!scope.current()) throw Error('原详情读取已暂停');
        const sequence = ++readSequence.current;
        const current = () => scope.current() && sequence === readSequence.current;
        const row = await supplierRefundDetailApi(id, scope.config).catch((error: unknown) => {
            if (current() && error instanceof ApiClientError && [401, 403, 404, 409].includes(error.status ?? 0))
                setVerified(null);
            throw error;
        });
        if (!current()) throw Error('原详情读取已暂停');
        if (row?.id !== id) {
            setVerified(null);
            throw Error('原退款详情身份已变化');
        }
        setVerified({ row, generation: scope.generation, activity: scope.activity });
        return row;
    };
    const handoff = useApprovalDetailHandoff('/supplier-refunds', P.SUPPLIER_REFUND_VIEW, read, selected !== null || queryOpen || !mayReadRefund());
    const detail = useRefundReadQuery<SupplierRefund>('supplier-refund-detail', selected, scope, () => read(selected!), selected !== null);
    const selectedTrigger = useRef<HTMLButtonElement | null>(null);
    const closeApproval = () => {
        if (!scope.current()) return;
        readSequence.current++;
        setVerified(null);
        handoff.close();
    };
    const closeManual = () => {
        if (!scope.current()) return;
        const trigger = selectedTrigger.current;
        readSequence.current++;
        setVerified(null);
        setSelected(null);
        // 加载占位与详情是独立 Dialog，保留最初的列表回焦归属。
        window.setTimeout(() => {
            if (scope.current() && trigger?.isConnected && !trigger.disabled && document.activeElement === document.body)
                trigger.focus({ preventScroll: true });
        }, 0);
    };
    const checked = readable && verified?.generation === scope.generation && verified.activity === scope.activity;
    const manual = verified && verified.row.id === selected ? verified.row : null;
    const approval = selected === null && verified && verified.row.id === handoff.data?.id ? verified.row : null;
    // 默认仅筛已加载记录。用户选择全范围查询后，改由服务端先按阶段过滤再分页。
    const loaded = list.data?.list ?? [];
    const rows = status && serverStatus === undefined ? loaded.filter(row => String(row.status) === status) : loaded;
    const total = list.data?.pagination.total ?? 0;
    const columns: TableColumn<SupplierRefund>[] = [
      { key: 'refund_no', title: '退款单号', width: 260, render: (_, r) => <Button variant="link" className="h-auto whitespace-normal px-0 text-left text-doc-code" disabled={!scope.current() || !list.ready} onClick={event => { if (scope.current()) { selectedTrigger.current = event.currentTarget; setSelected(r.id); } }}>{r.refund_no}</Button> },
      { key: 'supplier_name', title: '供应商 / 仓库', width: 240, render: (_, r) => <div className="space-y-1"><p>{r.supplier_name || '原单未记录供应商名称'}</p><p className="text-xs text-muted-foreground">{r.warehouse_name || `原仓库 #${r.warehouse_id}`}</p></div> },
      { key: 'purchase_return_no', title: '关联原单', width: 200, render: (_, r) => <div className="space-y-1 text-xs"><p>采购退货 <span className="text-doc-code">{r.purchase_return_no || `#${r.purchase_return_id}`}</span></p><p className="text-muted-foreground">采购 <span className="text-doc-code">{r.purchase_order_no || `#${r.purchase_order_id}`}</span></p></div> },
      { key: 'amount', title: '退款金额', width: 130, align: 'right', render: v => <span className="tabular-nums">{refundCashLabel(v)}</span> },
      { key: 'refund_date', title: '真实银行回款日', width: 150, render: v => <span className="tabular-nums">{String(v || '—')}</span> },
      { key: 'status', title: '业务阶段', width: 100, render: (_, r) => <SoftStatusLabel label={SUPPLIER_REFUND_STATUS_NAME[r.status] || '状态待核对'} tone={({ 1: 'draft', 2: 'active', 3: 'success', 4: 'danger' } as Record<number, StatusTone>)[r.status] || 'warning'} /> },
    ];
    return <div className="space-y-4">
      <PageHeader title="供应商退款"
        description="核对供应商退款单与实际回款记录。"  actions={<><Button variant="outline" disabled={!scope.current() || list.isFetching} onClick={list.retry}>刷新</Button><Button variant="outline" disabled={!readable} onClick={() => { setDraftStatus(status); setQueryOpen(true); }}>查询</Button><Button disabled={!scope.current()} onClick={() => { if (scope.current()) navigate('/returns/purchase'); }}>选择采购退货来源</Button></>} />

      {scope.error && <p role="alert" className="text-sm text-warning-ink">{scope.error}</p>}
      <RefundRecoveryEntry />
      {own.error && <p role="alert" className="text-sm text-destructive-ink">{own.error}</p>}
      <div className="sample-status-strip"><OrderStatusFilter label="供应商退款状态分类" value={status} options={STATUS_FILTERS} onChange={applyStatus} /></div>
      {readable && (serverStatus !== undefined || (list.data?.truncated && status)) && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <Button type="button" size="sm" variant="outline" onClick={() => { if (scope.current()) setQueryByStage(serverStatus === undefined); }}>
            {serverStatus === undefined ? '按所选阶段重新查询' : '返回快速筛选'}
          </Button>
          <span className="text-muted-foreground">
            在所有可查看的退款单中按阶段查询，最多加载 5,000 单。{serverStatus !== undefined && '切换阶段会重新查询。'}
          </span>
        </div>
      )}
      {readable && (list.isError ? <QueryErrorState error={list.error} title="供应商退款加载失败" onRetry={list.retry} /> : (
        <DataTable fluid virtualized scrollLabel="供应商退款表格" columnStorageKey="supplier-refunds" preserveFocus
          retainFocusedRow={selected !== null} columns={columns} data={rows} rowKey="id" loading={!list.ready}
          emptyText={status && list.data?.truncated ? '已加载的退款单中没有匹配项' : '当前条件下没有供应商退款单'} />
      ))}
      {list.ready && (list.data?.truncated ? (
        <p role="status" className="px-1 py-3 text-xs tabular-nums text-warning-ink">
          已加载 {loaded.length.toLocaleString()} 单，共 {total.toLocaleString()} 单。
          {serverStatus !== undefined ? '仅显示所选阶段的前 5,000 单。' : status ? `已加载记录中有 ${rows.length.toLocaleString()} 单符合所选状态。` : '状态筛选仅覆盖已加载记录。'}
        </p>
      ) : <ListSummary total={status ? rows.length : total} unit="单" />)}
      <QueryDialog open={queryOpen && readable} dialogId="supplier-refunds-query" title="查询供应商退款" width={520}
        onClose={() => setQueryOpen(false)} resetLabel="清空" onReset={() => setDraftStatus('')}
        onApply={() => { if (scope.current()) { applyStatus(draftStatus); setQueryOpen(false); } }}>
        <QueryFormLayout>
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-muted-foreground">业务阶段</span>
            <Select value={draftStatus || '__all__'} onValueChange={value => setDraftStatus(value === '__all__' ? '' : value)}>
              <SelectTrigger aria-label="业务阶段" className="h-9"><SelectValue /></SelectTrigger>
              <SelectContent>{STATUS_FILTERS.map(({ value, label }) => <SelectItem key={value} value={value || '__all__'}>{label}</SelectItem>)}</SelectContent>
            </Select>
          </label>
        </QueryFormLayout>
      </QueryDialog>
      {handoff.message && <div role="status" className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
        <span>{handoff.message}</span>
        {handoff.canRetry && <Button type="button" size="sm" variant="outline" onClick={handoff.retry}>重读原单</Button>}
        {readable && selected === null && handoff.canClose && (!approval || !checked) &&
          <Button type="button" size="sm" variant="outline" onClick={closeApproval}>关闭原单</Button>}
      </div>}
      {approval && <RefundDetailDialog key={`approval-${approval.id}`} row={approval} visible={checked && handoff.open} ready={handoff.ready} onClose={closeApproval} />}
      {manual && <RefundDetailDialog key={`manual-${manual.id}`} row={manual} visible={checked} ready={detail.ready} error={detail.isError ? detail.error : undefined} onRetry={detail.retry} onClose={closeManual} />}
      {selected !== null && (!manual || !checked) && <Dialog open={readable} onOpenChange={open => { if (!open) closeManual(); }}>
        <DialogContent className="fc-form-dialog">
          <DialogHeader><DialogTitle>供应商退款详情</DialogTitle></DialogHeader>
          <div className="fc-form-dialog-body">
            {detail.isError ? <QueryErrorState compact error={detail.error} title="原退款详情加载失败" onRetry={detail.retry} /> : <p role="status" className="text-sm text-muted-foreground">正在核对原退款单…</p>}
          </div>
          <DialogFooter><Button variant="outline" onClick={closeManual}>返回列表</Button></DialogFooter>
        </DialogContent>
      </Dialog>}
    </div>;

}
