import { Capacitor, SystemBars, SystemBarsStyle } from '@capacitor/core'
import { create } from 'zustand'

export type ThemePreference = 'light' | 'dark' | 'system'
export type ResolvedTheme = 'light' | 'dark'

export const THEME_STORAGE_KEY = 'flowcube_theme'
const BROWSER_THEME_COLOR: Record<ResolvedTheme, string> = {
  light: '#2A67C3',
  dark: '#0A101A',
}
const PDA_STATUSBAR_COLOR: Record<ResolvedTheme, string> = {
  light: '#FFFFFF',
  dark: '#121926',
}

function isThemePreference(value: unknown): value is ThemePreference {
  return value === 'light' || value === 'dark' || value === 'system'
}

export function readStoredThemePreference(): ThemePreference {
  if (typeof window === 'undefined') return 'light'
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY)
    return isThemePreference(raw) ? raw : 'light'
  } catch {
    return 'light'
  }
}

export function resolveTheme(preference: ThemePreference): ResolvedTheme {
  if (preference === 'dark') return 'dark'
  if (preference === 'light') return 'light'
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  }
  return 'light'
}

function syncNativeShellTheme(resolved: ResolvedTheme, preference?: ThemePreference): void {
  if (typeof window === 'undefined') return
  if (preference && typeof window.flowcubeDesktop?.setThemePreference === 'function') {
    try {
      window.flowcubeDesktop.setThemePreference(preference)
    } catch {
      /* ignore IPC failure */
    }
  }
  try {
    if (Capacitor.isNativePlatform()) {
      // Android 透明系统栏显示的是系统窗口底色，两条栏的图标都要按系统日夜模式设置。
      if (Capacitor.getPlatform?.() === 'android') {
        void SystemBars.setStyle({ style: SystemBarsStyle.Default }).catch(() => {})
        return
      }
      void import('@capacitor/status-bar')
        .then(async ({ StatusBar, Style }) => {
          await StatusBar.setStyle({ style: resolved === 'dark' ? Style.Dark : Style.Light })
          await StatusBar.setBackgroundColor({ color: PDA_STATUSBAR_COLOR[resolved] })
        })
        .catch(() => {})
    }
  } catch {
    /* ignore non-native runtime */
  }
}

export function applyThemeToDocument(resolved: ResolvedTheme, preference?: ThemePreference): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  root.classList.toggle('dark', resolved === 'dark')
  root.style.colorScheme = resolved

  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
  if (meta) {
    meta.setAttribute('content', BROWSER_THEME_COLOR[resolved])
  }

  syncNativeShellTheme(resolved, preference)
}

interface ThemeState {
  preference: ThemePreference
  resolved: ResolvedTheme
  setPreference: (preference: ThemePreference) => void
  toggleLightDark: () => void
  syncFromSystem: () => void
}

const initialPreference = readStoredThemePreference()
const initialResolved = resolveTheme(initialPreference)

export const useThemeStore = create<ThemeState>((set, get) => ({
  preference: initialPreference,
  resolved: initialResolved,
  setPreference: (preference) => {
    const resolved = resolveTheme(preference)
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, preference)
    } catch {
      /* ignore storage quota/privacy restrictions */
    }
    applyThemeToDocument(resolved, preference)
    set({ preference, resolved })
  },
  toggleLightDark: () => {
    const next: ThemePreference = get().resolved === 'dark' ? 'light' : 'dark'
    get().setPreference(next)
  },
  syncFromSystem: () => {
    const { preference } = get()
    const resolved = resolveTheme(preference)
    applyThemeToDocument(resolved, preference)
    set({ resolved })
  },
}))

let initialized = false

/**
 * 在 React 首次渲染前同步初始化主题（兼容严格 CSP `script-src 'self'`，不依赖 HTML 内联脚本）。
 */
export function initTheme(): void {
  const preference = readStoredThemePreference()
  const resolved = resolveTheme(preference)
  applyThemeToDocument(resolved, preference)
  useThemeStore.setState({ preference, resolved })

  if (initialized || typeof window === 'undefined') return
  initialized = true

  if (typeof window.matchMedia === 'function') {
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const onMediaChange = () => {
      const { preference, resolved, syncFromSystem } = useThemeStore.getState()
      if (preference === 'system') {
        syncFromSystem()
      } else if (Capacitor.getPlatform?.() === 'android') {
        syncNativeShellTheme(resolved)
      }
    }
    if (typeof media.addEventListener === 'function') {
      media.addEventListener('change', onMediaChange)
    } else if (typeof media.addListener === 'function') {
      media.addListener(onMediaChange)
    }
  }

  window.addEventListener('storage', (event) => {
    if (event.key !== THEME_STORAGE_KEY) return
    const nextPref = readStoredThemePreference()
    const nextResolved = resolveTheme(nextPref)
    applyThemeToDocument(nextResolved, nextPref)
    useThemeStore.setState({ preference: nextPref, resolved: nextResolved })
  })
}
