/**
 * PDA 扫码提示音引擎
 *
 * 针对工业 PDA 小扬声器的发声频段（600Hz–3200Hz）使用离线 DSP 合成并缓存为
 * AudioBuffer：
 * - 零外网依赖、零音频文件加载延迟（连续扫码 0ms 响应）；
 * - 谐波叠加 + 平滑包络 + 响度归一化，彻底替代旧版 80ms 弱单音与 220Hz 发闷锯齿波；
 * - 兼容 Android WebView 硬件广播扫码（无用户手势时自动 resume AudioContext）。
 */
import {
  usePdaSoundStore,
  type PdaErrorSoundId,
  type PdaSoundVolume,
  type PdaSuccessSoundId,
} from '@/store/pdaSoundStore'

export interface PdaSoundOption<T extends string> {
  id: T
  label: string
  hint: string
}

export const PDA_SUCCESS_SOUND_OPTIONS: ReadonlyArray<PdaSoundOption<PdaSuccessSoundId>> = [
  { id: 'crisp-chime',  label: '清脆双音',  hint: '上行双音钟声，清晰悦耳' },
  { id: 'scanner-beep', label: '工业扫码枪', hint: '高频短促单哔，穿透力强' },
  { id: 'marimba',      label: '柔和木琴',  hint: '双音木琴，高频扫码不刺耳' },
  { id: 'bright-bell',  label: '明亮叮咚',  hint: '三音清亮上行，确认感强' },
  { id: 'classic-ding', label: '单声清叮',  hint: '干脆利落的清亮单叮' },
  { id: 'none',         label: '静音',     hint: '关闭扫描成功提示音' },
]

export const PDA_ERROR_SOUND_OPTIONS: ReadonlyArray<PdaSoundOption<PdaErrorSoundId>> = [
  { id: 'double-buzz',   label: '双响警示', hint: '两声有力中低频，绝不听混' },
  { id: 'descend-alert', label: '下行警报', hint: '明显下坠双音，直观提示错误' },
  { id: 'triple-beep',   label: '三连急警', hint: '三连短警报，嘈杂仓穿透强' },
  { id: 'heavy-horn',    label: '沉稳错误音', hint: '饱满共振提示，小喇叭也响亮' },
  { id: 'soft-thud',     label: '温和提示', hint: '安静环境适用的柔和下行音' },
  { id: 'none',          label: '静音',    hint: '关闭扫描失败提示音' },
]

export const PDA_VOLUME_OPTIONS: ReadonlyArray<{ value: PdaSoundVolume; label: string }> = [
  { value: 'low',    label: '低' },
  { value: 'medium', label: '中' },
  { value: 'high',   label: '高' },
]

const VOLUME_GAIN: Record<PdaSoundVolume, number> = {
  low: 0.35,
  medium: 0.68,
  high: 1.0,
}

type Harmonic = [ratio: number, amp: number, decayMul?: number]

interface NoteSpec {
  start: number
  duration: number
  freq: number
  freqEnd?: number
  attack?: number
  decay?: number
  amp?: number
  harmonics: ReadonlyArray<Harmonic>
  wave?: 'sine' | 'soft-square'
}

const SOUND_RECIPES: Record<string, { totalDuration: number; drive: number; notes: ReadonlyArray<NoteSpec> }> = {
  // ── 扫描成功 ───────────────────────────────────────────────────────────────
  'ok:crisp-chime': {
    totalDuration: 0.28,
    drive: 1.25,
    notes: [
      { start: 0.0,   duration: 0.11, freq: 1046.5, attack: 0.004, decay: 16, amp: 0.78, harmonics: [[1, 1], [2, 0.36, 1.5], [3, 0.14, 2.2]] },
      { start: 0.075, duration: 0.19, freq: 1568.0, attack: 0.004, decay: 13, amp: 0.95, harmonics: [[1, 1], [2, 0.32, 1.6], [3, 0.12, 2.4]] },
    ],
  },
  'ok:scanner-beep': {
    totalDuration: 0.105,
    drive: 1.5,
    notes: [
      { start: 0.0, duration: 0.095, freq: 2650, attack: 0.003, decay: 4, amp: 0.92, harmonics: [[1, 1], [2, 0.18, 1.2]] },
    ],
  },
  'ok:marimba': {
    totalDuration: 0.26,
    drive: 1.2,
    notes: [
      { start: 0.0,   duration: 0.11, freq: 1318.5, attack: 0.003, decay: 22, amp: 0.85, harmonics: [[1, 1], [3.98, 0.24, 3.2]] },
      { start: 0.08,  duration: 0.17, freq: 1760.0, attack: 0.003, decay: 17, amp: 0.95, harmonics: [[1, 1], [3.98, 0.22, 3.2]] },
    ],
  },
  'ok:bright-bell': {
    totalDuration: 0.30,
    drive: 1.25,
    notes: [
      { start: 0.0,   duration: 0.09, freq: 1174.7, attack: 0.003, decay: 18, amp: 0.72, harmonics: [[1, 1], [2, 0.3, 1.8]] },
      { start: 0.065, duration: 0.10, freq: 1760.0, attack: 0.003, decay: 17, amp: 0.82, harmonics: [[1, 1], [2, 0.28, 1.8]] },
      { start: 0.13,  duration: 0.16, freq: 2349.3, attack: 0.003, decay: 14, amp: 0.95, harmonics: [[1, 1], [2, 0.22, 2.0]] },
    ],
  },
  'ok:classic-ding': {
    totalDuration: 0.22,
    drive: 1.3,
    notes: [
      { start: 0.0, duration: 0.21, freq: 1760.0, attack: 0.003, decay: 15, amp: 0.95, harmonics: [[1, 1], [2, 0.38, 1.7], [3, 0.16, 2.5]] },
    ],
  },

  // ── 扫描失败 ───────────────────────────────────────────────────────────────
  'err:double-buzz': {
    totalDuration: 0.34,
    drive: 1.65,
    notes: [
      { start: 0.0,   duration: 0.115, freq: 520, attack: 0.004, decay: 4.5, amp: 0.92, wave: 'soft-square', harmonics: [[1, 1], [1.5, 0.48, 1.1], [2, 0.42, 1.3], [3, 0.22, 1.6]] },
      { start: 0.165, duration: 0.165, freq: 460, attack: 0.004, decay: 4.5, amp: 0.96, wave: 'soft-square', harmonics: [[1, 1], [1.5, 0.48, 1.1], [2, 0.42, 1.3], [3, 0.22, 1.6]] },
    ],
  },
  'err:descend-alert': {
    totalDuration: 0.32,
    drive: 1.5,
    notes: [
      { start: 0.0,  duration: 0.13, freq: 760, freqEnd: 680, attack: 0.004, decay: 7, amp: 0.88, harmonics: [[1, 1], [2, 0.45, 1.2], [3, 0.2, 1.6]] },
      { start: 0.14, duration: 0.17, freq: 520, freqEnd: 430, attack: 0.004, decay: 6.5, amp: 0.95, harmonics: [[1, 1], [2, 0.5, 1.2], [3, 0.24, 1.6]] },
    ],
  },
  'err:triple-beep': {
    totalDuration: 0.31,
    drive: 1.6,
    notes: [
      { start: 0.0,  duration: 0.072, freq: 1080, attack: 0.003, decay: 5, amp: 0.9,  wave: 'soft-square', harmonics: [[1, 1], [2, 0.32, 1.3]] },
      { start: 0.11, duration: 0.072, freq: 1080, attack: 0.003, decay: 5, amp: 0.92, wave: 'soft-square', harmonics: [[1, 1], [2, 0.32, 1.3]] },
      { start: 0.22, duration: 0.085, freq: 920,  attack: 0.003, decay: 5, amp: 0.96, wave: 'soft-square', harmonics: [[1, 1], [2, 0.36, 1.3]] },
    ],
  },
  'err:heavy-horn': {
    totalDuration: 0.28,
    drive: 1.7,
    notes: [
      { start: 0.0, duration: 0.27, freq: 440, freqEnd: 410, attack: 0.006, decay: 4.2, amp: 0.95, wave: 'soft-square', harmonics: [[1, 0.85], [2, 0.72, 1.0], [3, 0.45, 1.2], [4, 0.22, 1.5]] },
    ],
  },
  'err:soft-thud': {
    totalDuration: 0.25,
    drive: 1.25,
    notes: [
      { start: 0.0,  duration: 0.10, freq: 640, attack: 0.005, decay: 14, amp: 0.82, harmonics: [[1, 1], [2, 0.25, 1.6]] },
      { start: 0.11, duration: 0.13, freq: 470, attack: 0.005, decay: 12, amp: 0.9,  harmonics: [[1, 1], [2, 0.3, 1.6]] },
    ],
  },

  // ── 警告提示 ───────────────────────────────────────────────────────────────
  'warn:default': {
    totalDuration: 0.24,
    drive: 1.3,
    notes: [
      { start: 0.0,  duration: 0.085, freq: 988, attack: 0.004, decay: 13, amp: 0.82, harmonics: [[1, 1], [2, 0.28, 1.5]] },
      { start: 0.12, duration: 0.105, freq: 988, attack: 0.004, decay: 12, amp: 0.86, harmonics: [[1, 1], [2, 0.28, 1.5]] },
    ],
  },
}

let audioCtx: AudioContext | null = null
let unbindAudioUnlock: (() => void) | null = null
let activePreviewSource: AudioBufferSourceNode | null = null
const bufferCache = new Map<string, AudioBuffer>()

function getAudioCtx(): AudioContext | null {
  if (typeof window === 'undefined') return null
  if (!audioCtx) {
    const AudioCtor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (AudioCtor) {
      audioCtx = new AudioCtor()
      bufferCache.clear()
    }
  }
  return audioCtx
}

export function bindPdaAudioUnlockOnce(): void {
  if (unbindAudioUnlock || typeof window === 'undefined') return
  const unlock = () => {
    try {
      const ctx = getAudioCtx()
      if (ctx && ctx.state === 'suspended') void ctx.resume().catch(() => { /* ignore */ })
    } catch { /* ignore */ }
  }
  // 创建 AudioContext 可能阻塞首键超过 50ms，导致键盘扫码丢掉前缀。
  // 有回车时 document 已收齐扫码串；无回车时等过扫码器 200ms 的自动收尾窗口。
  let idleTimer: number | undefined
  function finishKeyboardUnlock() {
    window.removeEventListener('keydown', afterKey)
    unlock()
  }
  function afterKey(event: KeyboardEvent) {
    window.clearTimeout(idleTimer)
    if (event.key === 'Enter') finishKeyboardUnlock()
    else idleTimer = window.setTimeout(finishKeyboardUnlock, 250)
  }
  window.addEventListener('pointerdown', unlock, { passive: true, once: true })
  window.addEventListener('keydown', afterKey, { passive: true })
  unbindAudioUnlock = () => {
    window.clearTimeout(idleTimer)
    window.removeEventListener('pointerdown', unlock)
    window.removeEventListener('keydown', afterKey)
  }
}

function renderBuffer(ctx: AudioContext, recipeKey: string): AudioBuffer | null {
  const cached = bufferCache.get(recipeKey)
  if (cached) return cached
  const recipe = SOUND_RECIPES[recipeKey]
  if (!recipe) return null

  const sampleRate = ctx.sampleRate || 44100
  const length = Math.max(1, Math.ceil(recipe.totalDuration * sampleRate))
  const buffer = ctx.createBuffer(1, length, sampleRate)
  const data = buffer.getChannelData(0)

  for (const note of recipe.notes) {
    const startIdx = Math.max(0, Math.floor(note.start * sampleRate))
    const noteSamples = Math.max(1, Math.floor(note.duration * sampleRate))
    const endIdx = Math.min(length, startIdx + noteSamples)
    const attack = note.attack ?? 0.004
    const decay = note.decay ?? 12
    const amp = note.amp ?? 0.9
    const releaseStart = Math.max(0, note.duration - 0.012)
    let phase = 0

    for (let i = startIdx; i < endIdx; i += 1) {
      const t = (i - startIdx) / sampleRate
      const progress = t / note.duration
      const f = note.freqEnd != null ? note.freq + (note.freqEnd - note.freq) * progress : note.freq
      phase += (2 * Math.PI * f) / sampleRate

      // 平滑起音 + 指数衰减 + 尾段 12ms 消爆音淡出
      const attackEnv = t < attack ? t / attack : 1
      const releaseEnv = t > releaseStart ? Math.max(0, (note.duration - t) / 0.012) : 1
      let sample = 0
      for (const [ratio, hAmp, decayMul = 1] of note.harmonics) {
        const rawWave = Math.sin(phase * ratio)
        const shaped = note.wave === 'soft-square' ? Math.tanh(rawWave * 2.2) : rawWave
        sample += shaped * hAmp * Math.exp(-decay * decayMul * t)
      }
      data[i] += sample * amp * attackEnv * releaseEnv
    }
  }

  // 软削波与峰值归一化（-0.8 dBFS），保证 PDA 小扬声器清晰响亮且无破音
  let peak = 0
  for (let i = 0; i < length; i += 1) {
    data[i] = Math.tanh(data[i] * recipe.drive)
    const abs = Math.abs(data[i])
    if (abs > peak) peak = abs
  }
  if (peak > 0.001) {
    const norm = 0.92 / peak
    for (let i = 0; i < length; i += 1) data[i] *= norm
  }

  bufferCache.set(recipeKey, buffer)
  return buffer
}

function playRecipe(recipeKey: string, volume: PdaSoundVolume, interruptPrevious = false): void {
  try {
    const ctx = getAudioCtx()
    if (!ctx) return
    const trigger = () => {
      try {
        const buffer = renderBuffer(ctx, recipeKey)
        if (!buffer) return
        if (interruptPrevious && activePreviewSource) {
          try { activePreviewSource.stop() } catch { /* ignore */ }
          activePreviewSource = null
        }
        const src = ctx.createBufferSource()
        const gain = ctx.createGain()
        src.buffer = buffer
        gain.gain.setValueAtTime(VOLUME_GAIN[volume] ?? 1.0, ctx.currentTime)
        src.connect(gain)
        gain.connect(ctx.destination)
        if (interruptPrevious) {
          activePreviewSource = src
          src.onended = () => {
            if (activePreviewSource === src) activePreviewSource = null
          }
        }
        src.start(ctx.currentTime)
      } catch { /* ignore playback errors */ }
    }
    if (ctx.state === 'suspended') {
      void ctx.resume().then(trigger).catch(() => { /* ignore */ })
      return
    }
    trigger()
  } catch { /* ignore unsupported runtime */ }
}

export function playPdaSuccessSound(
  soundId?: PdaSuccessSoundId,
  volume?: PdaSoundVolume,
  options?: { interruptPrevious?: boolean },
): void {
  const prefs = usePdaSoundStore.getState()
  const id = soundId ?? prefs.successSound
  if (id === 'none') return
  playRecipe(`ok:${id}`, volume ?? prefs.volume, Boolean(options?.interruptPrevious))
}

export function playPdaErrorSound(
  soundId?: PdaErrorSoundId,
  volume?: PdaSoundVolume,
  options?: { interruptPrevious?: boolean },
): void {
  const prefs = usePdaSoundStore.getState()
  const id = soundId ?? prefs.errorSound
  if (id === 'none') return
  playRecipe(`err:${id}`, volume ?? prefs.volume, Boolean(options?.interruptPrevious))
}

export function playPdaWarnSound(volume?: PdaSoundVolume): void {
  const prefs = usePdaSoundStore.getState()
  if (prefs.successSound === 'none' && prefs.errorSound === 'none') return
  playRecipe('warn:default', volume ?? prefs.volume, false)
}

/** 测试用：重置模块内单例缓存 */
export function __resetPdaSoundEngineForTest(): void {
  audioCtx = null
  unbindAudioUnlock?.()
  unbindAudioUnlock = null
  activePreviewSource = null
  bufferCache.clear()
}
