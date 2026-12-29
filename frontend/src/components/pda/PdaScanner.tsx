/**
 * PdaScanner — 工业级 PDA 扫码输入组件
 *
 * 两种输入模式：
 *  1. 扫码模式（默认）：接收原生广播或全局 keydown，软键盘不弹出，扫码枪直接触发 onScan
 *  2. 手动模式：用户点击「手动输入」按钮后激活，
 *     此时弹出软键盘，输入后回车提交
 *
 * 键盘模拟识别特征：字符间隔 < 50ms + 末尾 Enter（或超时自动 flush）；广播直接给完整条码。
 *
 * 重要：扫码模式**永不聚焦输入框**，进页面/扫码结束都不弹软键盘；
 * 软键盘只在用户主动请求手输后才出现（2026-09-17 用户要求，不要再加 autoFocus 之类的入参）。
 */
import { useRef, useState, useCallback, useEffect, useLayoutEffect } from 'react'
import { isComposingKey } from '@/lib/pdaInput'
import { Loader2, Keyboard, ScanLine, PauseCircle } from 'lucide-react'
import { usePdaScanner } from '@/hooks/usePdaScanner'
import { parseBarcode } from '@/utils/barcode'

const MANUAL_REPEAT_WINDOW_MS = 1000

export type PdaScanOutcome = 'accepted' | 'rejected' | 'ignored' | { kind: 'pending'; requestKey: string }
export interface PdaScanResolution { requestKey: string; outcome: 'accepted' | 'rejected' }

interface PdaScannerProps {
  /** 新接入页面须明确业务结果；旧 void 调用保持原来的收起行为。 */
  onScan: (barcode: string) => void | PdaScanOutcome | Promise<void | PdaScanOutcome>
  /** 只结束与本次待确认原键相同的手输，不能用解除禁用推断成功。 */
  resolution?: PdaScanResolution | null
  /** 页面自动换单、换箱时，未发出的条码不能沿用。仅使用稳定的业务标识。 */
  scanTarget?: string
  onStaleInput?: () => void
  placeholder?: string
  /** 绑定页等需要区分具体录入内容时，给入口和输入框提供同一个名称。 */
  manualEntryLabel?: string
  /** 仅用于含密钥的绑定码。普通条码被拒绝时仍保留原文，方便纠错。 */
  sensitiveManualEntry?: boolean
  disabled?: boolean
  /** 处理中才显示 spinner；等待核对/完成等禁用状态使用暂停说明。 */
  busy?: boolean
  disabledReason?: string
  /** false：仅扫码枪，隐藏手输入口（调拨等强制扫码场景） */
  allowManualEntry?: boolean
  /** 同一条码 1 秒内重复扫描时触发（可选，比如弹提示告诉用户"重复扫码"）；不传则静默丢弃 */
  onDuplicate?: (barcode: string) => void
  /** 拣货扫码处理中另扫了库存码，只通知核对，不保留或自动补交条码。 */
  onBusyContainerScan?: () => void
  /** 仅偏离库位二次确认时允许短时间内的第二次同源实扫 */
  allowIntentionalRepeat?: boolean
}

export default function PdaScanner({
  onScan,
  resolution,
  scanTarget,
  onStaleInput,
  placeholder = '等待扫码…',
  manualEntryLabel,
  sensitiveManualEntry = false,
  disabled = false,
  busy = false,
  disabledReason = '扫码已暂停，请先处理当前提示',
  allowManualEntry = true,
  onDuplicate,
  onBusyContainerScan,
  allowIntentionalRepeat = false,
}: PdaScannerProps) {
  const manualInputRef = useRef<HTMLInputElement>(null)
  const [manualMode, setManualMode] = useState(false)
  const [manualValue, setManualValue] = useState('')
  const [processing, setProcessing] = useState(false)
  const [pendingKey, setPendingKey] = useState<string | null>(null)
  const [focusRequest, setFocusRequest] = useState(0)
  const [scanPulse, setScanPulse] = useState<'ok' | 'err' | null>(null)
  const current = useRef({ disabled, resolution })
  current.current = { disabled, resolution }
  const mounted = useRef(true)
  const flight = useRef<'hardware' | 'manual' | null>(null)
  const lastManualScan = useRef<{ barcode: string; time: number } | null>(null)
  const manualEpoch = useRef(0)
  const manualOpen = useRef(false)
  const previousTarget = useRef(scanTarget)
  const staleDraft = useRef(false)
  const focusTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pulseTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pending = useRef<{ requestKey: string; epoch: number; manual: boolean } | null>(null)
  const paused = disabled || processing || pendingKey !== null

  const triggerScanPulse = useCallback((type: 'ok' | 'err') => {
    if (!mounted.current) return
    if (pulseTimer.current) clearTimeout(pulseTimer.current)
    setScanPulse(type)
    pulseTimer.current = setTimeout(() => {
      if (mounted.current) setScanPulse(null)
    }, type === 'err' ? 420 : 380)
  }, [])

  useEffect(() => {
    const epochRef = manualEpoch
    mounted.current = true
    const onFeedback = (event: Event) => {
      const detail = (event as CustomEvent<{ type?: string }>).detail
      if (detail?.type === 'ok' || detail?.type === 'err') {
        triggerScanPulse(detail.type)
      }
    }
    window.addEventListener('pda:scan-feedback', onFeedback)
    return () => {
      mounted.current = false
      epochRef.current++
      window.removeEventListener('pda:scan-feedback', onFeedback)
      if (focusTimer.current) clearTimeout(focusTimer.current)
      if (pulseTimer.current) clearTimeout(pulseTimer.current)
    }
  }, [triggerScanPulse])

  const closeManual = useCallback(() => {
    manualEpoch.current++
    manualOpen.current = false
    staleDraft.current = false
    setManualMode(false)
    setManualValue('')
    setFocusRequest(0)
    manualInputRef.current?.blur()
  }, [])

  useLayoutEffect(() => {
    if (previousTarget.current !== scanTarget && manualOpen.current && manualValue) staleDraft.current = true
    previousTarget.current = scanTarget
    // 请求在途或待核对时保留原输入和原键。若之后失败，旧输入也不能在新目标上重试。
    if (!staleDraft.current || paused || flight.current || pending.current) return
    closeManual()
    onStaleInput?.()
  }, [scanTarget, manualValue, paused, closeManual, onStaleInput])

  const focusManualInput = useCallback((selectAll = false) => {
    if (!mounted.current || !manualOpen.current || current.current.disabled || flight.current || pending.current) return false
    if (!manualInputRef.current?.isConnected) return false
    manualInputRef.current.focus()
    if (selectAll) manualInputRef.current.select()
    return true
  }, [])

  const resolveManual = useCallback((result?: PdaScanResolution | null) => {
    const original = pending.current
    if (!result || !original || result.requestKey !== original.requestKey || original.epoch !== manualEpoch.current) return
    pending.current = null
    setPendingKey(null)
    if (result.outcome === 'accepted') {
      triggerScanPulse('ok')
      closeManual()
    } else {
      triggerScanPulse('err')
      if (original.manual) setFocusRequest(n => n + 1)
    }
  }, [closeManual, triggerScanPulse])

  useEffect(() => { resolveManual(resolution) }, [resolution, resolveManual])
  useEffect(() => {
    if (focusRequest && !processing && !pendingKey && focusManualInput(true)) setFocusRequest(0)
  }, [disabled, focusRequest, processing, pendingKey, focusManualInput])

  // 同一业务入口；同步闸门覆盖React重渲染前的连续Enter和广播。
  const handleScan = useCallback(async (code: string, source: 'manual' | 'hardware') => {
    if (!code || current.current.disabled || flight.current || pending.current) return
    if (source === 'manual') {
      const now = Date.now()
      // 立即拒绝也可能已结束 await；跨事件循环的同码连按仍静默丢弃，保留原反馈和手输。
      if (lastManualScan.current?.barcode === code && now - lastManualScan.current.time < MANUAL_REPEAT_WINDOW_MS) {
        setFocusRequest(n => n + 1)
        return
      }
      lastManualScan.current = { barcode: code, time: now }
    }
    flight.current = source
    const epoch = manualEpoch.current
    if (focusTimer.current) clearTimeout(focusTimer.current)
    setProcessing(true)
    let result: void | PdaScanOutcome
    try { result = await onScan(code) }
    catch { result = 'rejected' } // 页面负责可见业务原因；拒绝不能被吞成成功或未处理Promise。
    finally { flight.current = null; if (mounted.current) setProcessing(false) }
    if (!mounted.current || epoch !== manualEpoch.current || result === 'ignored') return
    if (typeof result === 'object' && result.kind === 'pending') {
      pending.current = { requestKey: result.requestKey, epoch, manual: source === 'manual' }
      setPendingKey(result.requestKey)
      manualInputRef.current?.blur()
      resolveManual(current.current.resolution)
    } else if (result === 'rejected') {
      triggerScanPulse('err')
      // 只有员工主动打开并提交的手输失败才重新聚焦；硬件失败不弹软键盘。
      if (source === 'manual') setFocusRequest(n => n + 1)
    } else {
      if (result === 'accepted') triggerScanPulse('ok')
      closeManual()
    }
  }, [onScan, closeManual, resolveManual, triggerScanPulse])

  // 手输框中的键盘事件由 hook 忽略；原生广播仍可完成扫码并退出手输模式。
  usePdaScanner({
    onScan: code => { void handleScan(code, 'hardware') },
    enabled: !paused,
    scanTarget,
    onStaleInput,
    canAccept: () => !current.current.disabled && !flight.current && !pending.current,
    busyScan: onBusyContainerScan && {
      active: () => flight.current === 'hardware' && !manualOpen.current,
      onMissed: code => { if (parseBarcode(code).type === 'container') onBusyContainerScan() },
    },
    onDuplicate,
    allowIntentionalRepeat,
  })

  // ── 进入手动输入模式 ──────────────────────────────────────────────────────
  function enterManualMode() {
    if (paused) return
    const epoch = ++manualEpoch.current
    lastManualScan.current = null
    manualOpen.current = true
    setManualMode(true)
    setManualValue('')
    setFocusRequest(0)
    // 延迟 focus，确保 input 渲染完成后再聚焦（触发软键盘）
    focusTimer.current = setTimeout(() => { if (epoch === manualEpoch.current) focusManualInput() }, 80)
  }

  // ── 退出手动输入模式 ──────────────────────────────────────────────────────
  function exitManualMode() {
    if (flight.current || pending.current) return
    if (focusTimer.current) clearTimeout(focusTimer.current)
    closeManual()
  }

  // ── 手动提交 ──────────────────────────────────────────────────────────────
  function commitManual() {
    if (!manualOpen.current || staleDraft.current) return
    const code = manualValue.trim()
    if (!code) return
    if (sensitiveManualEntry) setManualValue('')
    void handleScan(code, 'manual')
  }

  return (
    <div>
      <div
        data-testid="pda-scan-area"
        data-scan-pulse={scanPulse ?? undefined}
        className={`flex min-h-[48px] items-center ${manualMode ? 'flex-wrap gap-x-2 gap-y-0' : 'gap-2.5'} rounded-(--radius-group) border px-3 py-1 transition-all motion-reduce:transition-none ${
          scanPulse === 'ok'
            ? 'pda-scan-pulse-ok '
            : scanPulse === 'err'
              ? 'pda-scan-pulse-err '
              : ''
        }${
          paused
            ? 'border-border/70 bg-muted/60 opacity-80'
            : manualMode
              ? 'border-primary bg-background ring-2 ring-primary/15'
              : 'border-border bg-muted/45 dark:bg-muted/35'
        }`}
      >
        {/* 左侧状态图标（无嵌套方块底框；扫码就绪时右上角附带实时绿点） */}
        <span aria-hidden="true" className="relative flex h-5 w-5 shrink-0 items-center justify-center">
          {paused ? (
            busy || processing
              ? <Loader2 className="h-4 w-4 motion-safe:animate-spin text-primary" />
              : <PauseCircle className="h-4 w-4 text-muted-foreground" />
          ) : manualMode ? (
            <Keyboard className="h-4 w-4 text-primary" />
          ) : (
            <>
              <ScanLine className="h-5 w-5 text-primary" />
              <span className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-success ring-2 ring-card" />
            </>
          )}
        </span>

        {/* 中间主区：默认单行扫码提示 / 手输等宽输入框 / 暂停态文案 */}
        <div className="min-w-0 flex-1">
          {manualMode ? (
            <input
              ref={manualInputRef}
              type={sensitiveManualEntry ? 'password' : undefined}
              inputMode="text"
              enterKeyHint="done"
              data-scanner-manual="true"
              aria-label={manualEntryLabel ?? `手动输入：${placeholder}`}
              value={manualValue}
              readOnly={paused}
              aria-busy={processing || busy}
              onChange={e => { if (!paused) setManualValue(e.target.value) }}
              onKeyDown={e => {
                if (isComposingKey(e)) return
                if (e.key === 'Enter') { e.preventDefault(); if (!e.repeat) commitManual() }
                if (e.key === 'Escape') exitManualMode()
              }}
              placeholder={manualEntryLabel ?? '输入条码后按回车'}
              className="min-h-11 w-full bg-transparent font-mono text-sm text-foreground outline-none placeholder:font-sans placeholder:text-muted-foreground"
              autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
            />
          ) : paused ? (
            <p role="status" className="break-words text-xs font-medium leading-5 text-muted-foreground">
              {busy || processing ? '正在处理扫码结果…' : disabledReason}
            </p>
          ) : (
            <p className="break-words text-balance text-sm font-medium leading-5 text-foreground">
              {placeholder}
            </p>
          )}
        </div>

        {/* 右侧操作：去嵌套边框，改用细分割线 + 紧凑操作按钮 */}
        <div className={`flex shrink-0 items-center gap-1 ${manualMode ? 'w-full justify-end border-t' : ''}`}>
          {manualMode ? (
            <>
              {!sensitiveManualEntry && manualValue.length > 0 && (
                <button type="button" aria-label="全选条码" disabled={paused}
                  onClick={() => focusManualInput(true)}
                  className="mr-auto min-h-11 min-w-11 rounded-md px-2 text-xs font-medium text-info-ink hover:bg-muted disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-ring">
                  全选条码
                </button>
              )}
              {manualValue.trim() && (
                <button
                  type="button"
                  onClick={commitManual}
                  disabled={paused}
                  className="min-h-11 min-w-11 rounded-md bg-primary px-3 py-1.5 text-xs font-semibold text-primary-foreground motion-safe:active:scale-95 disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >确认</button>
              )}
              <button
                type="button"
                onClick={exitManualMode}
                disabled={paused}
                className="min-h-11 min-w-11 rounded-md px-2 text-xs font-medium text-muted-foreground hover:text-foreground active:bg-muted/60 disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >取消</button>
            </>
          ) : allowManualEntry ? (
            <>
              <span aria-hidden="true" className="h-5 w-px bg-border" />
              <button
                type="button"
                onClick={enterManualMode}
                disabled={paused}
                className="inline-flex min-h-11 items-center gap-1 rounded-md px-2 text-xs font-medium text-info-ink hover:bg-primary/10 active:bg-primary/15 transition-colors motion-reduce:transition-none disabled:opacity-40 whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Keyboard className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{manualEntryLabel ?? '手动输入'}</span>
              </button>
            </>
          ) : (
            <>
              <span aria-hidden="true" className="h-5 w-px bg-border" />
              <span className="shrink-0 pl-1.5 text-xs text-muted-foreground whitespace-nowrap">
                仅支持扫码枪
              </span>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
