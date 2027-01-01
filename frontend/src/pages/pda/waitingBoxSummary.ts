import { formatQtyWithUnit } from '@/lib/unitSummary'
import type { InboundTask } from '@/types/inbound-tasks'

/** 仅在明细齐全且共用同一单位时标注箱内数量。列表接口可能只返回汇总。 */
export function waitingBoxSummary(task: Pick<InboundTask, 'items' | 'putawaySummary' | 'lineCount'>) {
  const boxes = `${task.putawaySummary?.waitingContainers ?? 0} 箱`
  const qty = task.putawaySummary?.waitingQty
  const items = task.items ?? []
  const unit = items[0]?.unit?.trim()
  if (!qty || !unit || (task.lineCount != null && task.lineCount !== items.length)) return boxes
  if (!items.every(item => item.unit?.trim() === unit)) return boxes
  return `${boxes}（${formatQtyWithUnit(qty, unit)}）`
}
