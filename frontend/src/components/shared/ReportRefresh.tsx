import { Button } from '@/components/ui/button'
import { formatDisplayDateTime } from '@/lib/dateTime'

/** 重读已应用的报表条件，不接收编辑中的日期草稿。 */
export function ReportRefresh({ updatedAt, busy, disabled, onRefresh }: {
  updatedAt?: number
  busy: boolean
  disabled?: boolean
  onRefresh: () => void
}) {
  return <div className="flex flex-wrap items-center gap-2">
    {!!updatedAt && <span className="text-xs tabular-nums text-muted-foreground">最后刷新：{formatDisplayDateTime(new Date(updatedAt))}</span>}
    <Button type="button" variant="outline" disabled={busy || disabled} aria-busy={busy}
      title="按已应用的条件重新获取数据" onClick={onRefresh}>{busy ? '刷新中…' : '立即刷新'}</Button>
  </div>
}
