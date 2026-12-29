import { useState } from 'react'
import { Check, Warehouse } from 'lucide-react'
import { ensureDeviceSession } from '@/api/pda-session'
import { getDeviceSession, getPendingWarehouseChoice } from '@/lib/pdaDeviceBinding'
import { syncPdaLabelPrinterBinding } from '@/lib/pdaRuntime'
import { Button } from '@/components/ui/button'
import PdaDialog from './PdaDialog'

/** 首次选仓直接显示列表。已有作业仓时只从工作台主动切换。 */
export default function PdaWarehousePicker() {
  const [open, setOpen] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const session = getDeviceSession()
  const choice = session?.warehouseId ? null : getPendingWarehouseChoice()
  const options = choice?.options ?? session?.warehouseOptions ?? []
  const current = session?.warehouseId

  async function select(id?: number) {
    if (pending) return
    setPending(true)
    setError('')
    try {
      const next = await ensureDeviceSession(id)
      if (next) {
        setOpen(false)
        void syncPdaLabelPrinterBinding().catch(() => null)
      } else if (getPendingWarehouseChoice() === choice) {
        setError('未能获取作业仓库，请稍后重试。')
      }
    } finally {
      setPending(false)
    }
  }

  const list = <div className="space-y-2" aria-busy={pending}>
    {options.map(w => (
      <button key={w.id} type="button" disabled={pending || w.id === current}
        className="flex min-h-12 w-full items-center justify-between gap-2 rounded-xl border border-border bg-background px-3 py-2 text-left text-sm font-medium disabled:text-muted-foreground"
        onClick={() => void select(w.id)}>
        <span className="min-w-0 [overflow-wrap:anywhere]">{w.name} <span className="text-xs text-muted-foreground">{w.code}</span></span>
        {w.id === current && <Check className="size-5 shrink-0 text-primary" aria-label="当前仓库" />}
      </button>
    ))}
    {error && <p role="alert" className="text-sm text-destructive-ink">{error}</p>}
  </div>

  if (!current) return (
    <section aria-label="选择作业仓库" className="space-y-3 rounded-2xl border border-border bg-card p-3">
      <h2 className="font-semibold">选择作业仓库</h2>
      {choice?.message && <p className="text-sm text-muted-foreground">{choice.message}</p>}
      {list}
      {!options.length && <Button type="button" variant="outline" size="pda" className="w-full" disabled={pending} onClick={() => void select()}>
        {choice ? '刷新可用仓库' : '重新获取设备票据'}
      </Button>}
    </section>
  )
  const name = session.warehouseName || `#${current}`
  const badge = (
    <span className="inline-flex max-w-full items-center gap-1 rounded-label bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
      <Warehouse className="h-3 w-3 shrink-0" aria-hidden="true" />
      <span className="[overflow-wrap:anywhere]">{name}</span>
    </span>
  )
  if (options.length < 2) return badge
  return <>
    <button
      type="button"
      className="relative inline-flex max-w-full rounded-md after:absolute after:-inset-y-3 after:inset-x-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      aria-haspopup="dialog" aria-expanded={open} aria-label={`切换作业仓库，当前为${name}`}
      onClick={() => { setError(''); setOpen(true) }}
    >
      {badge}
    </button>
    {open && <PdaDialog title="切换作业仓库" description=""
      onDismiss={() => { if (!pending) setOpen(false) }}
      footer={<Button type="button" variant="outline" size="pda" className="w-full" disabled={pending} onClick={() => setOpen(false)}>取消</Button>}>
      {list}
    </PdaDialog>}
  </>
}
