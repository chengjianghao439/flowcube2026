import { useId, useState, type ReactNode } from 'react'
import { ChevronDown } from 'lucide-react'
import { Button } from '@/components/ui/button'

type DisclosureProps = { label: string; children: ReactNode }

/** 用于页头的一段补充说明。业务警告、当前查询范围仍放在展开按钮外。 */
export function InlineHelp({ label, children }: DisclosureProps) {
  const [open, setOpen] = useState(false)
  const id = useId()
  return <>
    <button type="button" className="ml-1 inline-flex items-center gap-1 rounded text-primary hover:underline focus-visible:ring-2 focus-visible:ring-ring"
      aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
      {label}<ChevronDown aria-hidden className={open ? 'size-3 rotate-180' : 'size-3'} />
    </button>
    <span id={id} hidden={!open} className="mt-1 block max-w-prose">{children}</span>
  </>
}

/** 展开在工具栏内，操作按钮保留原焦点、禁用状态和对话框归属。 */
export function SecondaryActions({ label, children }: DisclosureProps) {
  const [open, setOpen] = useState(false)
  const id = useId()
  return <>
    <Button type="button" variant="outline" aria-label={label} aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
      {label}<ChevronDown aria-hidden className={open ? 'size-4 rotate-180' : 'size-4'} />
    </Button>
    <div id={id} role="group" aria-label={label} hidden={!open} className="flex flex-wrap items-center gap-2">
      {children}
    </div>
  </>
}
