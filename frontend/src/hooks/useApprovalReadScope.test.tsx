// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { getApiClientBaseURL, setApiClientBaseURL } from '@/api/clientBase'
import { useAuthStore } from '@/store/authStore'
import { useApprovalReadScope } from './useApprovalReadScope'

const base = getApiClientBaseURL()
const user = { id: 84, username: 'test-user', realName: '合成用户', roleId: 5, roleName: '审批', permissions: ['read', 'write'] }
const login = () => useAuthStore.getState().login(crypto.randomUUID(), null, user)
let root: Root
let view: ReturnType<typeof useApprovalReadScope>
function Reader() {
  view = useApprovalReadScope()
  return null
}

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  login()
  root = createRoot(document.createElement('div'))
  await act(async () => root.render(<Reader />))
})
afterEach(async () => {
  await act(async () => root.unmount())
  setApiClientBaseURL(base)
  useAuthStore.getState().logout()
  vi.unstubAllGlobals()
})

test.each(['服务器', '权限', '角色', '重登'])('一次渲染内切换%s再恢复，旧审批缓存和回调仍失效', async kind => {
  const before = view
  await act(async () => {
    if (kind === '服务器') { setApiClientBaseURL('/next/api'); setApiClientBaseURL(base) }
    else if (kind === '重登') login()
    else {
      const update = useAuthStore.getState().updateUser
      update(kind === '权限' ? { permissions: ['read'] } : { roleCode: 'CHECKER' })
      update({ permissions: user.permissions, roleCode: undefined })
    }
  })
  expect(before.isCurrent()).toBe(false)
  expect(view.key).not.toBe(before.key)
  expect(view.isCurrent()).toBe(true)
})

test('续票、展示名和权限排序变化不丢弃正在核对的审批明细', async () => {
  const before = view
  await act(async () => {
    useAuthStore.getState().setTokens(crypto.randomUUID(), null)
    useAuthStore.getState().updateUser({ realName: '合成用户二', permissions: [...user.permissions].reverse() })
  })
  expect(before.isCurrent()).toBe(true)
  expect(view.key).toBe(before.key)
})
