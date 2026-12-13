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
})
