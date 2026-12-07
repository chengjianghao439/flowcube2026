import { useRef, useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { AlertTriangle } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { getPendingTaskShortagesApi, resolveTaskShortageApi } from '@/api/warehouse-tasks'
import { createRequestKey } from '@/lib/requestKey'
import { useInvalidate } from '@/hooks/useInvalidate'
import { toast } from '@/lib/toast'
import { qty as formatQty } from '@/lib/format'

interface SaleTaskShortageBannerProps {
  saleOrderId: number
  enabled: boolean
  canResolve: boolean
}

export default function SaleTaskShortageBanner({ saleOrderId, enabled, canResolve }: SaleTaskShortageBannerProps) {
  const invalidate = useInvalidate()
  const keyRef = useRef<Record<string, string>>({})
  const [busyId, setBusyId] = useState<number | null>(null)

  const query = useQuery({
    queryKey: ['warehouse-task-shortages', 'pending', saleOrderId],
    queryFn: () => getPendingTaskShortagesApi(saleOrderId),
    enabled: enabled && saleOrderId > 0,
    staleTime: 15_000,
  })

  const resolveMut = useMutation({
    mutationFn: ({ shortageId, action }: { shortageId: number; action: 'resume' | 'short_ship' }) => {
      const cacheKey = `${shortageId}:${action}`
      if (!keyRef.current[cacheKey]) keyRef.current[cacheKey] = createRequestKey('shortage-resolve')
      setBusyId(shortageId)
      return resolveTaskShortageApi(shortageId, { action }, keyRef.current[cacheKey])
    },
    onSuccess: (_res, vars) => {
      delete keyRef.current[`${vars.shortageId}:${vars.action}`]
      setBusyId(null)
      toast.success(vars.action === 'short_ship' ? '已同意按实拣短发并释放缺口预占' : '已解除报缺挂起，仓库可继续拣货')
      void query.refetch()
      invalidate('sale_update')
    },
    onError: (e: unknown) => {
      setBusyId(null)
      toast.error(e instanceof Error ? e.message : '处置报缺失败')
    },
  })

  const list = query.data ?? []
  if (!list.length) return null

  return (
    <div role="status" className="rounded-lg border border-warning/40 bg-warning/10 p-3 space-y-2 text-sm">
      <div className="flex items-center gap-2 font-medium text-warning-ink">
        <AlertTriangle className="h-4 w-4 shrink-0" />
        <span>仓库现场报缺/破损待处置（{list.length} 条）</span>
      </div>
      <div className="space-y-2">
        {list.map((s) => (
          <div key={s.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/25 bg-background/80 px-3 py-2 text-xs">
            <div className="min-w-0 space-y-0.5">
              <p className="font-medium text-foreground">
                任务 <span className="font-mono">{s.taskNo}</span> · {s.productName || s.productCode}（{s.reasonLabel}，缺口 <b className="tabular-nums">{formatQty(s.shortageQty)}</b> {s.unit || ''}）
              </p>
              <p className="text-muted-foreground">
                上报人：{s.reportedByName || '仓管'}{s.remark ? ` · 备注：${s.remark}` : ''}
              </p>
            </div>
            {canResolve && (
              <div className="flex items-center gap-2 shrink-0">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={resolveMut.isPending && busyId === s.id}
                  onClick={() => resolveMut.mutate({ shortageId: s.id, action: 'resume' })}
                >
                  已补货恢复拣货
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={resolveMut.isPending && busyId === s.id}
                  onClick={() => resolveMut.mutate({ shortageId: s.id, action: 'short_ship' })}
                >
                  同意按实拣短发
                </Button>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}
