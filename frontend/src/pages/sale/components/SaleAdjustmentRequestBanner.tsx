import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, CheckCircle2, Clock, RotateCcw, X, XCircle } from 'lucide-react'
import {
  cancelSaleAdjustmentRequestApi,
  confirmSaleAdjustmentRequestApi,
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
  /** 仓库任务当前是否处于改单挂起态 */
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
  const [confirmingId, setConfirmingId] = useState<number | null>(null)
  const [dismissedRejectedId, setDismissedRejectedId] = useState<number | null>(null)

  const { data: requests = [], isSuccess } = useQuery<SaleAdjustmentRequest[]>({
    queryKey: ['sale-adjustment-requests', saleOrderId],
    queryFn: () => getSaleAdjustmentRequestsApi(saleOrderId),
    enabled: enabled && saleOrderId > 0,
    refetchOnWindowFocus: false,
  })

  if (!enabled) return null

  const activeReq = requests.find(r => r.status === 1 || r.status === 5 || r.status === 6) ?? null

  async function refreshOrderQueries() {
    await Promise.all([
      qc.invalidateQueries({ queryKey: ['sale-adjustment-requests', saleOrderId] }),
      qc.invalidateQueries({ queryKey: ['sale', saleOrderId] }),
      qc.invalidateQueries({ queryKey: ['sales'] }),
    ])
  }

  async function handleConfirm(req: SaleAdjustmentRequest) {
    setConfirmingId(req.id)
    try {
      const res = await confirmSaleAdjustmentRequestApi(saleOrderId, req.id, null, createRequestKey(`adr-confirm-${req.id}`))
      toast.success(
        res.pending
          ? `ERP 已确认改单 ${req.requestNo}，待仓库 PDA 完成拆箱与归还库位`
          : `ERP 已确认改单 ${req.requestNo}，订单明细已生效`,
      )
      await refreshOrderQueries()
    } catch (e) {
      const msg = (e as { response?: { data?: { message?: string } }; message?: string } | null)?.response?.data?.message
        || (e instanceof Error ? e.message : '确认改单生效失败')
      toast.error(msg)
    } finally {
      setConfirmingId(null)
    }
  }

  async function handleCancel(req: SaleAdjustmentRequest) {
    setCancellingId(req.id)
    try {
      await cancelSaleAdjustmentRequestApi(saleOrderId, req.id, createRequestKey(`adr-cancel-${req.id}`))
      toast.success(`已终止改单申请 ${req.requestNo}，仓库任务已恢复正常作业`)
      await refreshOrderQueries()
    } catch (e) {
      const msg = (e as { response?: { data?: { message?: string } }; message?: string } | null)?.response?.data?.message
        || (e instanceof Error ? e.message : '撤回改单申请失败')
      toast.error(msg)
    } finally {
      setCancellingId(null)
    }
  }

  // 阶段 1：存在进行中的改单申请（1=待PDA核查截停 / 5=PDA已回报可截停待ERP确认 / 6=PDA回报无法截停待ERP终止）
  if (activeReq) {
    const diffItems = activeReq.diffSnapshot?.items ?? []
    const isInterceptable = activeReq.status === 5
    const isBlocked = activeReq.status === 6
    const borderTone = isInterceptable
      ? 'border-success/35 bg-success/[0.06]'
      : isBlocked
        ? 'border-destructive/35 bg-destructive/[0.06]'
        : 'border-info/30 bg-info/[0.06]'

    return (
      <div role="status" className={`rounded-lg border px-4 py-3 text-sm space-y-2 ${borderTone}`}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-foreground">
            {isInterceptable ? (
              <CheckCircle2 className="h-4 w-4 shrink-0 text-success-ink" />
            ) : isBlocked ? (
              <AlertTriangle className="h-4 w-4 shrink-0 text-destructive-ink" />
            ) : (
              <Clock className="h-4 w-4 shrink-0 text-info-ink" />
            )}
            <span className="font-medium">
              {isInterceptable
                ? '仓库已回报可截停，待 ERP 确认改单生效'
                : isBlocked
                  ? '仓库回报现场无法截停，待 ERP 终止改单'
                  : '改单申请待 PDA 核查现场可否截停'}
            </span>
            <span className="font-mono text-xs text-muted-foreground">{activeReq.requestNo}</span>
            <span className="text-xs text-muted-foreground">
              任务 {activeReq.taskNo || `#${activeReq.warehouseTaskId}`} 已暂停作业
            </span>
          </div>
          {canCancel && (
            <div className="flex items-center gap-2">
              {isInterceptable && (
                <Button
                  size="sm"
                  disabled={confirmingId === activeReq.id || cancellingId === activeReq.id}
                  onClick={() => void handleConfirm(activeReq)}
                >
                  {confirmingId === activeReq.id ? '确认中…' : '确认改单生效'}
                </Button>
              )}
              <Button
                size="sm"
                variant="outline"
                disabled={cancellingId === activeReq.id || confirmingId === activeReq.id}
                onClick={() => void handleCancel(activeReq)}
              >
                <RotateCcw className="h-3.5 w-3.5 mr-1" />
                {cancellingId === activeReq.id ? '处理中…' : (isBlocked ? '终止改单并恢复原任务' : '撤回申请')}
              </Button>
            </div>
          )}
        </div>
        {(activeReq.pdaReportedByName || activeReq.pdaReportRemark) && (
          <p className="pl-6 text-xs text-muted-foreground">
            仓库现场回报（{activeReq.pdaReportedByName || '库房作业员'}）：{activeReq.pdaReportRemark || (isInterceptable ? '现场已截停，可按 ERP 确认执行改单' : '无法截停')}
          </p>
        )}
        {(activeReq.reason || diffItems.length > 0) && (
          <div className="flex flex-wrap items-center gap-2 pl-6 text-xs">
            {diffItems.map(item => (
              <span
                key={item.productId}
                className="inline-flex items-center gap-1 rounded bg-card px-2 py-0.5 border border-border text-foreground tabular-nums"
              >
                <span className="font-medium">{item.productName}</span>
                <span className="text-muted-foreground">{item.oldQty} → {item.newQty} {item.unit}</span>
                <span className={item.delta > 0 ? 'text-primary font-semibold' : (item.delta < 0 ? 'text-warning-ink font-semibold' : 'text-muted-foreground')}>
                  {item.delta > 0 ? `+${item.delta}` : item.delta}
                </span>
              </span>
            ))}
            {activeReq.reason && (
              <span className="text-muted-foreground">原因：{activeReq.reason}</span>
            )}
          </div>
        )}
      </div>
    )
  }

  // 阶段 2：无待审批申请，但仓库任务仍挂起（ERP 已确认改单，正在等仓库扫码拆箱/归还库位）
  if (hasTaskAdjustmentPending && isSuccess) {
    return (
      <div role="status" className="flex items-center gap-2 rounded-lg border border-warning/30 bg-warning/[0.06] px-4 py-3 text-sm text-foreground">
        <Clock className="h-4 w-4 shrink-0 text-warning-ink" />
        <span>
          <strong className="font-medium">改单待 PDA 拆箱/归还</strong>：ERP 已确认改单生效，尚有已拣/已打包商品待在 PDA「改单确认」扫码归还库位，完成后自动恢复作业。
        </span>
      </div>
    )
  }

  // 阶段 3：历史已拒绝提示（兼容旧记录）
  const latestRejected = requests[0]?.status === 3 ? requests[0] : null
  if (latestRejected && dismissedRejectedId !== latestRejected.id) {
    return (
      <div role="status" className="flex items-center justify-between gap-3 rounded-lg border border-destructive/25 bg-destructive/[0.05] px-4 py-2.5 text-sm">
        <div className="flex items-center gap-2 min-w-0 text-foreground">
          <XCircle className="h-4 w-4 shrink-0 text-destructive-ink" />
          <span className="break-words">
            改单申请 <span className="font-mono text-xs">{latestRejected.requestNo}</span> 已终止（{latestRejected.reviewedByName || '经办人'}：{latestRejected.reviewRemark || '未填写原因'}），原单未改动
          </span>
        </div>
        <Button
          size="sm"
          variant="ghost"
          aria-label="关闭提示"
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
