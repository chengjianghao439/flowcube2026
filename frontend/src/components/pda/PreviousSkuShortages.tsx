import { usePendingRequests } from '@/hooks/usePendingRequests'
import { readShortageBody } from '@/lib/pdaShortageRecovery'
import { useShortageReport, type ReportOptions } from './useShortageReport'

function PreviousReport(options: ReportOptions) {
  return useShortageReport(options).notice
}

// 按商品拣货时，原任务可能已移出当前行。单独恢复，避免用新选中的订单替代原订单。
export default function PreviousSkuShortages(options: ReportOptions) {
  const { records } = usePendingRequests()
  if (!options.canPick || !options.skuProductId) return null
  const taskIds = new Map<number, string | undefined>()
  for (const record of records) {
    const request = readShortageBody(record)
    if (request?.fromSku && request.productId === options.skuProductId && request.taskId !== options.taskId) {
      taskIds.set(request.taskId, request.taskNo)
    }
  }
  return <>{[...taskIds].map(([id, taskNo]) => <PreviousReport key={id} {...options} taskId={id} taskNo={taskNo} />)}</>
}
