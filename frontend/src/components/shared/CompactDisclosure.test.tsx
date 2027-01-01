// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, test, vi } from 'vitest'
import { within } from '@testing-library/dom'
import { InlineHelp, SecondaryActions } from './CompactDisclosure'

test('说明与工具栏独立展开，收起时不暴露操作，展开后保留原禁用状态', async () => {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const onAction = vi.fn()
  try {
    await act(async () => root.render(<>
      <InlineHelp label="统计口径">按业务日期统计</InlineHelp>
      <SecondaryActions label="批量操作">
        <button type="button" onClick={onAction}>批量创建</button>
        <button type="button" disabled>批量打印</button>
      </SecondaryActions>
    </>))
    const page = within(host)
    const help = page.getByRole('button', { name: '统计口径', expanded: false })
    const more = page.getByRole('button', { name: '批量操作', expanded: false })
    const panel = document.getElementById(help.getAttribute('aria-controls')!)!
    expect(panel.hidden).toBe(true)
    expect(page.queryByRole('button', { name: '批量创建' })).toBeNull()
    await act(async () => more.click())
    expect(more.getAttribute('aria-expanded')).toBe('true')
    expect(panel.hidden).toBe(true)
    expect((page.getByRole('button', { name: '批量打印' }) as HTMLButtonElement).disabled).toBe(true)
    page.getByRole('button', { name: '批量创建' }).click()
    expect(onAction).toHaveBeenCalledOnce()
    await act(async () => { more.click(); help.click() })
    expect(page.queryByRole('group', { name: '批量操作' })).toBeNull()
    expect(panel.hidden).toBe(false)
    expect(help.getAttribute('aria-expanded')).toBe('true')
  } finally {
    await act(async () => root.unmount())
    host.remove()
  }
})
