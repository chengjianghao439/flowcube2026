/**
 * usePdaFeedback — PDA 操作多维反馈 Hook
 *
 * 提供三种反馈维度（均可独立使用，受 PDA 系统设置中的提示音与震动偏好控制）：
 *  1. 触感震动（Vibration API，Android 支持）
 *  2. 声音提示（pdaSounds.ts 高清 DSP 提示音，支持在系统设置中自定义成功/失败音效与音量）
 *  3. 视觉 Flash（返回状态供 UI 渲染）
 *
 * 用法：
 *  const { flash, ok, err, warn } = usePdaFeedback()
 *  ok('扫描成功')    → 绿色 flash + 短震 + 成功提示音
 *  err('条码无效')   → 红色 flash + 双震 + 失败提示音
 *  warn('已拣完')    → 黄色 flash + 轻双震 + 警告提示音
 */
import { useState, useCallback, useRef, useEffect } from 'react'
import {
  bindPdaAudioUnlockOnce,
  playPdaErrorSound,
  playPdaSuccessSound,
  playPdaWarnSound,
} from '@/lib/pdaSounds'
import { usePdaSoundStore } from '@/store/pdaSoundStore'

export interface FlashState {
  type: 'ok' | 'err' | 'warn'
  msg:  string
}

// ── 页面级 PdaFlash 触发通知（用于立即收起 PdaGlobalFlash，确保同屏只出现一条横幅）──
const localFlashListeners = new Set<() => void>()

export function subscribePdaLocalFlash(listener: () => void): () => void {
  localFlashListeners.add(listener)
  return () => {
    localFlashListeners.delete(listener)
  }
}

function notifyPdaLocalFlash() {
  for (const listener of localFlashListeners) {
    listener()
  }
}

// ── 广播视觉反馈（供底部 PdaScanner 同步瞬时绿/红边框脉冲）──────────────────
function emitScanFeedback(type: 'ok' | 'err') {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent('pda:scan-feedback', { detail: { type } }))
}

// ── 震动 ──────────────────────────────────────────────────────────────────────
function vibrate(pattern: number | number[]) {
  if (!usePdaSoundStore.getState().vibrateEnabled) return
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
    bindPdaAudioUnlockOnce()
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current)
    }
  }, [])

  function show(type: FlashState['type'], msg: string, ms: number) {
    notifyPdaLocalFlash()
    if (timerRef.current) clearTimeout(timerRef.current)
    setFlash({ type, msg })
    timerRef.current = ms > 0 ? setTimeout(() => setFlash(null), ms) : null
  }

  const ok = useCallback((msg: string, ms = 1500) => {
    show('ok', msg, ms)
    emitScanFeedback('ok')
    if (sound)      playPdaSuccessSound()
    if (useVibrate) vibrate(60)           // 单次短震
  }, [sound, useVibrate])

  // 错误需读完处理；默认保留到明确清除或下一次反馈，显式传时长仍沿原语义。
  const err = useCallback((msg: string, ms = 0) => {
    show('err', msg, ms)
    emitScanFeedback('err')
    if (sound)      playPdaErrorSound()
    if (useVibrate) vibrate([100, 50, 100]) // 双震
  }, [sound, useVibrate])

  const warn = useCallback((msg: string, ms = 2000) => {
    show('warn', msg, ms)
    if (sound)      playPdaWarnSound()
    if (useVibrate) vibrate([60, 40, 60])   // 轻双震
  }, [sound, useVibrate])

  const clear = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current)
    setFlash(null)
  }, [])

  return { flash, ok, err, warn, clear }
}
