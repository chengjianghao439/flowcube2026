import { useRef, useState } from 'react'
import PdaDialog from '@/components/pda/PdaDialog'
import { Button } from '@/components/ui/button'
import { createRequestKey } from '@/lib/requestKey'
import { formatPdaActionError } from '@/utils/displayFormatters'

interface Props {
  label: string
  description: string
  confirm: string
  disabled: boolean
  variant?: 'default' | 'outline' | 'ghost'
  destructive?: boolean
  onConfirm: (key: string) => Promise<void>
}

// 每次打开对应一个意图。断网后仍用同一键重试，不把再次点击当作另一次重盘。
export default function StockcheckDecision({ label, description, confirm, disabled, variant = 'outline', destructive, onConfirm }: Props) {
  const [key, setKey] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const sending = useRef(false)
  function dismiss() {
    if (sending.current) return
    setError('')
    setKey('')
  }
  async function send() {
    if (!key || disabled || sending.current) return
    sending.current = true
    setBusy(true)
    try {
      await onConfirm(key)
      setKey('')
    } catch (e) {
      setError(formatPdaActionError(e, '操作未完成，请刷新后核对'))
    } finally {
      sending.current = false
      setBusy(false)
    }
  }
  return <>
    <Button type="button" variant={variant} className="min-h-11 w-full disabled:bg-muted disabled:text-foreground/80 disabled:opacity-100" disabled={disabled || busy}
      onClick={() => setKey(createRequestKey('stockcheck'))}>{label}</Button>
    {key && (
      <PdaDialog title={label} description={description} onDismiss={dismiss}
        footer={<div className="grid grid-cols-2 gap-2">
          <Button type="button" variant="outline" className="min-h-11" disabled={busy} onClick={dismiss}>返回</Button>
          <Button type="button" variant={destructive ? 'destructive' : 'default'} className="min-h-11"
            loading={busy} disabled={disabled || busy} onClick={() => void send()}>{confirm}</Button>
        </div>}>
        {error ? <p role="alert" className="text-sm text-destructive-ink">{error}</p> : null}
      </PdaDialog>
    )}
  </>
}
