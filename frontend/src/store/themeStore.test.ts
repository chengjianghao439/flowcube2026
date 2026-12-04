// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { THEME_STORAGE_KEY, initTheme, useThemeStore } from './themeStore'

beforeEach(() => {
  window.localStorage.clear()
  document.documentElement.classList.remove('dark')
  document.documentElement.style.colorScheme = ''
})

afterEach(() => {
  vi.restoreAllMocks()
})

test('默认主题为浅色，并可切换深色、跟随系统并持久化到本地存储', () => {
  initTheme()
  expect(useThemeStore.getState().preference).toBe('light')
  expect(useThemeStore.getState().resolved).toBe('light')
  expect(document.documentElement.classList.contains('dark')).toBe(false)

  useThemeStore.getState().setPreference('dark')
  expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark')
  expect(useThemeStore.getState().resolved).toBe('dark')
  expect(document.documentElement.classList.contains('dark')).toBe(true)
  expect(document.documentElement.style.colorScheme).toBe('dark')

  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn().mockReturnValue({
      matches: false,
      media: '(prefers-color-scheme: dark)',
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    } as MediaQueryList),
  })

  useThemeStore.getState().setPreference('system')
  expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('system')
  expect(useThemeStore.getState().resolved).toBe('light')
  expect(document.documentElement.classList.contains('dark')).toBe(false)
})

test('toggleLightDark 在浅色与深色之间切换', () => {
  useThemeStore.getState().setPreference('light')
  useThemeStore.getState().toggleLightDark()
  expect(useThemeStore.getState().resolved).toBe('dark')
  useThemeStore.getState().toggleLightDark()
  expect(useThemeStore.getState().resolved).toBe('light')
})

test('切换主题时同步浏览器 theme-color 与桌面端 nativeTheme 桥接', () => {
  const meta = document.createElement('meta')
  meta.setAttribute('name', 'theme-color')
  meta.setAttribute('content', '#2A67C3')
  document.head.appendChild(meta)
  const setThemePreference = vi.fn()
  window.flowcubeDesktop = { isDesktop: true, setThemePreference }

  try {
    useThemeStore.getState().setPreference('dark')
    expect(meta.getAttribute('content')).toBe('#0A101A')
    expect(setThemePreference).toHaveBeenCalledWith('dark')

    useThemeStore.getState().setPreference('light')
    expect(meta.getAttribute('content')).toBe('#2A67C3')
    expect(setThemePreference).toHaveBeenCalledWith('light')
  } finally {
    meta.remove()
    delete window.flowcubeDesktop
  }
})
