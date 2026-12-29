// @vitest-environment jsdom
import { afterEach, expect, test, vi } from 'vitest'
import { useAuthStore } from './authStore'
import { useDirtyGuardStore } from './dirtyGuardStore'

afterEach(() => { vi.unstubAllGlobals() })

test.each(['throw', 'reject', 'cancel', 'confirm'])('原生离开确认 %s 只响应一次，默认继续编辑', async mode => {
  const showMessageBox = vi.fn(() => {
    if (mode === 'throw') throw new Error('窗口已关闭')
    if (mode === 'reject') return Promise.reject(new Error('桌面桥不可用'))
    return Promise.resolve({ response: mode === 'confirm' ? 0 : 1 })
  })
  vi.stubGlobal('flowcubeDesktop', { isDesktop: true, showMessageBox })
  const yes = vi.fn(), no = vi.fn()
  useDirtyGuardStore.getState().showConfirm('未保存的数量将丢失', yes, no)
  await vi.waitFor(() => expect(yes.mock.calls.length + no.mock.calls.length).toBe(1))
  expect(showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
    buttons: ['放弃本次修改', '继续编辑'], defaultId: 1, cancelId: 1,
  }))
  expect(yes).toHaveBeenCalledTimes(mode === 'confirm' ? 1 : 0)
  expect(no).toHaveBeenCalledTimes(mode === 'confirm' ? 0 : 1)
  expect(useDirtyGuardStore.getState().pendingConfirm).toBeNull()
})

test('原生离开确认的失败回调不能跨登录触发', async () => {
  const showMessageBox = vi.fn(async () => {
    useAuthStore.getState().logout()
    throw new Error('窗口已关闭')
  })
  vi.stubGlobal('flowcubeDesktop', { isDesktop: true, showMessageBox })
  const yes = vi.fn(), no = vi.fn()
  useDirtyGuardStore.getState().showConfirm('离开页面', yes, no, 'leave')
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(showMessageBox).toHaveBeenCalledOnce()
  expect(yes).not.toHaveBeenCalled()
  expect(no).not.toHaveBeenCalled()
})
