/** 仅供作业进度展示。保留 0 和 100 给尚未开始和实际达标，业务判定仍用原数量。 */
export function progressPercent(done: number, total: number): number {
  if (!Number.isFinite(done) || !Number.isFinite(total) || total <= 0 || done <= 0) return 0
  if (done >= total) return 100
  return Math.max(1, Math.min(99, Math.round((done / total) * 100)))
}
