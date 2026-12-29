import { useMemo, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { captureInboundEditOwner } from '@/hooks/useInboundTaskEditRecovery'
import { qty } from '@/lib/format'

interface Receipt {
  order: string
  barcode: string
  amount: number
  picked?: { barcode: string; qty: number }
}

interface Attempt {
  scope: object
  id: symbol
  receipt?: Receipt
}

// 只关联导致本次等待的已受理操作。漏扫回调不接收条码，也不把之后的成功当作本次回执。
export function usePickRescanNotice(scopeId: number, hasMore: boolean, scanning: boolean, blocked: boolean) {
  const { epoch } = captureInboundEditOwner()
  const scope = useMemo(() => ({ scopeId, epoch }), [scopeId, epoch])
  const current = useRef<Attempt | null>(null)
  const [missed, setMissed] = useState<Attempt | null>(null)

  function begin() {
    const id = Symbol()
    current.current = { scope, id }
    return (receipt: Receipt) => {
      if (current.current?.id !== id) return
      const confirmed = { scope, id, receipt }
      current.current = confirmed
      setMissed(prev => prev?.id === id ? confirmed : prev)
    }
  }

  function onBusyScan() {
    if (current.current?.scope === scope) setMissed(current.current)
  }

  const receipt = missed?.receipt
  const instruction = scanning ? '请先停扫，等本次处理结束。'
    : !hasMore ? '请核对实物和已拣箱码，避免重复取货。'
      : blocked ? '请先核对上次结果，暂勿重扫。'
        : '核对订单和已拣箱码后，只补扫漏掉的箱。'
  const notice = missed?.scope === scope ? (
    <div className="flex w-full items-center gap-2 rounded-xl border border-warning/40 bg-warning/10 pl-3 pr-1 text-left">
      <div role="alert" className="min-w-0 flex-1 py-1.5 text-xs leading-[1.4] [overflow-wrap:anywhere]">
        <p className="font-semibold text-warning-ink">有扫码未计入。{instruction}</p>
        {receipt && <p className="mt-1 text-foreground tabular-nums">
          已计入 {receipt.order} · {receipt.picked && <>原盒 {receipt.barcode} → 取货码 </>}
          <strong>{receipt.picked?.barcode || receipt.barcode} ×{qty(receipt.picked?.qty ?? receipt.amount)}</strong>
        </p>}
      </div>
      <Button type="button" size="sm" variant="outline" className="min-h-11 min-w-11 shrink-0 px-2" onClick={() => setMissed(null)}>
        已核对
      </Button>
    </div>
  ) : null
  return { notice, onBusyScan, begin }
}
