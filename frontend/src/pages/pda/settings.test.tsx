// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import PdaSettingsPage from './settings'
import { useThemeStore } from '@/store/themeStore'
import { usePdaSoundStore } from '@/store/pdaSoundStore'

const mocks = vi.hoisted(() => ({
  user: { id: 9, username: 'worker', realName: '小李', roleId: 37, roleName: '仓库作业员', permissions: [] as string[] },
  performSessionLogout: vi.fn(),
  choosing: false,
  credential: { deviceCode: 'PDA-261208-294D', deviceSecret: 'sec', boundAt: '2026-12-08T00:00:00Z' },
  session: { token: 'tok', warehouseId: 1, warehouseName: '预览主仓', expiresAt: null, scopes: [] },
}))

vi.mock('@/store/authStore', () => ({ useAuthStore: (select: (v: { user: typeof mocks.user }) => unknown) => select(mocks) }))
vi.mock('@/lib/authSession', () => ({ performSessionLogout: mocks.performSessionLogout }))
vi.mock('@/lib/pdaDeviceBinding', () => ({
  getDeviceCredential: () => mocks.credential,
  getDeviceSession: () => mocks.choosing ? null : mocks.session,
  getPendingWarehouseChoice: () => mocks.choosing ? { options: [], message: '' } : null,
}))

let host: HTMLDivElement
let root: ReturnType<typeof createRoot>

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  localStorage.clear()
  document.documentElement.classList.remove('dark')
  useThemeStore.getState().setPreference('light')
  usePdaSoundStore.getState().resetDefaults()
  mocks.performSessionLogout.mockReset()
  mocks.choosing = false
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  document.documentElement.classList.remove('dark')
  localStorage.clear()
})

function BindRouteProbe() {
  const location = useLocation()
  return <div>BIND_PAGE:{location.search}</div>
}

function renderPage() {
  return act(async () => {
    root.render(
      <MemoryRouter initialEntries={['/pda/settings']}>
        <Routes>
          <Route path="/pda/settings" element={<PdaSettingsPage />} />
          <Route path="/pda/bind" element={<BindRouteProbe />} />
          <Route path="/pda" element={<div>WORKBENCH_PAGE</div>} />
        </Routes>
      </MemoryRouter>,
    )
  })
}

test('共用设备等待确认作业仓时提示待选仓', async () => {
  mocks.choosing = true
  await renderPage()
  expect(host.textContent).toContain('待选仓')
  expect(host.textContent).not.toContain('待续期')
})

test('设置主页收起外观与提示音选项为菜单栏，外部仅直接暴露退出登录按钮', async () => {
  await renderPage()
  expect(host.textContent).toContain('外观与显示')
  expect(host.textContent).toContain('扫码提示音与震动')
  expect(host.textContent).toContain('设备绑定')
  expect(host.textContent).toContain('检查更新')
  expect(host.textContent).toContain('退出登录')
  // 二级选项默认收起，不直接铺在主页
  expect(host.textContent).not.toContain('工业扫码枪')
  expect(host.textContent).not.toContain('跟随系统')
})

test('点击「外观与显示」进入专用二级页切换浅色、深色与跟随系统，并返回设置主页', async () => {
  await renderPage()
  const appearanceMenu = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes('外观与显示'))
  await act(async () => { appearanceMenu?.click() })

  const darkBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.trim() === '深色')
  const systemBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.trim() === '跟随系统')

  await act(async () => { darkBtn?.click() })
  expect(useThemeStore.getState().preference).toBe('dark')
  expect(document.documentElement.classList.contains('dark')).toBe(true)

  await act(async () => { systemBtn?.click() })
  expect(useThemeStore.getState().preference).toBe('system')

  const backBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes('← 系统设置'))
  await act(async () => { backBtn?.click() })
  expect(host.textContent).toContain('退出登录')
})

test('点击「扫码提示音与震动」进入专用二级页自定义音效、音量与恢复默认', async () => {
  await renderPage()
  const soundMenu = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes('扫码提示音与震动'))
  await act(async () => { soundMenu?.click() })

  const scannerBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.trim() === '工业扫码枪')
  const tripleBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.trim() === '三连急警')
  const lowVolBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.trim() === '低')

  await act(async () => {
    scannerBtn?.click()
    tripleBtn?.click()
    lowVolBtn?.click()
  })

  expect(usePdaSoundStore.getState().successSound).toBe('scanner-beep')
  expect(usePdaSoundStore.getState().errorSound).toBe('triple-beep')
  expect(usePdaSoundStore.getState().volume).toBe('low')

  const resetBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes('恢复默认'))
  await act(async () => { resetBtn?.click() })
  expect(usePdaSoundStore.getState().successSound).toBe('crisp-chime')
  expect(usePdaSoundStore.getState().errorSound).toBe('double-buzz')
  expect(usePdaSoundStore.getState().volume).toBe('high')
})

test('主页支持跳转设备绑定、派发检查更新及二次确认退出登录', async () => {
  await renderPage()
  expect(host.textContent).toContain('PDA-261208-294D · 预览主仓')
  expect(host.textContent).toContain('已绑定')

  const updateBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes('检查更新'))
  const onCheckUpdate = vi.fn()
  window.addEventListener('pda:check-update', onCheckUpdate)
  try {
    await act(async () => { updateBtn?.click() })
    expect(onCheckUpdate).toHaveBeenCalledTimes(1)
  } finally {
    window.removeEventListener('pda:check-update', onCheckUpdate)
  }

  const logoutBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes('退出登录'))
  await act(async () => { logoutBtn?.click() })
  const confirmBtn = Array.from(document.body.querySelectorAll('button')).find(b => b.textContent?.trim() === '确认退出')
  await act(async () => { confirmBtn?.click() })
  expect(mocks.performSessionLogout).toHaveBeenCalledTimes(1)

  const bindBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes('设备绑定'))
  await act(async () => { bindBtn?.click() })
  expect(host.textContent).toContain('BIND_PAGE:?from=settings')
})
