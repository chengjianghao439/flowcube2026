import { useEffect, useState } from 'react'
import type { SaleOrder } from '@/types/sale'
import { useCommercialSaleRead } from '@/hooks/useCommercialSale'
import { Button } from '@/components/ui/button'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { canStartSaleAdjustment } from '@/lib/saleWorkflowStatus'
import CommercialEditor from './CommercialEditor'

/** Freeze the actual owned read once; background refreshes cannot replace an open draft. */
export function ExistingSaleEditor({ saleId, tabPath, adjust = false, onDone }: {
  saleId: number; tabPath: string; adjust?: boolean; onDone: () => void
}) {
  const read = useCommercialSaleRead(saleId)
  const [generation, setGeneration] = useState(0)
  const [baseline, setBaseline] = useState<SaleOrder | null>(null)
  useEffect(() => {
    if (!baseline && read.isFetchedAfterMount && !read.isFetching && !read.isError && read.data?.id === saleId) setBaseline(read.data)
  }, [baseline, read.isFetchedAfterMount, read.isFetching, read.isError, read.data, saleId])
  if (baseline && adjust && (baseline.commercialModel === 'kit-v1' || !canStartSaleAdjustment(baseline))) return <div className="space-y-3 p-4 text-sm" role="status">
    <p>当前订单状态已变化，请返回订单核对可用操作。</p>
    <div className="flex gap-2">
      <Button variant="outline" onClick={onDone}>返回订单</Button>
    </div>
  </div>
  if (baseline) return <CommercialEditor key={generation} order={baseline} owner={read.readOwner} tabPath={tabPath} adjust={adjust}
    ordinaryOnlySave={baseline.commercialModel !== 'kit-v1'} onDone={onDone} onReload={next => { setBaseline(next); setGeneration(value => value + 1) }} />
  if (read.isError) return (
    <div className="p-4" role="alert">
      <QueryErrorState
        title="原单读取失败，无法初始化编辑草稿"
        error={read.error}
        retryLabel="重新读取原单"
        onRetry={() => void read.refetch()}
        extraAction={<Button variant="outline" onClick={onDone}>返回订单</Button>}
      />
    </div>
  )
  return <div className="space-y-3 p-4 text-sm" role="status">
    <p className="text-muted-foreground">正在加载原单…</p>
    <div className="flex gap-2">
      <Button variant="outline" onClick={onDone}>返回订单</Button>
    </div>
  </div>
}
