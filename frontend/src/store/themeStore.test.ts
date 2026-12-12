// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Capacitor, SystemBars, SystemBarsStyle } from '@capacitor/core'
import { StatusBar, Style } from '@capacitor/status-bar'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import config from '../../capacitor.config'
import { THEME_STORAGE_KEY, initTheme, useThemeStore } from './themeStore'

vi.mock('@capacitor/core', async original => ({
  ...await original<typeof import('@capacitor/core')>(),
  SystemBars: { setStyle: vi.fn(async () => {}) },
}))
vi.mock('@capacitor/status-bar', () => ({
  StatusBar: { setStyle: vi.fn(async () => {}), setBackgroundColor: vi.fn(async () => {}) },
  Style: { Dark: 'DARK', Light: 'LIGHT' },
}))

const media = Object.assign(new EventTarget(), { matches: false })

beforeEach(() => {
  media.matches = false
  vi.stubGlobal('matchMedia', () => media)
  window.localStorage.clear()
  document.documentElement.classList.remove('dark')
  document.documentElement.style.colorScheme = ''
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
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

  useThemeStore.getState().setPreference('system')
  expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('system')
  expect(useThemeStore.getState().resolved).toBe('light')
  expect(document.documentElement.classList.contains('dark')).toBe(false)
})

test('Android 主窗口在启动时就让透明状态栏和导航栏图标跟随系统底色', () => {
  const path = resolve(dirname(fileURLToPath(import.meta.url)), '../../android/app/src/main/res/values/styles.xml')
  const xml = new DOMParser().parseFromString(readFileSync(path, 'utf8'), 'application/xml')
  const theme = xml.querySelector('style[name="AppTheme.NoActionBar"]')
  const item = (name: string) => theme?.querySelector(`item[name="android:${name}"]`)?.textContent?.trim()
  expect(item('windowLightStatusBar')).toBe('?attr/isLightTheme')
  expect(item('windowLightNavigationBar')).toBe('?attr/isLightTheme')
  expect(item('statusBarColor')).toBe('@android:color/transparent')
})

test('启动插件不覆盖 Android 的系统栏底色和图标模式', () => {
  expect(config.plugins?.StatusBar).toMatchObject({ style: 'Default', backgroundColor: '#00000000' })
  expect(config.android?.allowMixedContent).toBe(false)
})

test.each(['light', 'dark', 'system'])('Android 初始化与系统日夜切换时同步两条系统栏，页面仍遵循 %s', async preference => {
  vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true)
  vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android')
  localStorage.setItem(THEME_STORAGE_KEY, preference)
  vi.mocked(SystemBars.setStyle).mockRejectedValueOnce(new Error('原生桥暂时不可用'))
  initTheme()
  expect(SystemBars.setStyle).toHaveBeenCalledWith({ style: SystemBarsStyle.Default })
  for (const dark of [true, false]) {
    vi.mocked(SystemBars.setStyle).mockClear()
    media.matches = dark
    media.dispatchEvent(new Event('change'))
    expect(SystemBars.setStyle).toHaveBeenCalledExactlyOnceWith({ style: SystemBarsStyle.Default })
    expect(useThemeStore.getState().preference).toBe(preference)
    expect(document.documentElement.classList.contains('dark')).toBe(preference === 'system' ? dark : preference === 'dark')
  }
  await vi.dynamicImportSettled()
  expect(StatusBar.setStyle).not.toHaveBeenCalled()
  expect(StatusBar.setBackgroundColor).not.toHaveBeenCalled()
})

test('其他原生平台仍按页面主题设置状态栏', async () => {
  vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true)
  vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('ios')
  useThemeStore.getState().setPreference('dark')
  await vi.dynamicImportSettled()
  expect(StatusBar.setStyle).toHaveBeenCalledWith({ style: Style.Dark })
  expect(StatusBar.setBackgroundColor).toHaveBeenCalledWith({ color: '#121926' })
  expect(SystemBars.setStyle).not.toHaveBeenCalled()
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
