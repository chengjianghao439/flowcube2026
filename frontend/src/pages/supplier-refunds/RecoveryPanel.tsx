import { Button } from '@/components/ui/button';
import { useSupplierRefundOperation } from '@/hooks/useSupplierRefundOperation';

export function RefundRecoveryPanel({ write }: {
    write: ReturnType<typeof useSupplierRefundOperation>;
}) {
    return <section aria-label="原退款请求恢复" className="space-y-2 rounded-md border border-border bg-muted/30 p-3 text-sm">
      <p className="text-muted-foreground">结果不明时保留完整原请求与日期，只查询本人原结果；不会自动重发。</p>
      {write.error && <p role="alert" className="text-sm text-destructive-ink">{write.error}</p>}
      {write.pending && <Button type="button" variant="outline" size="sm" disabled={write.busy} onClick={() => void write.queryOriginal()}>{write.busy ? '查询中…' : '查询原结果'}</Button>}
    </section>;
}
