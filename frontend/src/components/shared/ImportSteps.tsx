import { useId, useRef, type ChangeEventHandler, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'

/** 导入只负责排版；文件选择、上传和结果处理仍由业务页面管理。 */
export function ImportSteps({ template, upload, compact }: { template: ReactNode; upload: ReactNode; compact?: boolean }) {
  if (compact) return <div className="flex flex-wrap items-center gap-3">{template}{upload}</div>
  return <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
    <section className="space-y-4 rounded-lg border border-border p-4">
      <div><h3 className="text-sm font-medium">准备数据</h3></div>
      {template}
    </section>
    <section className="space-y-4 rounded-lg border border-border p-4">
      <div><h3 className="text-sm font-medium">上传文件</h3></div>
      {upload}
    </section>
  </div>
}

/** 与 importParseWorker 的 XLSX 和 UTF-8 CSV 两条读取路径一致。 */
const importFormats = ['.xlsx', '.csv']

export function ImportFilePicker({ busy, onSelect, compact }: {
  compact?: boolean
  busy: boolean
  onSelect: ChangeEventHandler<HTMLInputElement>
}) {
  const id = useId()
  const input = useRef<HTMLInputElement>(null)
  const formats = importFormats.join('、')
  return <div className={compact ? 'flex flex-wrap items-center gap-3' : 'space-y-1.5'}>
    <Label id={`${id}-formats`} htmlFor={id} className={compact ? 'order-last text-xs font-normal text-muted-foreground' : undefined}>
      支持 {formats}（UTF-8）
    </Label>
    <input id={id} ref={input} type="file" disabled={busy} accept={importFormats.join(',')} className="hidden" onChange={onSelect} />
    <Button type="button" variant="outline" size="sm" className={compact ? undefined : 'w-full'}
      aria-describedby={`${id}-formats`} loading={busy} onClick={() => input.current?.click()}>
      {busy ? '导入中…' : '选择文件并上传'}
    </Button>
  </div>
}
