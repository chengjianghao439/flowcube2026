import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useSupplierRefundOperation } from '@/hooks/useSupplierRefundOperation';
import { mayRefund, mayReadRefund } from '@/lib/supplierRefundRecovery';
import { PERMISSIONS as P } from '@/lib/permission-codes';
export function RefundRecoveryPanel({ write }: {
    write: ReturnType<typeof useSupplierRefundOperation>;
}) {
    const [reason, setReason] = useState('');
    return <section aria-label="原退款请求恢复" className="space-y-2 rounded-md border border-border bg-muted/30 p-3 text-sm">
      <p className="text-muted-foreground">结果不明时保留完整原请求与日期，只查询本人原结果；不会自动重发。</p>
      {write.error && <p role="alert" className="text-sm text-destructive-ink">{write.error}</p>}
      {write.pending && <Button type="button" variant="outline" size="sm" disabled={write.busy} onClick={() => void write.queryOriginal()}>{write.busy ? '查询中…' : '查询原结果'}</Button>}
      {write.periodClosed && mayReadRefund() && mayRefund(P.SUPPLIER_REFUND_RECEIVE, P.FINANCE_PERIOD_BACKFILL) && (
        <div className="space-y-2 border-t border-border pt-2">
          <p className="text-sm text-warning-ink">真实回款期间已结账。补录保留原日期，由其他人批准后登记资金，凭证落在准确批准日所属期间。</p>
          <Input aria-label="跨期补录申请原因" value={reason} onChange={e => setReason(e.target.value)} />
          <Button type="button" size="sm" disabled={write.busy || reason.trim().length < 4 || reason.trim().length > 300} onClick={() => void write.requestBackfill(reason)}>
            {write.busy ? '提交中…' : '申请跨期补录'}
          </Button>
        </div>
      )}
      {write.application && (
        <p role="status" className="text-sm text-muted-foreground">
          原申请 <span className="font-mono">{write.application.applicationNo}</span>：{write.application.executed ? '已执行，请核对原回款与凭证' : write.application.rejected ? '已驳回，保留原申请核对' : '等待他人审批，尚未登记收到退款'}
        </p>
      )}
    </section>;
}
