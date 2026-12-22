import type { InboundTask } from '@/types/inbound-tasks'
/** 无未删容器由服务端资格标志确认；详情已有明细时逐行核对零值，列表摘要（items=[] 且 lineCount>0）按汇总量核对。 */
export function isInboundDraftEditable(task?: InboundTask): boolean {
  if (!task || !Number.isSafeInteger(task.id) || task.id <= 0 || task.draftEditable !== true || task.status !== 1 || task.submittedAt != null) {
    return false
  }
  if (Array.isArray(task.items) && task.items.length > 0) {
    return task.items.every(row => row.receivedQty === 0 && row.putawayQty === 0)
  }
  if (Array.isArray(task.items) && !(Number(task.lineCount) > 0)) {
    return false
  }
  return (task.receivedQty ?? 0) === 0 && (task.putawayQty ?? 0) === 0
}
