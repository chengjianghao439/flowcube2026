/** 列表汇总条；超过前端上限截断时显式提示用户缩小筛选范围，不再静默漏数。 */
export default function ListSummary({
  total,
  unit = '条',
  loaded,
  truncated = false,
}: {
  total: number
  unit?: string
  loaded?: number
  truncated?: boolean
}) {
  if (truncated) {
    const loadedText = loaded != null ? `已加载 ${loaded.toLocaleString()} / ` : ''
    return (
      <div className="px-1 py-3 text-xs font-medium text-warning-ink" role="status">
        {loadedText}共 {total.toLocaleString()} {unit}，超过单次加载上限，请缩小查询范围。
      </div>
    )
  }
  return <div className="px-1 py-3 text-xs text-muted-foreground" role="status">共 {total.toLocaleString()} {unit}</div>
}
