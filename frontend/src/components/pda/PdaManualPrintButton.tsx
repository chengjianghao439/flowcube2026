import { useEffect, useMemo, useState } from 'react'
import { AlertTriangle, CircleCheck, Printer } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { releasePrintJobsApi, type ReleasePrintJobsResult } from '@/api/print-jobs'
import { triggerPrintPoll } from '@/lib/printQueue'
import { formatPdaActionError } from '@/utils/displayFormatters'

export interface PdaManualPrintButtonProps {
  jobIds: number[]
  label?: string
  compact?: boolean
  className?: string
  onPrinted?: (res: ReleasePrintJobsResult) => void
}

/**
 * PDA 通用手动打印按钮：
 * 业务动作完成后标签处于「待手动打印」态，必须由操作员主动点击此按钮才进入打印队列；
 * 即使忘记点击，也可随时在 ERP「条码打印查询（补打中心）」查到并补打。
 */
export default function PdaManualPrintButton({
  jobIds,
  label = '打印标签',
  compact = false,
  className = '',
  onPrinted,
}: PdaManualPrintButtonProps) {
  const validIds = useMemo(
    () => [...new Set((jobIds || []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))],
    [jobIds],
  )
  const key = validIds.join(',')
  const [phase, setPhase] = useState<'idle' | 'printing' | 'done' | 'warn' | 'error'>('idle')
  const [message, setMessage] = useState<string | null>(null)

  useEffect(() => {
    setPhase('idle')
    setMessage(null)
  }, [key])

  if (!validIds.length) return null

  const handlePrint = async () => {
    if (phase === 'printing' || phase === 'done') return
    setPhase('printing')
    setMessage(null)
    try {
      const CHUNK_SIZE = 100
      const merged: ReleasePrintJobsResult = {
        releasedIds: [],
        alreadyQueuedIds: [],
        failedIds: [],
        voidedIds: [],
        noPrinterCount: 0,
        renderFailedCount: 0,
      }
      for (let i = 0; i < validIds.length; i += CHUNK_SIZE) {
        const chunk = validIds.slice(i, i + CHUNK_SIZE)
        const part = await releasePrintJobsApi(chunk, merged.releasedIds[0] ?? merged.alreadyQueuedIds[0])
        merged.releasedIds.push(...(part.releasedIds ?? []))
        merged.alreadyQueuedIds.push(...(part.alreadyQueuedIds ?? []))
        merged.failedIds.push(...(part.failedIds ?? []))
        merged.voidedIds.push(...(part.voidedIds ?? []))
        merged.noPrinterCount += Number(part.noPrinterCount ?? 0)
        merged.renderFailedCount += Number(part.renderFailedCount ?? 0)
      }
      const res = merged
      const released = res.releasedIds.length
      const existing = res.alreadyQueuedIds.length
      if (released > 0) triggerPrintPoll()
      const summary = [
        released > 0 && `已提交 ${released} 张标签打印`,
        existing > 0 && `${existing} 张已处理，未重复提交`,
      ].filter(Boolean).join('，')
      if (res.failedIds.length > 0 || res.voidedIds.length > 0 || !summary) {
        const reasons: string[] = []
        if (res.noPrinterCount > 0) reasons.push(`${res.noPrinterCount} 张未配置打印机`)
        if (res.renderFailedCount > 0) reasons.push(`${res.renderFailedCount} 张渲染失败`)
        if (res.voidedIds.length > 0) reasons.push(`${res.voidedIds.length} 张标签已失效`)
        if (!reasons.length) reasons.push('未能全部提交打印')
        setPhase('warn')
        setMessage([summary, ...reasons, '请核对打印记录'].filter(Boolean).join('，'))
      } else {
        setPhase('done')
        setMessage(`${summary}，请确认出纸`)
      }
      onPrinted?.(res)
    } catch (e: unknown) {
      setPhase('error')
      setMessage(formatPdaActionError(e, '打印结果未确认，请先核对打印记录和现场纸张'))
    }
  }

  return (
    <div className={`space-y-1.5 ${className}`}>
      <Button
        type="button"
        size={compact ? 'sm' : 'lg'}
        variant={phase === 'done' ? 'outline' : 'default'}
        disabled={phase === 'printing' || phase === 'done'}
        onClick={() => { void handlePrint() }}
        className={compact ? 'min-h-9 w-full font-semibold' : 'min-h-11 w-full font-semibold'}
      >
        {phase === 'done' ? (
          <>
            <CircleCheck className="mr-1.5 h-4 w-4 text-success-ink" aria-hidden="true" />
            <span>已处理（{validIds.length} 张）</span>
          </>
        ) : (
          <>
            <Printer className="mr-1.5 h-4 w-4" aria-hidden="true" />
            <span>{phase === 'printing' ? '提交打印中…' : `${label}（${validIds.length} 张）`}</span>
          </>
        )}
      </Button>

      {phase === 'idle' && (
        <p className="text-xs text-muted-foreground">
          点击后由绑定打印机的电脑处理，可在「条码打印查询」核对结果。
        </p>
      )}
      {phase === 'done' && message && (
        <p role="status" className="text-xs text-success-ink">{message}</p>
      )}
      {(phase === 'warn' || phase === 'error') && message && (
        <p role="alert" className="flex items-start gap-1.5 rounded-lg bg-warning/10 px-2.5 py-1.5 text-xs text-warning-ink">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{message}</span>
        </p>
      )}
    </div>
  )
}
