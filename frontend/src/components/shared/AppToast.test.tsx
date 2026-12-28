// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, test, vi } from 'vitest'
import { toast } from '@/lib/toast'
import { AppToast } from './AppToast'

test('原操作确认后只替换自己的提示，同文案不同操作互不覆盖，普通提示仍去重', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  const messages = () => Array.from(document.querySelectorAll('.fc-toast'), el => el.textContent)
  try {
    await act(async () => root.render(<AppToast />))
    await act(async () => {
      toast.warning('尚未收到响应', undefined, 'sale-1')
      toast.warning('尚未收到响应', undefined, 'sale-2')
      toast.error('其他操作失败')
      toast.error('其他操作失败')
    })
    expect(messages()).toEqual(['尚未收到响应', '尚未收到响应', '其他操作失败'])
    await act(async () => toast.success('加急已确认', undefined, 'sale-1'))
    expect(messages()).toEqual(['尚未收到响应', '其他操作失败', '加急已确认'])
    await act(async () => toast.error('加急冲突', undefined, 'sale-2'))
    expect(messages()).toEqual(['其他操作失败', '加急已确认', '加急冲突'])
  } finally {
    await act(async () => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})
