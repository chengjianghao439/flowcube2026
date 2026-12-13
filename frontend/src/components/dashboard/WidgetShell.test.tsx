// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { Boxes } from 'lucide-react'
import { WidgetShell } from './WidgetShell'

describe('卡片数据状态', () => {
  it('列表只有内容溢出时进入 Tab 顺序，展开显示全部内容后不多停一站', () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    const host = document.createElement('div')
    const root = createRoot(host)
    try {
      const draw = (rows: number) => act(() => {
        root.render(<WidgetShell title="库存" icon={Boxes} scrollBody><p>{rows} 行</p></WidgetShell>)
      })
      draw(1)
      const list = host.querySelector<HTMLElement>('[role="region"][aria-label="库存"]')!
      expect(list.tabIndex).toBe(-1)
      Object.defineProperty(list, 'clientHeight', { configurable: true, value: 80 })
      Object.defineProperty(list, 'scrollHeight', { configurable: true, value: 160 })
      draw(10)
      expect(list.tabIndex).toBe(0)
      Object.defineProperty(list, 'clientHeight', { configurable: true, value: 160 })
      draw(2)
      expect(list.tabIndex).toBe(-1)
    } finally { act(() => root.unmount()) }
  })

  it('加载时不会误报空数据', () => {
    const html = renderToStaticMarkup(<WidgetShell title="库存" icon={Boxes} loading><p>暂无库存</p></WidgetShell>)
    expect(html).toContain('正在加载库存')
    expect(html).not.toContain('暂无库存')
  })
  it('请求失败时显示重试而非空数据', () => {
    const html = renderToStaticMarkup(<WidgetShell title="库存" icon={Boxes} error={new Error('网络异常')} onRetry={() => {}}><p>暂无库存</p></WidgetShell>)
    expect(html).toContain('重试')
    expect(html).not.toContain('暂无库存')
  })
})
