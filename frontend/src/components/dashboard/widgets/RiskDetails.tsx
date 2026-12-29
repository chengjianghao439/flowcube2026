import { useQuery } from '@tanstack/react-query'
import { useNavigate } from 'react-router-dom'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import ListSummary from '@/components/shared/ListSummary'
import { Button } from '@/components/ui/button'
import { getLowStockPageApi, getCreditRiskPageApi } from '@/api/dashboard'
import { useWorkspaceStore } from '@/store/workspaceStore'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { creditAmount } from '@/lib/format'

export default function RiskDetails({
  kind,
  onClose,
}: {
  kind: 'stock' | 'credit'
  onClose: () => void
}) {
  const stock = useQuery({
    queryKey: ['dashboard-low-stock-list'],
    queryFn: () => getLowStockPageApi(),
    enabled: kind === 'stock',
  })
  const credit = useQuery({
    queryKey: ['dashboard-credit-risk-list'],
    queryFn: () => getCreditRiskPageApi(),
    enabled: kind === 'credit',
  })
  const query = kind === 'stock' ? stock : credit
  const { can } = usePermission()
  const navigate = useNavigate()
  const addTab = useWorkspaceStore((s) => s.addTab)
  function open(path: string, title: string) {
    onClose()
    addTab({ key: path, path, title })
    navigate(path)
  }
  const total = query.data?.pagination.total ?? 0
  return (
    <Dialog
      open
      onOpenChange={(value) => {
        if (!value) onClose()
      }}
    >
      <DialogContent className="fc-form-dialog max-w-3xl">
        <DialogHeader description={kind === 'stock'
            ? '按商品和仓库计项，列出实物库存不超过 10 的记录。可承诺量请查看销售占库。'
            : '仅列出当前占用额度超过授信限额的客户。'}>
          <DialogTitle>
            {kind === 'stock' ? '低库存明细' : '授信超限客户'}
          </DialogTitle>
        </DialogHeader>
        <div className="fc-form-dialog-body max-h-[65vh] overflow-y-auto">
          {query.error ? (
            <QueryErrorState
              error={query.error}
              onRetry={() => void query.refetch()}
            />
          ) : query.isLoading ? (
            <p className="py-8 text-sm">加载中…</p>
          ) : (
            <>
              {kind === 'stock'
                ? stock.data?.list.map((row) => (
                    <div
                      key={`${row.id}:${row.warehouseId}`}
                      className="flex items-center gap-4 border-b py-3"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium">{row.name}</p>
                        <p className="mt-1 text-xs text-muted-foreground">
                          {row.code} · 型号 {row.spec || '—'} · 颜色{' '}
                          {row.color || '—'}
                        </p>
                        <p className="mt-1 text-xs">{row.warehouseName}</p>
                      </div>
                      <strong className="text-sm tabular-nums">
                        {row.quantity} {row.unit}
                      </strong>
                      {can(PERMISSIONS.INVENTORY_VIEW) && (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() =>
                            open(
                              `/inventory?keyword=${encodeURIComponent(row.code)}&warehouseId=${row.warehouseId}`,
                              '库存管理',
                            )
                          }
                        >
                          查看库存
                        </Button>
                      )}
                    </div>
                  ))
                : credit.data?.list.map((row) => (
                    <div
                      key={row.customerId}
                      className="flex items-center gap-4 border-b py-3"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium">
                          {row.customerName}
                        </p>
                        <p className="mt-1 text-xs text-muted-foreground">
                          额度 {creditAmount(row.creditLimit)} · 已用 {creditAmount(row.used)}
                        </p>
                      </div>
                      <strong className="text-sm text-destructive-ink">
                        超出 {creditAmount(row.overAmount ?? row.used - row.creditLimit)}
                      </strong>
                      {can(PERMISSIONS.SALE_ORDER_VIEW) && (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() =>
                            open(
                              `/sale?customerId=${row.customerId}&customerName=${encodeURIComponent(row.customerName)}&range=all`,
                              '客户销售订单',
                            )
                          }
                        >
                          查看订单
                        </Button>
                      )}
                    </div>
                  ))}
              {total === 0 && (
                <p className="py-8 text-center text-sm text-muted-foreground">
                  当前没有符合条件的风险项。
                </p>
              )}
            </>
          )}
        </div>
        <DialogFooter className="sm:justify-between">
          {query.data && !query.isError && <ListSummary total={total} unit={kind === 'stock' ? '项' : '家'} loaded={query.data.list.length} truncated={query.data.truncated} />}
          <Button type="button" className="ml-auto" variant="outline" onClick={onClose}>关闭</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
