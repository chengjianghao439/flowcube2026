// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { beforeEach, expect, test, vi } from 'vitest'
import userEvent from '@testing-library/user-event'
import { getByRole, queryByRole } from '@testing-library/dom'
import SettingsPage from './index'
import { useThemeStore } from '@/store/themeStore'
import { useXiaomanPetStore, XIAOMAN_PET_POS_STORAGE_KEY } from '@/store/xiaomanPetStore'
import { PERMISSIONS } from '@/lib/permission-codes'

const state = vi.hoisted(() => ({ canViewCompany: true, canUseAssistant: true }))

vi.mock('@/hooks/usePermission', () => ({
  usePermission: () => ({
    can: (perm: string) => {
      if (perm === PERMISSIONS.SETTINGS_VIEW) return state.canViewCompany
      if (perm === PERMISSIONS.ASSISTANT_USE) return state.canUseAssistant
      return true
    },
  }),
}))

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

beforeEach(() => {
  state.canViewCompany = true
  state.canUseAssistant = true
  useThemeStore.setState({ preference: 'light', resolved: 'light' })
  useXiaomanPetStore.setState({ petEnabled: true, positionResetSeq: 0, panelOpen: false })
  window.localStorage.clear()
})

async function mount() {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={['/settings']}>
        <Routes>
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="/settings/company" element={<div>公司信息目标页</div>} />
        </Routes>
      </MemoryRouter>,
    )
  })
  return {
    host,
    user: userEvent.setup(),
    close: () => {
      act(() => root.unmount())
      host.remove()
    },
  }
}

test('系统设置可切换浅色 / 深色 / 跟随系统主题，并控制小满随行悬浮球显示与统一坐标键重置', async () => {
  window.localStorage.setItem(XIAOMAN_PET_POS_STORAGE_KEY, JSON.stringify({ x: 10, y: 20, docked: 'left' }))
  const view = await mount()
  try {
    const darkBtn = getByRole(view.host, 'button', { name: /深色模式/ })
    await act(async () => {
      await view.user.click(darkBtn)
    })
    expect(useThemeStore.getState().preference).toBe('dark')
    expect(darkBtn.getAttribute('aria-pressed')).toBe('true')

    const resetBtn = getByRole(view.host, 'button', { name: /恢复默认位置/ })
    const beforeSeq = useXiaomanPetStore.getState().positionResetSeq
    await act(async () => {
      await view.user.click(resetBtn)
    })
    expect(useXiaomanPetStore.getState().positionResetSeq).toBe(beforeSeq + 1)
    expect(window.localStorage.getItem(XIAOMAN_PET_POS_STORAGE_KEY)).toBeNull()

    const petSwitch = getByRole(view.host, 'switch')
    expect(petSwitch.getAttribute('aria-checked')).toBe('true')
    await act(async () => {
      await view.user.click(petSwitch)
    })
    expect(useXiaomanPetStore.getState().petEnabled).toBe(false)
    expect(petSwitch.getAttribute('aria-checked')).toBe('false')
    expect((resetBtn as HTMLButtonElement).disabled).toBe(true)
  } finally {
    view.close()
  }
})

test('无小满权限时隐藏桌宠设置区块；无公司信息权限时隐藏公司信息快捷跳转', async () => {
  const view = await mount()
  try {
    const goBtn = getByRole(view.host, 'button', { name: /前往公司信息/ })
    await act(async () => {
      await view.user.click(goBtn)
    })
    expect(view.host.textContent).toContain('公司信息目标页')
  } finally {
    view.close()
  }

  state.canViewCompany = false
  state.canUseAssistant = false
  const viewNoPerm = await mount()
  try {
    expect(queryByRole(viewNoPerm.host, 'button', { name: /前往公司信息/ })).toBeNull()
    expect(queryByRole(viewNoPerm.host, 'switch')).toBeNull()
  } finally {
    viewNoPerm.close()
  }
})

test('Logo 上传输入框仅允许 PNG / JPEG / WebP，拒绝 SVG 防存储型 XSS', async () => {
  const view = await mount()
  try {
    await act(async () => { await view.user.click(getByRole(view.host, 'button', { name: '编辑' })) })
    const fileInput = view.host.querySelector('input[type="file"]') as HTMLInputElement | null
    expect(fileInput).not.toBeNull()
    expect(fileInput?.accept).toBe('.png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp')
    expect(fileInput?.accept).not.toContain('svg')
    expect(view.host.textContent).not.toContain('SVG')
  } finally { view.close() }
})
