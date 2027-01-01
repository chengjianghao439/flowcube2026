/** 总数始终取自页面，分页时另外显示已加载量。 */
export function PdaTaskCount({ label, total, unit, shown }: {
  label: string
  total: number
  unit: string
  shown?: number
}) {
  return <p className="text-xs text-muted-foreground tabular-nums">
    {label} · {shown != null && `已显示 ${shown} / 共 `}{total} {unit}
  </p>
}
