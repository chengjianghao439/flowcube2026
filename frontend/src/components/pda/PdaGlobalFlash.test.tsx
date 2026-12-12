// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { toast } from '@/lib/toast'
import { usePdaFeedback } from '@/hooks/usePdaFeedback'
import PdaFlash, { PdaGlobalFlash } from './PdaFlash'

function LocalFlashHarness() {
  const { flash, err } = usePdaFeedback({ sound: false, vibrate: false })
  return (
    <>
      <button type="button" onClick={() => err('页面本地错误')}>触发本地提示</button>
      <PdaFlash flash={flash} />
    </>
  )
}

let host: HTMLDivElement
let root: Root

beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => {
    root.render(
      <>
        <PdaGlobalFlash />
        <LocalFlashHarness />
      </>,
    )
  })
})

afterEach(async () => {
  vi.useRealTimers()
  await act(async () => { root.unmount() })
  host.remove()
})

test('PDA 全局提示收拢到 PdaFlash 单一横幅：一次只显示一条且不渲染桌面 .fc-toast', async () => {
  await act(async () => {
    toast.error('第一次失败')
    toast.error('第二次失败')
  })
  expect(document.querySelectorAll('.fc-toast')).toHaveLength(0)
  const banners = [...document.querySelectorAll('[data-pda-global-flash]')]
  expect(banners).toHaveLength(1)
  expect(banners[0].textContent).toContain('第二次失败')
  expect(banners[0].textContent).not.toContain('第一次失败')
  expect(banners[0].querySelector('[role="alert"]')).not.toBeNull()
})

test('页面触发本地 PdaFlash 时立即清除全局 PdaGlobalFlash，避免同屏双横幅', async () => {
  await act(async () => {
    toast.error('全局接口报错')
  })
  expect(document.querySelectorAll('[data-pda-global-flash]')).toHaveLength(1)

  const btn = host.querySelector('button')!
  await act(async () => { btn.click() })

  expect(document.querySelectorAll('[data-pda-global-flash]')).toHaveLength(0)
  const alerts = host.querySelectorAll('[role="alert"]')
  expect(alerts).toHaveLength(1)
  expect(alerts[0].textContent).toContain('页面本地错误')
})

test('PDA 全局 PdaFlash 到期自动消失', async () => {
  vi.useFakeTimers()
  await act(async () => {
    toast.success('当前已是最新版本', 2000)
  })
  expect(document.querySelector('[data-pda-global-flash]')?.textContent).toContain('当前已是最新版本')
  expect(document.querySelector('[data-pda-global-flash] [role="status"]')).not.toBeNull()

  await act(async () => { await vi.advanceTimersByTimeAsync(2100) })
  expect(document.querySelectorAll('[data-pda-global-flash]')).toHaveLength(0)
})
