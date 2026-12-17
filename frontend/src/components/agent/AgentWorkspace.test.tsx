// @vitest-environment jsdom
import { act } from 'react'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
import { createRoot, type Root } from 'react-dom/client'
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import AgentWorkspace from './AgentWorkspace'
import ApprovalCard from './ApprovalCard'
import MessageText from './MessageText'
import type { AgentProposal } from './types'

const mockApi = vi.hoisted(() => ({
  getAssistantMeApi: vi.fn(),
  getAssistantCapabilitiesApi: vi.fn(),
  listAssistantSessionsApi: vi.fn(),
  getAssistantSessionDetailApi: vi.fn(),
  streamAgentTurn: vi.fn(),
  streamApproveProposal: vi.fn(),
  streamBatchApproveProposals: vi.fn(),
  streamRejectProposal: vi.fn(),
  recoverProposalApi: vi.fn(),
  deleteAssistantSessionApi: vi.fn(),
  downloadProposalDraft: vi.fn(),
}))

vi.mock('@/api/assistant', async () => {
  const actual = await vi.importActual<typeof import('@/api/assistant')>('@/api/assistant')
  return {
    ...actual,
    ...mockApi,
  }
})

describe('AgentWorkspace v2', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    vi.clearAllMocks()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    mockApi.getAssistantMeApi.mockResolvedValue({
      id: 1,
      username: 'admin',
      realName: '管理员',
      roleName: '超级管理员',
      warehouseScope: '全部仓库',
    })
    mockApi.getAssistantCapabilitiesApi.mockResolvedValue({
      allowedCount: 2,
      totalCount: 2,
      items: [
        { name: 'inventory.inspect', label: '库存全维核查', domain: 'inventory', riskTier: 'R0', description: '查库存', allowed: true, missingPermissions: [] },
        { name: 'sale.create_draft', label: '新建销售订单草稿', domain: 'sale', riskTier: 'R2', description: '建草稿', allowed: true, missingPermissions: [] },
      ],
      forbidden: [
        { key: 'physical_delete', label: '物理删除单据', reason: '高危禁区' },
      ],
    })
    mockApi.listAssistantSessionsApi.mockResolvedValue({ sessions: [] })
  })

  afterEach(() => {
    act(() => { root.unmount() })
    container.remove()
  })

  it('renders autonomous welcome workspace and opens dynamic capabilities modal', async () => {
    await act(async () => {
      root.render(
        <MemoryRouter>
          <AgentWorkspace />
        </MemoryRouter>,
      )
      await Promise.resolve()
    })

    expect(container.textContent).toContain('直接告诉我你想达成的业务目标')
    const permBtn = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('我的权限'))
    expect(permBtn).toBeTruthy()
    await act(async () => {
      permBtn!.click()
    })
    expect(document.body.textContent).toContain('我的小满可用能力与安全边界')
    const list = document.querySelector<HTMLElement>('[role="region"][aria-label="小满权限明细"]')
    expect(list?.tabIndex).toBe(0)
    list!.focus()
    expect(document.activeElement).toBe(list)
    expect(document.body.textContent).toContain('库存全维核查')
    expect(document.body.textContent).toContain('物理删除单据')
  })

  it('renders Markdown tables and inline navigation buttons in MessageText', () => {
    const onNavigate = vi.fn()
    const md = [
      '## 核查结果',
      '',
      '| 商品 | 现存 |',
      '| --- | --- |',
      '| 缓冲铰链 | 120 |',
      '',
      '查看 [[销售订单|/sale]]',
    ].join('\n')

    act(() => {
      root.render(<MessageText text={md} onNavigate={onNavigate} />)
    })
    expect(container.textContent).toContain('核查结果')
    expect(container.textContent).toContain('缓冲铰链')
    const btn = Array.from(container.querySelectorAll('button')).find(b => b.textContent === '销售订单')
    expect(btn).toBeTruthy()
    act(() => { btn!.click() })
    expect(onNavigate).toHaveBeenCalledWith('/sale')
  })

  it('renders universal ApprovalCard and triggers approve/recover callbacks', () => {
    const onApprove = vi.fn()
    const onReject = vi.fn()
    const onRecover = vi.fn()
    const proposal: AgentProposal = {
      id: 'prop-1',
      sessionId: 'sess-1',
      toolName: 'sale.create_draft',
      riskTier: 'R2',
      status: 'pending_confirm',
      revision: 1,
      preview: {
        title: '新建销售订单草稿 · 远山装饰',
        actionLabel: '确认创建销售草稿',
        summaryFields: [{ label: '预计总额', value: '¥250.00', emphasis: true }],
        alerts: [{ severity: 'warning', title: '单价提醒', detail: '低于历史均价 15%' }],
      },
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }

    act(() => {
      root.render(<ApprovalCard proposal={proposal} onApprove={onApprove} onReject={onReject} onRecover={onRecover} />)
    })
    expect(container.textContent).toContain('新建销售订单草稿 · 远山装饰')
    expect(container.textContent).toContain('¥250.00')
    const approveBtn = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('确认创建销售草稿'))
    expect(approveBtn).toBeTruthy()
    act(() => { approveBtn!.click() })
    expect(onApprove).toHaveBeenCalledWith(proposal)

    for (const status of ['executing', 'verifying', 'result_unknown'] as const) {
      const card = { ...proposal, status }
      act(() => { root.render(<ApprovalCard proposal={card} onRecover={onRecover} />) })
      const buttons = Array.from(container.querySelectorAll('button'))
      const recoverBtn = buttons.find(b => b.textContent?.includes('核对原执行结果'))
      expect(recoverBtn).toBeTruthy()
      expect(buttons.some(b => b.textContent?.includes('确认创建销售草稿'))).toBe(false)
      act(() => { recoverBtn!.click() })
      expect(onRecover).toHaveBeenCalledWith(card)
    }
  })

  it('区分保存和核验，桌宠与工作台仅在核验后允许打开原单', () => {
    const onRecover = vi.fn()
    const onNavigate = vi.fn()
    const proposal: AgentProposal = {
      id: 'mock-card', sessionId: 'mock-session', toolName: 'sale.create_draft', riskTier: 'R2',
      status: 'succeeded', revision: 1, preview: { title: '模拟销售单' },
      createdAt: '', updatedAt: '', expiresAt: '',
    }
    for (const compact of [false, true]) {
      for (const verified of [false, undefined, true]) {
        const card = { ...proposal, verification: { verified, route: '/sale/7', orderNo: 'M7' } }
        act(() => root.render(<ApprovalCard proposal={card} compact={compact} onRecover={onRecover} onNavigate={onNavigate} />))
        const buttons = Array.from(container.querySelectorAll('button'))
        const open = buttons.find(b => b.textContent?.includes('打开单据'))
        const retry = buttons.find(b => b.textContent?.includes('重新核验'))
        if (verified) {
          expect(container.textContent).toContain('已保存核验')
          expect(retry).toBeUndefined()
          act(() => open!.click())
          expect(onNavigate).toHaveBeenCalledWith('/sale/7')
        } else {
          expect(container.textContent).not.toContain('已保存核验')
          expect(container.textContent).toContain('待核验')
          expect(container.textContent).toContain('不要重复提交')
          expect(open).toBeUndefined()
          act(() => retry!.click())
          expect(onRecover).toHaveBeenCalledWith(card)
        }
      }
    }
  })

  it('撤权后不显示写入、重查、导出和单据跳转，仍可取消自己的待确认项', () => {
    const onReject = vi.fn()
    for (const status of ['pending_confirm', 'result_unknown', 'succeeded'] as const) {
      const card = {
        id: 'mock-hidden', sessionId: 'mock-session', toolName: 'sale.create_draft', riskTier: 'R2' as const,
        status, revision: 1, redacted: true, exportable: true, verification: { verified: true, route: '/sale/7' },
        preview: { title: '当前无权查看业务明细' }, createdAt: '', updatedAt: '', expiresAt: '',
      }
      act(() => root.render(<ApprovalCard proposal={card} onReject={onReject} onApprove={vi.fn()} onRecover={vi.fn()} onNavigate={vi.fn()} />))
      const buttons = Array.from(container.querySelectorAll('button'))
      expect(buttons.map(b => b.textContent)).toEqual(status === 'pending_confirm' ? ['取消'] : [])
      expect(container.textContent).not.toContain('已保存核验')
    }
  })

  it('未核验原单不允许导出，重新核验后恢复', () => {
    for (const verified of [false, true]) {
      const card: AgentProposal = {
        id: 'verify', sessionId: 's', toolName: 'sale.create_draft', riskTier: 'R2', exportable: true,
        status: 'succeeded', revision: 1, createdAt: '', updatedAt: '', expiresAt: '',
        preview: { title: '核验销售单' }, verification: { verified },
      }
      act(() => root.render(<ApprovalCard proposal={card} onRecover={vi.fn()} />))
      expect(container.textContent?.includes('导出 Excel')).toBe(verified)
      expect(container.textContent?.includes('导出 PDF')).toBe(verified)
    }
  })

  it('长记录只挂载可见区域，最后改口、待核对卡和重复操作提醒均可找到', async () => {
    const session = { id: 'group', userId: 1, title: '合成长会话', status: 'idle' }
    const total = 25001
    const messages = Array.from({ length: total }, (_, i) => ({
      id: i + 1, role: 'user', seq: i + 1, content: i + 1 === total ? '撤回旧指令' : '旧要求-' + i,
    }))
    const original = {
      sessionId: session.id, toolName: 'sale.create_draft', riskTier: 'R2', revision: 1, status: 'pending_confirm',
      preview: { title: '销售预览' }, expiresAt: '', createdAt: '', updatedAt: '',
    }
    const proposals = [
      { ...original, id: 'a', messageId: total },
      { ...original, id: 'b', messageId: total, preview: { title: '第二项', similarInBatch: true } },
      { ...original, id: 'pending', status: 'result_unknown', messageId: 1, preview: { title: '早期待核对的单据' } },
    ]
    mockApi.listAssistantSessionsApi.mockResolvedValue({ sessions: [session] })
    mockApi.getAssistantSessionDetailApi.mockResolvedValue({ session, messages, proposals })
    mockApi.streamBatchApproveProposals.mockResolvedValue({ results: [] })
    await act(async () => { root.render(<MemoryRouter><AgentWorkspace /></MemoryRouter>) })
    const button = (text: string) => [...container.querySelectorAll('button')].find(el => el.textContent?.includes(text))!
    await act(async () => { button(session.title).click() })
    expect(container.textContent).toContain('撤回旧指令')
    expect(container.textContent).toContain('早期待核对的单据')
    expect((container.textContent?.match(/旧要求-/g) || []).length).toBeLessThan(100)
    expect(container.textContent).toContain('相同')
    await act(async () => { button('分别确认').click() })
    expect(mockApi.streamBatchApproveProposals.mock.calls[0][0]).toEqual([
      { proposalId: 'a', revision: 1 }, { proposalId: 'b', revision: 1, acknowledgeRepeat: true },
    ])
  })

  it('模拟长记录滚动，首尾均可访问，滚出屏幕时保留焦点项，确认卡保持唯一', async () => {
    const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-index') ? 112 : 400
    })
    const width = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(760)
    const session = { id: 'scroll', userId: 1, title: '合成滚动', status: 'idle' }
    const messages = Array.from({ length: 600 }, (_, i) => ({ id: i + 1, role: 'user', seq: i + 1, content: '模拟消息' + i + '。' }))
    const proposals = [{
      id: 'watch', sessionId: session.id, messageId: 1, status: 'result_unknown', toolName: 'sale.create_draft',
      riskTier: 'R2', revision: 1, preview: { title: '早期待核对的单据' },
    }]
    mockApi.listAssistantSessionsApi.mockResolvedValue({ sessions: [session] })
    mockApi.getAssistantSessionDetailApi.mockResolvedValue({ session, messages, proposals })
    try {
      await act(async () => { root.render(<MemoryRouter><AgentWorkspace /></MemoryRouter>) })
      await act(async () => { [...container.querySelectorAll('button')].find(el => el.textContent === session.title)!.click() })
      const scroll = container.querySelector('[aria-label="小满对话区"] .overflow-y-auto') as HTMLElement
      const jump = async (position: number) => {
        await act(async () => {
          scroll.scrollTop = position
          scroll.dispatchEvent(new Event('scroll'))
        })
      }
      await jump(0)
      expect(container.textContent).toContain('模拟消息0。')
      const first = container.querySelector('[data-index="0"] button') as HTMLButtonElement
      await act(async () => { first.focus() })
      await jump(600 * 132 - 400)
      expect(document.activeElement).toBe(first)
      expect(container.textContent).toContain('模拟消息599。')
      expect(container.textContent?.match(/早期待核对的单据/g)).toHaveLength(1)
      expect(container.querySelectorAll('[data-index]').length).toBeLessThan(40)
      await act(async () => { first.blur() })
      expect(container.textContent).not.toContain('模拟消息0。')
      Object.defineProperty(scroll, 'scrollHeight', { configurable: true, value: 600 * 132 })
      Object.defineProperty(scroll, 'clientHeight', { configurable: true, value: 400 })
      await jump(300 * 132)
      const end = scroll.lastElementChild?.lastElementChild as HTMLElement
      const jumpToEnd = vi.fn()
      end.scrollIntoView = jumpToEnd
      const back = [...container.querySelectorAll('button')].find(el => el.textContent === '回到底部')
      expect(back).toBeDefined()
      await act(async () => { back!.click() })
      expect(jumpToEnd).toHaveBeenCalledWith({ behavior: 'auto', block: 'end' })
      expect(container.textContent).not.toContain('回到底部')
    } finally {
      height.mockRestore()
      width.mockRestore()
    }
  })

  it('批量部分失败后可展开业务核查，结构化错误只显示安全消息', async () => {
    const session = { id: 'multi', userId: 1, title: '模拟混合回执', status: 'idle' }
    const messages = [
      { id: 1, role: 'user', content: '请求两项' },
      { id: 2, role: 'tool', toolCallId: 'a', content: '{"ok":true}' },
      { id: 3, role: 'tool', toolCallId: 'b', content: JSON.stringify({ ok: false, error: { message: '第二项冲突', data: '不应展示的内部字段' } }) },
      { id: 4, role: 'assistant', content: '成功 1 项，失败 1 项。' },
    ]
    mockApi.listAssistantSessionsApi.mockResolvedValue({ sessions: [session] })
    mockApi.getAssistantSessionDetailApi.mockResolvedValue({ session, messages, proposals: [] })
    await act(async () => { root.render(<MemoryRouter><AgentWorkspace /></MemoryRouter>) })
    const button = (text: string) => [...container.querySelectorAll('button')].find(el => el.textContent?.includes(text))!
    await act(async () => { button(session.title).click() })
    await act(async () => { button('已调用 2 次').click() })
    expect(container.textContent).toContain('第二项冲突')
    expect(container.textContent).not.toContain('不应展示的内部字段')
  })

  it('旧版盘点草稿在刷新前明确下发风险', () => {
    const card: AgentProposal = {
      id: 'mock-old', sessionId: 'mock-session', toolName: 'stockcheck.create_draft', riskTier: 'R2',
      status: 'pending_confirm', revision: 1, createdAt: '', updatedAt: '', expiresAt: '',
      preview: { title: '旧版盘点草稿', actionLabel: '确认创建盘点草稿' },
    }
    act(() => root.render(<ApprovalCard proposal={card} onApprove={vi.fn()} />))
    expect(container.textContent).not.toContain('确认创建盘点草稿')
    expect(container.textContent).toContain('刷新下发预览')
    expect(container.textContent).toContain('PDA')
  })
})
