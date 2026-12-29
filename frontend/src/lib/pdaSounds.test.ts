// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { usePdaScanner } from '@/hooks/usePdaScanner'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import {
  __resetPdaSoundEngineForTest,
  bindPdaAudioUnlockOnce,
  PDA_ERROR_SOUND_OPTIONS,
  PDA_SUCCESS_SOUND_OPTIONS,
  playPdaErrorSound,
  playPdaSuccessSound,
  playPdaWarnSound,
} from './pdaSounds'
import {
  DEFAULT_PDA_SOUND_PREFS,
  PDA_SOUND_STORAGE_KEY,
  readStoredPdaSoundPrefs,
  usePdaSoundStore,
} from '@/store/pdaSoundStore'

interface MockPlayCall {
  gain: number
  length: number
  peak: number
}

function installMockAudioContext(initialState: 'running' | 'suspended' = 'running') {
  const plays: MockPlayCall[] = []
  const resumeSpy = vi.fn(async () => { state = 'running' })
  let state = initialState

  class FakeAudioContext {
    sampleRate = 44100
    currentTime = 0
    destination = {}
    get state() { return state }
    resume = resumeSpy
    createBuffer(_ch: number, length: number) {
      const channel = new Float32Array(length)
      return {
        length,
        getChannelData: () => channel,
      }
    }
    createGain() {
      const gainObj = {
        value: 1,
        setValueAtTime(v: number) { gainObj.value = v },
      }
      return {
        gain: gainObj,
        connect: vi.fn(),
      }
    }
    createBufferSource() {
      let buf: { length: number; getChannelData: () => Float32Array } | null = null
      let gainRef: { gain: { value: number } } | null = null
      return {
        set buffer(v: { length: number; getChannelData: () => Float32Array } | null) { buf = v },
        get buffer() { return buf },
        onended: null as (() => void) | null,
        connect(target: { gain: { value: number } }) { gainRef = target },
        start() {
          const arr = buf?.getChannelData() ?? new Float32Array(0)
          let peak = 0
          for (let i = 0; i < arr.length; i += 1) {
            const abs = Math.abs(arr[i])
            if (abs > peak) peak = abs
          }
          plays.push({ gain: gainRef?.gain.value ?? 1, length: arr.length, peak })
        },
        stop: vi.fn(),
      }
    }
  }

  vi.stubGlobal('AudioContext', FakeAudioContext)
  return { plays, resumeSpy }
}

beforeEach(() => {
  localStorage.clear()
  __resetPdaSoundEngineForTest()
  usePdaSoundStore.getState().resetDefaults()
})

afterEach(() => {
  vi.unstubAllGlobals()
  __resetPdaSoundEngineForTest()
  localStorage.clear()
})

test.each([true, false])('冷启动音频耗时 120ms 不能截断第一串键盘扫码，有回车 %s', async withEnter => {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const onScan = vi.fn()
  const resume = vi.fn(async () => {})
  vi.stubGlobal('AudioContext', class {
    state = 'suspended'
    resume = resume
    constructor() { vi.setSystemTime(Date.now() + 120) }
  })
  const root = createRoot(document.createElement('div'))
  function Scanner() {
    usePdaScanner({ onScan })
    return null
  }
  try {
    bindPdaAudioUnlockOnce()
    bindPdaAudioUnlockOnce()
    await act(async () => root.render(createElement(Scanner)))
    const keys = [...'I000123']
    if (withEnter) keys.push('Enter')
    for (const key of keys) {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
      vi.advanceTimersByTime(10)
    }
    if (!withEnter) vi.advanceTimersByTime(210)
    expect(onScan).toHaveBeenCalledExactlyOnceWith('I000123')
    vi.advanceTimersByTime(300)
    expect(resume).toHaveBeenCalledTimes(1)
    expect(onScan.mock.invocationCallOrder[0]).toBeLessThan(resume.mock.invocationCallOrder[0])
  } finally {
    await act(async () => root.unmount())
    __resetPdaSoundEngineForTest()
    vi.useRealTimers()
  }
})

test('触摸仍立即唤醒音频，重复注册不重复唤醒', () => {
  const { resumeSpy } = installMockAudioContext('suspended')
  bindPdaAudioUnlockOnce()
  bindPdaAudioUnlockOnce()
  window.dispatchEvent(new Event('pointerdown'))
  expect(resumeSpy).toHaveBeenCalledTimes(1)
})

test('全部内置成功与失败提示音均能生成归一化非零波形，静音项不触发播放', () => {
  const { plays } = installMockAudioContext('running')

  for (const opt of PDA_SUCCESS_SOUND_OPTIONS) {
    const before = plays.length
    playPdaSuccessSound(opt.id, 'high')
    if (opt.id === 'none') {
      expect(plays.length).toBe(before)
    } else {
      expect(plays.length).toBe(before + 1)
      expect(plays[plays.length - 1].length).toBeGreaterThan(2000)
      expect(plays[plays.length - 1].peak).toBeGreaterThan(0.85)
      expect(plays[plays.length - 1].peak).toBeLessThanOrEqual(0.95)
    }
  }

  for (const opt of PDA_ERROR_SOUND_OPTIONS) {
    const before = plays.length
    playPdaErrorSound(opt.id, 'medium')
    if (opt.id === 'none') {
      expect(plays.length).toBe(before)
    } else {
      expect(plays.length).toBe(before + 1)
      expect(plays[plays.length - 1].gain).toBeCloseTo(0.68, 2)
      expect(plays[plays.length - 1].peak).toBeGreaterThan(0.85)
    }
  }
})

test('Android 硬件广播无手势场景下 suspended 状态自动 resume 后再播放，全静音时警告音也静音', async () => {
  const { plays, resumeSpy } = installMockAudioContext('suspended')
  playPdaSuccessSound('scanner-beep', 'low')
  expect(resumeSpy).toHaveBeenCalledTimes(1)
  await Promise.resolve()
  expect(plays.length).toBe(1)
  expect(plays[0].gain).toBeCloseTo(0.35, 2)

  usePdaSoundStore.getState().setSuccessSound('none')
  usePdaSoundStore.getState().setErrorSound('none')
  playPdaWarnSound()
  expect(plays.length).toBe(1)
})

test('提示音偏好持久化到 localStorage 且坏数据自动回退默认值', () => {
  usePdaSoundStore.getState().setSuccessSound('marimba')
  usePdaSoundStore.getState().setErrorSound('triple-beep')
  usePdaSoundStore.getState().setVolume('medium')
  usePdaSoundStore.getState().setVibrateEnabled(false)

  expect(readStoredPdaSoundPrefs()).toEqual({
    successSound: 'marimba',
    errorSound: 'triple-beep',
    volume: 'medium',
    vibrateEnabled: false,
  })

  localStorage.setItem(PDA_SOUND_STORAGE_KEY, '{invalid-json')
  expect(readStoredPdaSoundPrefs()).toEqual(DEFAULT_PDA_SOUND_PREFS)
})
