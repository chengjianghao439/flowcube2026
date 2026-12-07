import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Clock, RotateCcw, X, XCircle } from 'lucide-react'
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
  /** 仓库任务当前是否处于改单挂起态（涵盖「待 PDA 同意」与「已同意待拆箱/归还」两阶段） */
  hasTaskAdjustmentPending?: boolean
}

export function SaleAdjustmentRequestBanner({
  saleOrderId,
  enabled,
  canCancel,
  hasTaskAdjustmentPending = false,
}: SaleAdjustmentRequestBannerProps) {
  const qc = useQueryClient()
  const [cancellingId, setCancellingId] = useState<number | null>(null)
  const [dismissedRejectedId, setDismissedRejectedId] = useState<number | null>(null)

  const { data: requests = [], isSuccess } = useQuery<SaleAdjustmentRequest[]>({
    queryKey: ['sale-adjustment-requests', saleOrderId],
    queryFn: () => getSaleAdjustmentRequestsApi(saleOrderId),
    enabled: enabled && saleOrderId > 0,
    refetchOnWindowFocus: false,
  })

  if (!enabled) return null

  const pendingReq = requests.find(r => r.status === 1) ?? null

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

  // 阶段 1：存在待 PDA 审批的改单申请 → 只显示这一条，绝不叠加旧的拆箱/归还提示
  if (pendingReq) {
    const diffItems = pendingReq.diffSnapshot?.items ?? []
    return (
      <div role="status" className="rounded-lg border border-info/30 bg-info/[0.06] px-4 py-3 text-sm space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-foreground">
            <Clock className="h-4 w-4 shrink-0 text-info-ink" />
            <span className="font-medium">改单申请待 PDA 同意</span>
            <span className="font-mono text-xs text-muted-foreground">{pendingReq.requestNo}</span>
            <span className="text-xs text-muted-foreground">
              任务 {pendingReq.taskNo || `#${pendingReq.warehouseTaskId}`} 已暂停作业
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
        {(pendingReq.reason || diffItems.length > 0) && (
          <div className="flex flex-wrap items-center gap-2 pl-6 text-xs">
            {diffItems.map(item => (
              <span
                key={item.productId}
                className="inline-flex items-center gap-1 rounded bg-background/90 px-2 py-0.5 border border-border text-foreground tabular-nums"
              >
                <span className="font-medium">{item.productName}</span>
                <span className="text-muted-foreground">{item.oldQty} → {item.newQty} {item.unit}</span>
                <span className={item.delta > 0 ? 'text-primary font-semibold' : (item.delta < 0 ? 'text-warning-ink font-semibold' : 'text-muted-foreground')}>
                  {item.delta > 0 ? `+${item.delta}` : item.delta}
                </span>
              </span>
            ))}
            {pendingReq.reason && (
              <span className="text-muted-foreground">原因：{pendingReq.reason}</span>
            )}
          </div>
        )}
      </div>
    )
  }

  // 阶段 2：无待审批申请，但仓库任务仍挂起（说明 PDA 已同意，正在等仓库扫码拆箱/归还库位）
  if (hasTaskAdjustmentPending && isSuccess) {
    return (
      <div role="status" className="flex items-center gap-2 rounded-lg border border-warning/30 bg-warning/[0.06] px-4 py-3 text-sm text-foreground">
        <Clock className="h-4 w-4 shrink-0 text-warning-ink" />
        <span>
          <strong className="font-medium">改单待 PDA 拆箱/归还</strong>：仓库已同意改单，尚有已拣/已打包商品待在 PDA「改单确认」扫码归还库位，完成后自动恢复作业。
        </span>
      </div>
    )
  }

  // 阶段 3：最近一次申请被 PDA 拒绝，且当前无挂起（可手动关闭）
  const latestRejected = requests[0]?.status === 3 ? requests[0] : null
  if (latestRejected && dismissedRejectedId !== latestRejected.id) {
    return (
      <div role="status" className="flex items-center justify-between gap-3 rounded-lg border border-destructive/25 bg-destructive/[0.05] px-4 py-2.5 text-sm">
        <div className="flex items-center gap-2 min-w-0 text-foreground">
          <XCircle className="h-4 w-4 shrink-0 text-destructive-ink" />
          <span className="truncate">
            改单申请 <span className="font-mono text-xs">{latestRejected.requestNo}</span> 已被仓库拒绝（{latestRejected.reviewedByName || '仓库作业员'}：{latestRejected.reviewRemark || '未填写原因'}），原单未改动
          </span>
        </div>
        <Button
          size="sm"
          variant="ghost"
          aria-label="关闭拒绝提示"
          className="h-7 w-7 p-0 shrink-0 text-muted-foreground"
          onClick={() => setDismissedRejectedId(latestRejected.id)}
        >
          <X className="h-3.5 w-3.5" />
        </Button>
      </div>
    )
  }

  return null
}
