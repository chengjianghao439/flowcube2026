import { useEffect, useRef } from 'react'
import { Button } from '@/components/ui/button'
import type { StockcheckConflictState } from './useStockcheckDraft'

export default function StockcheckConflict({ conflict, retry }: {
  conflict: StockcheckConflictState
  retry: () => void
}) {
  const notice = useRef<HTMLDivElement>(null)
  useEffect(() => { notice.current?.scrollIntoView?.({ block: 'nearest' }) }, [conflict.state])
  return (
    <div ref={notice} role="alert" className="space-y-2 rounded-xl border border-warning/40 bg-warning/10 p-3 text-xs text-warning-ink">
      <p className="text-sm font-semibold">盘点记录已更新，本机输入已保留</p>
      {conflict.state === 'loading' && <p>正在加载最新记录…</p>}
      {conflict.state === 'failed' && (
        <>
          <p>未能读取最新记录，请重新读取后核对。</p>
          <Button type="button" size="pda" variant="outline" className="w-full" onClick={retry}>重新读取</Button>
        </>
      )}
      {conflict.state === 'ready' && (
        <>
          {conflict.differences.map(diff => (
            <div key={diff.barcode} className="space-y-0.5 border-t border-warning/30 pt-1.5 tabular-nums [overflow-wrap:anywhere]">
              <p className="font-mono font-semibold">{diff.barcode}</p>
              <p>已提交 {diff.submitted} · 本机 {diff.local}</p>
              {diff.note && <p>{diff.note}</p>}
            </div>
          ))}
          <p>继续本机会保留你改过的条码和数量，其他条码沿用已提交记录。核对后仍需手动提交。</p>
          <div className="flex gap-2">
            <Button type="button" size="pda" variant="outline" className="flex-1" onClick={() => conflict.resolve(false)}>载入最新</Button>
            <Button type="button" size="pda" variant="outline" className="flex-1" onClick={() => conflict.resolve(true)}>继续本机</Button>
          </div>
        </>
      )}
    </div>
  )
}
