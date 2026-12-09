import { create } from 'zustand'

export type PdaSuccessSoundId =
  | 'crisp-chime'
  | 'scanner-beep'
  | 'marimba'
  | 'bright-bell'
  | 'classic-ding'
  | 'none'

export type PdaErrorSoundId =
  | 'double-buzz'
  | 'descend-alert'
  | 'triple-beep'
  | 'heavy-horn'
  | 'soft-thud'
  | 'none'

export type PdaSoundVolume = 'low' | 'medium' | 'high'

export const PDA_SOUND_STORAGE_KEY = 'flowcube_pda_sound_v1'

export interface PdaSoundPrefs {
  successSound: PdaSuccessSoundId
  errorSound: PdaErrorSoundId
  volume: PdaSoundVolume
  vibrateEnabled: boolean
}

export const DEFAULT_PDA_SOUND_PREFS: PdaSoundPrefs = {
  successSound: 'crisp-chime',
  errorSound: 'double-buzz',
  volume: 'high',
  vibrateEnabled: true,
}

const VALID_SUCCESS = new Set<PdaSuccessSoundId>([
  'crisp-chime',
  'scanner-beep',
  'marimba',
  'bright-bell',
  'classic-ding',
  'none',
])

const VALID_ERROR = new Set<PdaErrorSoundId>([
  'double-buzz',
  'descend-alert',
  'triple-beep',
  'heavy-horn',
  'soft-thud',
  'none',
])

const VALID_VOLUME = new Set<PdaSoundVolume>(['low', 'medium', 'high'])

export function readStoredPdaSoundPrefs(): PdaSoundPrefs {
  if (typeof window === 'undefined') return { ...DEFAULT_PDA_SOUND_PREFS }
  try {
    const raw = window.localStorage.getItem(PDA_SOUND_STORAGE_KEY)
    if (!raw) return { ...DEFAULT_PDA_SOUND_PREFS }
    const parsed = JSON.parse(raw) as Partial<PdaSoundPrefs> | null
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_PDA_SOUND_PREFS }
    return {
      successSound: VALID_SUCCESS.has(parsed.successSound as PdaSuccessSoundId)
        ? (parsed.successSound as PdaSuccessSoundId)
        : DEFAULT_PDA_SOUND_PREFS.successSound,
      errorSound: VALID_ERROR.has(parsed.errorSound as PdaErrorSoundId)
        ? (parsed.errorSound as PdaErrorSoundId)
        : DEFAULT_PDA_SOUND_PREFS.errorSound,
      volume: VALID_VOLUME.has(parsed.volume as PdaSoundVolume)
        ? (parsed.volume as PdaSoundVolume)
        : DEFAULT_PDA_SOUND_PREFS.volume,
      vibrateEnabled: typeof parsed.vibrateEnabled === 'boolean'
        ? parsed.vibrateEnabled
        : DEFAULT_PDA_SOUND_PREFS.vibrateEnabled,
    }
  } catch {
    return { ...DEFAULT_PDA_SOUND_PREFS }
  }
}

function persistPrefs(prefs: PdaSoundPrefs): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(PDA_SOUND_STORAGE_KEY, JSON.stringify(prefs))
  } catch {
    /* ignore storage quota/privacy restrictions */
  }
}

interface PdaSoundState extends PdaSoundPrefs {
  setSuccessSound: (id: PdaSuccessSoundId) => void
  setErrorSound: (id: PdaErrorSoundId) => void
  setVolume: (volume: PdaSoundVolume) => void
  setVibrateEnabled: (enabled: boolean) => void
  resetDefaults: () => void
}

const initial = readStoredPdaSoundPrefs()

export const usePdaSoundStore = create<PdaSoundState>((set, get) => {
  const update = (patch: Partial<PdaSoundPrefs>) => {
    const cur = get()
    const next: PdaSoundPrefs = {
      successSound: patch.successSound ?? cur.successSound,
      errorSound: patch.errorSound ?? cur.errorSound,
      volume: patch.volume ?? cur.volume,
      vibrateEnabled: patch.vibrateEnabled ?? cur.vibrateEnabled,
    }
    persistPrefs(next)
    set(next)
  }

  return {
    ...initial,
    setSuccessSound: (successSound) => update({ successSound }),
    setErrorSound: (errorSound) => update({ errorSound }),
    setVolume: (volume) => update({ volume }),
    setVibrateEnabled: (vibrateEnabled) => update({ vibrateEnabled }),
    resetDefaults: () => update({ ...DEFAULT_PDA_SOUND_PREFS }),
  }
})
