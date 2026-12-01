/**
 * usePdaFeedback — PDA 操作多维反馈 Hook
 *
 * 提供三种反馈维度（均可独立使用）：
 *  1. 触感震动（Vibration API，Android 支持）
 *  2. 声音提示（Web Audio API 合成音，无需音频文件）
 *  3. 视觉 Flash（返回状态供 UI 渲染）
 *
 * 用法：
 *  const { flash, ok, err, warn } = usePdaFeedback()
 *  ok('扫描成功')    → 绿色 flash + 短震 + 提示音
 *  err('条码无效')   → 红色 flash + 长震 + 错误音
 *  warn('已拣完')    → 黄色 flash + 双震
 */
import { useState, useCallback, useRef, useEffect } from 'react'

export interface FlashState {
  type: 'ok' | 'err' | 'warn'
  msg:  string
}

// ── Web Audio 音效合成 ────────────────────────────────────────────────────────
let audioCtx: AudioContext | null = null
let audioUnlockBound = false
function getAudioCtx() {
  if (!audioCtx) {
    const AudioCtor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (AudioCtor) audioCtx = new AudioCtor()
  }
  return audioCtx
}

function bindAudioUnlockOnce() {
  if (audioUnlockBound || typeof window === 'undefined') return
  audioUnlockBound = true
  const unlock = () => {
    try {
      const ctx = getAudioCtx()
      if (ctx && ctx.state === 'suspended') void ctx.resume().catch(() => { /* ignore */ })
    } catch { /* ignore */ }
  }
  window.addEventListener('pointerdown', unlock, { passive: true, once: true })
  window.addEventListener('keydown', unlock, { passive: true, once: true })
}

function scheduleTone(ctx: AudioContext, freq: number, duration: number, type: OscillatorType, gain: number) {
  const osc = ctx.createOscillator()
  const vol = ctx.createGain()
  osc.connect(vol)
  vol.connect(ctx.destination)
  osc.type = type
  osc.frequency.setValueAtTime(freq, ctx.currentTime)
  vol.gain.setValueAtTime(gain, ctx.currentTime)
  vol.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + duration)
  osc.start(ctx.currentTime)
  osc.stop(ctx.currentTime + duration)
}

function playTone(freq: number, duration: number, type: OscillatorType = 'sine', gain = 0.3) {
  try {
    const ctx = getAudioCtx()
    if (!ctx) return
    // Android WebView 下硬件广播扫码不产生用户点击手势，AudioContext 可能处于 suspended，需先 resume
    if (ctx.state === 'suspended') {
      void ctx.resume().then(() => {
        try { scheduleTone(ctx, freq, duration, type, gain) } catch { /* ignore */ }
      }).catch(() => { /* ignore */ })
      return
    }
    scheduleTone(ctx, freq, duration, type, gain)
  } catch { /* 忽略不支持的环境 */ }
}

function soundOk()   { playTone(880, 0.08, 'sine',   0.25) }                        // 高频短音
function soundErr()  { playTone(220, 0.25, 'sawtooth', 0.3) }                       // 低频长音
function soundWarn() { playTone(550, 0.12, 'triangle', 0.2) }                       // 中频提示

// ── 震动 ──────────────────────────────────────────────────────────────────────
function vibrate(pattern: number | number[]) {
  try { navigator.vibrate?.(pattern) } catch { /* 忽略 */ }
}

// ── Hook ──────────────────────────────────────────────────────────────────────
export function usePdaFeedback(options: {
  sound?:   boolean
  vibrate?: boolean
} = {}) {
  const { sound = true, vibrate: useVibrate = true } = options
  const [flash, setFlash]   = useState<FlashState | null>(null)
  const timerRef            = useRef<ReturnType<typeof setTimeout> | null>(null)

  // 卸载时清理定时器：flash 展示期间组件若卸载（PDA 快速切页），残留的 setTimeout
  // 会在卸载后 setFlash(null) 触发已卸载组件 setState。audioCtx 是模块级单例，
  // 被所有组件共享，不能在单个组件卸载时 close（否则会让其它组件的音效失效）。
  useEffect(() => {
    bindAudioUnlockOnce()
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current)
    }
  }, [])

  function show(type: FlashState['type'], msg: string, ms: number) {
    if (timerRef.current) clearTimeout(timerRef.current)
    setFlash({ type, msg })
    timerRef.current = ms > 0 ? setTimeout(() => setFlash(null), ms) : null
  }

  const ok = useCallback((msg: string, ms = 1500) => {
    show('ok', msg, ms)
    if (sound)      soundOk()
    if (useVibrate) vibrate(60)           // 单次短震
  }, [sound, useVibrate])

  // 错误需读完处理；默认保留到明确清除或下一次反馈，显式传时长仍沿原语义。
  const err = useCallback((msg: string, ms = 0) => {
    show('err', msg, ms)
    if (sound)      soundErr()
    if (useVibrate) vibrate([100, 50, 100]) // 双震
  }, [sound, useVibrate])

  const warn = useCallback((msg: string, ms = 2000) => {
    show('warn', msg, ms)
    if (sound)      soundWarn()
    if (useVibrate) vibrate([60, 40, 60])   // 轻双震
  }, [sound, useVibrate])

  const clear = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current)
    setFlash(null)
  }, [])

  return { flash, ok, err, warn, clear }
}
