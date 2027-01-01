// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAuthStore } from '@/store/authStore'
import { useCompanyStore } from '@/store/companyStore'
import ApprovalCard from './ApprovalCard'
import type { AgentProposal } from './types'

const { review } = vi.hoisted(() => ({ review: vi.fn() }))
vi.mock('@/api/assistant', () => ({ getProposalPurchasePricesApi: review, downloadProposalDraft: vi.fn() }))

const card: AgentProposal = {
  id: 'p-1', sessionId: 's-1', toolName: 'purchase.create_draft', status: 'pending_confirm',
  riskTier: 'R2', revision: 3, purchasePriceReview: 'available', exportable: true, expiresAt: '', createdAt: '', updatedAt: '',
  preview: { title: '采购草稿', summaryFields: [{ label: '商品行数', value: '1 行' }] },
}
const prices = {
  id: card.id, revision: card.revision,
  preview: { ...card.preview, summaryFields: [{ label: '采购总额', value: '¥62.86' }] },
}

describe('小满采购确认卡的进价展示', () => {
  let node: HTMLDivElement
  let root: Root
  const render = (proposal = card, compact = false) => act(() => root.render(<ApprovalCard proposal={proposal} compact={compact} />))
  const button = (text: string) => Array.from(node.querySelectorAll('button')).find(el => el.textContent?.includes(text))
  const click = (text: string) => act(async () => { button(text)!.click() })

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    review.mockReset().mockResolvedValue(prices)
    node = document.createElement('div')
    document.body.appendChild(node)
    root = createRoot(node)
  })

  afterEach(() => {
    act(() => root.unmount())
    node.remove()
    vi.unstubAllGlobals()
  })

  it.each([false, true])('仅在员工点击后加载，不写回对话卡。隐藏后重新查看要再次鉴权，紧凑显示 %s', async compact => {
    render(card, compact)
    expect(review).not.toHaveBeenCalled()
    expect(button('导出含进价 Excel')).toBeUndefined()
    expect(node.textContent).not.toContain('62.86')
    await click('查看进价')
    expect(review).toHaveBeenCalledWith(card.id, 3, expect.any(AbortSignal))
    expect(button('导出含进价 Excel')).toBeDefined()
    expect(node.textContent).toContain('62.86')
    expect(JSON.stringify(card)).not.toContain('62.86')
    expect(button('隐藏进价')?.getAttribute('aria-expanded')).toBe('true')
    await click('隐藏进价')
    expect(node.textContent).not.toContain('62.86')
    await click('查看进价')
    expect(review).toHaveBeenCalledTimes(2)
    act(() => { window.dispatchEvent(new Event('blur')) })
    expect(node.textContent).not.toContain('62.86')
  })

  it('更新版本、变更权限、切账号或账套后不保留价格，也不显示迟到响应', async () => {
    let complete!: (value: typeof prices) => void
    review.mockImplementationOnce(() => new Promise(resolve => { complete = resolve }))
    render()
    await click('查看进价')
    render({ ...card, revision: 4 })
    expect(review.mock.calls[0][2].aborted).toBe(true)
    await act(async () => { complete(prices) })
    expect(node.textContent).not.toContain('62.86')
    render()
    await click('查看进价')
    expect(node.textContent).toContain('62.86')
    act(() => useCompanyStore.setState(s => ({ companyId: s.companyId + 1 })))
    expect(node.textContent).not.toContain('62.86')
    await click('查看进价')
    act(() => useAuthStore.setState(s => ({ sessionGeneration: s.sessionGeneration + 1 })))
    expect(node.textContent).not.toContain('62.86')
    await click('查看进价')
    render({ ...card, purchasePriceReview: 'denied' })
    expect(node.textContent).not.toContain('62.86')
    expect(button('查看进价')).toBeUndefined()
    expect(node.textContent).toContain('无权查看进价')
    render({ ...card, redacted: true })
    expect(button('查看进价')).toBeUndefined()
  })

  it('失权或返回版本不符时保持隐藏并提示，不在错误文案中复述原价', async () => {
    review.mockRejectedValueOnce(Object.assign(new Error('采购价 62.86'), { status: 403 }))
    render()
    await click('查看进价')
    expect(node.textContent).toContain('无权查看进价')
    expect(node.textContent).not.toContain('62.86')
    expect(button('查看进价')).toBeUndefined()
    expect(button('导出 Excel')).toBeUndefined()
    expect(button('导出 PDF')).toBeUndefined()
    act(() => { window.dispatchEvent(new Event('blur')) })
    expect(button('查看进价')).toBeUndefined()
    review.mockResolvedValueOnce({ ...prices, revision: 2 })
    render({ ...card, id: 'p-2' })
    await click('查看进价')
    expect(node.textContent).toContain('刷新')
    expect(node.textContent).not.toContain('62.86')
  })
})
