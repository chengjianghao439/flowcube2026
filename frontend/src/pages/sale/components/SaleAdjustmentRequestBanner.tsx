import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Clock, RotateCcw, XCircle } from 'lucide-react'
import {
  cancelSaleAdjustmentRequestApi,
  getSaleAdjustmentRequestsApi,
  type SaleAdjustmentRequest,
} from '@/api/sale'
import { Button } from '@/components/ui/button'
import { createRequestKey } from '@/lib/requestKey'
import { toast } from '@/lib/toast'

interface SaleAdjustmentRequestBannerProps {
  saleOrderId: number
  enabled: boolean
  canCancel: boolean
}

export function SaleAdjustmentRequestBanner({
  saleOrderId,
  enabled,
  canCancel,
}: SaleAdjustmentRequestBannerProps) {
  const qc = useQueryClient()
  const [cancellingId, setCancellingId] = useState<number | null>(null)

  const { data: requests = [] } = useQuery<SaleAdjustmentRequest[]>({
    queryKey: ['sale-adjustment-requests', saleOrderId],
    queryFn: () => getSaleAdjustmentRequestsApi(saleOrderId),
    enabled: enabled && saleOrderId > 0,
    refetchOnWindowFocus: false,
  })

  if (!enabled || !requests.length) return null

  const pendingReq = requests.find(r => r.status === 1) ?? null
  const latestRejected = !pendingReq && requests[0]?.status === 3 ? requests[0] : null
  if (!pendingReq && !latestRejected) return null

  async function handleCancel(req: SaleAdjustmentRequest) {
    setCancellingId(req.id)
    try {
      await cancelSaleAdjustmentRequestApi(saleOrderId, req.id, createRequestKey('adr-cancel'))
      toast.success(`已撤回改单申请 ${req.requestNo}，仓库任务已恢复正常作业`)
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['sale-adjustment-requests', saleOrderId] }),
        qc.invalidateQueries({ queryKey: ['sale', saleOrderId] }),
        qc.invalidateQueries({ queryKey: ['sales'] }),
      ])
    } catch (e) {
      const msg = (e as { response?: { data?: { message?: string } }; message?: string } | null)?.response?.data?.message
        || (e instanceof Error ? e.message : '撤回改单申请失败')
      toast.error(msg)
    } finally {
      setCancellingId(null)
    }
  }

  if (pendingReq) {
    const diffItems = pendingReq.diffSnapshot?.items ?? []
    return (
      <div role="status" className="rounded-lg border border-info/30 bg-info/[0.06] px-4 py-3 space-y-2 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 font-medium text-foreground">
            <Clock className="h-4 w-4 shrink-0 text-info-ink" />
            <span>
              改单申请 <span className="font-mono">{pendingReq.requestNo}</span> 等待仓库 PDA 同意（任务 {pendingReq.taskNo || `#${pendingReq.warehouseTaskId}`} 已暂停）
            </span>
          </div>
          {canCancel && (
            <Button
              size="sm"
              variant="outline"
              disabled={cancellingId === pendingReq.id}
              onClick={() => void handleCancel(pendingReq)}
            >
              <RotateCcw className="h-3.5 w-3.5 mr-1" />
              {cancellingId === pendingReq.id ? '撤回中…' : '撤回申请'}
            </Button>
          )}
        </div>
        <div className="text-xs text-muted-foreground space-y-1">
          {pendingReq.reason && <div>申请原因：{pendingReq.reason}</div>}
          {diffItems.length > 0 && (
            <div className="flex flex-wrap gap-2 pt-0.5">
              {diffItems.map(item => (
                <span
                  key={item.productId}
                  className="inline-flex items-center gap-1 rounded bg-background/80 px-2 py-0.5 border border-border text-foreground tabular-nums"
                >
                  <span>{item.productName}</span>
                  <span className="text-muted-foreground">
                    {item.oldQty} → {item.newQty} {item.unit}
                  </span>
                  <span className={item.delta > 0 ? 'text-primary font-medium' : (item.delta < 0 ? 'text-warning-ink font-medium' : 'text-muted-foreground')}>
                    ({item.delta > 0 ? `+${item.delta}` : item.delta})
                  </span>
                </span>
              ))}
            </div>
          )}
        </div>
      </div>
    )
  }

  if (latestRejected) {
    return (
      <div role="status" className="rounded-lg border border-destructive/25 bg-destructive/[0.05] px-4 py-2.5 text-sm flex items-start gap-2">
        <XCircle className="h-4 w-4 shrink-0 text-destructive-ink mt-0.5" />
        <div className="space-y-0.5">
          <div className="font-medium text-foreground">
            最近一次改单申请（<span className="font-mono">{latestRejected.requestNo}</span>）已被仓库 PDA 拒绝，原任务已恢复正常作业
          </div>
          <div className="text-xs text-muted-foreground">
            审核人：{latestRejected.reviewedByName || '仓库作业员'} · 拒绝原因：{latestRejected.reviewRemark || '未填写'}
          </div>
        </div>
      </div>
    )
  }

  return null
}
