import { useState } from 'react'
import { Button } from '@/components/ui/button'

// 按单跟随任务，按商品跟随商品。自动换行和末箱完成都不能让首箱的成功反馈盖掉漏扫提示。
export function usePickRescanNotice(scopeId: number, hasMore: boolean) {
  const [missedFor, setMissedFor] = useState<number | null>(null)
  const notice = missedFor === scopeId ? (
    <div className="flex w-full items-center gap-2 rounded-xl border border-warning/40 bg-warning/10 pl-3 pr-1 text-left">
      <p role="alert" className="min-w-0 flex-1 py-1 text-xs font-semibold leading-5 text-warning-ink">
        {hasMore
          ? '有扫码未计入。请核对订单和已拣箱码，就绪后只补扫漏掉的箱。'
          : '有扫码未计入。请核对实物和已拣箱码，避免重复取货。'}
      </p>
      <Button type="button" size="sm" variant="outline" className="min-h-11 min-w-11 shrink-0 px-2" onClick={() => setMissedFor(null)}>
        已核对
      </Button>
    </div>
  ) : null
  return { notice, onBusyScan: () => setMissedFor(scopeId) }
}
