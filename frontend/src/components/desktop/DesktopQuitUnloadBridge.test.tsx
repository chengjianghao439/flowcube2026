// @vitest-environment jsdom
import { act, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, test, vi } from 'vitest'
import { useDirtyGuard } from '@/hooks/useDirtyGuard'
import { useDirtyGuardStore } from '@/store/dirtyGuardStore'
import { DesktopQuitUnloadBridge } from './DesktopQuitUnloadBridge'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

function Drafts({ sale = true, purchase = true }) {
  useDirtyGuard('/sale/new', sale)
  useDirtyGuard('/sale/new', sale)
  useDirtyGuard('/purchase/new', purchase)
  return <DesktopQuitUnloadBridge />
}

function tryUnload() {
  const event = new Event('beforeunload', { cancelable: true })
  const prevent = vi.spyOn(event, 'preventDefault')
  window.dispatchEvent(event)
  return prevent.mock.calls.length
}

afterEach(() => {
  delete window.flowcubeDesktop
  useDirtyGuardStore.setState({ dirtyTabs: {} })
})

test('销售与采购多份草稿共用一个卸载保护，保存或卸载后解除，网页保持相同行为', async () => {
  const root = createRoot(document.createElement('div'))
  try {
    await act(async () => root.render(<StrictMode><Drafts /></StrictMode>))
    expect(tryUnload()).toBe(1)
    await act(async () => root.render(<StrictMode><Drafts sale={false} /></StrictMode>))
    expect(tryUnload()).toBe(1)
    await act(async () => root.render(<StrictMode><Drafts sale={false} purchase={false} /></StrictMode>))
    expect(tryUnload()).toBe(0)
  } finally {
    await act(async () => root.unmount())
  }
})

test('同一标签多个表单只报一个标题，网页事件不能绕过退出确认，卸载后清理', async () => {
  const root = createRoot(document.createElement('div'))
  const setDirtyTabTitles = vi.fn()
  window.flowcubeDesktop = { isDesktop: true, setDirtyTabTitles }
  try {
    await act(async () => root.render(<StrictMode><Drafts /></StrictMode>))
    expect(setDirtyTabTitles).toHaveBeenLastCalledWith(['新建销售单', '新建采购单'])
    window.dispatchEvent(new Event('flowcube-quit-confirmed'))
    expect(tryUnload()).toBe(1)
    await act(async () => root.render(<StrictMode><Drafts purchase={false} /></StrictMode>))
    expect(setDirtyTabTitles).toHaveBeenLastCalledWith(['新建销售单'])
  } finally {
    await act(async () => root.unmount())
  }
  expect(setDirtyTabTitles).toHaveBeenLastCalledWith([])
  expect(tryUnload()).toBe(0)
})
