// @vitest-environment jsdom
import { act } from 'react'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
import { createRoot, type Root } from 'react-dom/client'
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import AgentWorkspace from './AgentWorkspace'
import ApprovalCard from './ApprovalCard'
import MessageText from './MessageText'
import { useXiaomanPetStore } from '@/store/xiaomanPetStore'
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
    useXiaomanPetStore.setState({ pendingSessionId: null })
  })

  const sendFromPet = async (id: string) => {
    await act(async () => { useXiaomanPetStore.getState().setPendingSessionId(id) })
  }
  const search = async (value: string) => {
    const input = container.querySelector<HTMLInputElement>('input[aria-label="搜索历史对话"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    return input
  }

  it('桌宠交接刷新已挂载的历史列表，保留搜索并拒收旧列表，普通点选不额外读取列表', async () => {
    const session = { id: 'pet', title: '合成采购', pendingProposals: 1, status: 'awaiting_approval' }
    const messages = [{ id: 1, seq: 1, role: 'user', content: '从桌宠继续核对' }]
    mockApi.getAssistantSessionDetailApi.mockResolvedValue({ session, messages, proposals: [] })
    await act(async () => { root.render(<MemoryRouter><AgentWorkspace /></MemoryRouter>) })
    let release!: (value: unknown) => void
    mockApi.listAssistantSessionsApi.mockReturnValueOnce(new Promise(resolve => { release = resolve }))
    const input = await search('合成')
    mockApi.listAssistantSessionsApi.mockResolvedValue({ sessions: [session] })
    await sendFromPet(session.id)
    expect(container.textContent).toContain('从桌宠继续核对')
    const selected = () => container.querySelector('button[aria-current="true"]')
    expect(selected()?.textContent).toBe(session.title)
    expect(selected()?.parentElement?.textContent).toContain('待确认')
    expect(input.value).toBe('合成')
    expect(mockApi.listAssistantSessionsApi).toHaveBeenCalledTimes(3)
    expect(mockApi.listAssistantSessionsApi).toHaveBeenLastCalledWith({ keyword: '合成', limit: 50 })
    await act(async () => { release({ sessions: [{ id: 'old', title: '合成旧会话' }] }) })
    expect(selected()?.textContent).toBe(session.title)
    expect(container.textContent).not.toContain('合成旧会话')
    mockApi.listAssistantSessionsApi.mockResolvedValue({ sessions: [{ ...session, pendingProposals: 0 }] })
    await sendFromPet(session.id)
    expect(selected()?.parentElement?.textContent).not.toContain('待确认')
    expect(mockApi.listAssistantSessionsApi).toHaveBeenCalledTimes(4)
    await act(async () => { selected()!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    expect(mockApi.listAssistantSessionsApi).toHaveBeenCalledTimes(4)
    expect(mockApi.getAssistantSessionDetailApi).toHaveBeenCalledTimes(3)
    expect(mockApi.streamAgentTurn).not.toHaveBeenCalled()
  })

  it('桌宠首次交接不等待能力列表，迟到初始化不能清空筛选或强行插入不匹配会话', async () => {
    let finish!: (value: unknown) => void
    mockApi.getAssistantCapabilitiesApi.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const session = { id: 'first', title: '合成采购', pendingProposals: 0, status: 'idle' }
    mockApi.getAssistantSessionDetailApi.mockResolvedValue({ session, messages: [{ id: 1, role: 'user', seq: 1, content: '当前详情' }], proposals: [] })
    mockApi.listAssistantSessionsApi.mockImplementation(async ({ keyword }) => ({ sessions: keyword ? [] : [session] }))
    useXiaomanPetStore.getState().setPendingSessionId(session.id)
    await act(async () => { root.render(<MemoryRouter><AgentWorkspace /></MemoryRouter>) })
    expect(mockApi.listAssistantSessionsApi).toHaveBeenCalledTimes(1)
    expect(mockApi.listAssistantSessionsApi).toHaveBeenCalledWith({ keyword: '', limit: 50 })
    const input = await search('不匹配')
    await sendFromPet(session.id)
    await act(async () => { finish({ items: [], forbidden: [] }) })
    expect(mockApi.listAssistantSessionsApi).toHaveBeenCalledTimes(3)
    expect(mockApi.listAssistantSessionsApi).toHaveBeenLastCalledWith({ keyword: '不匹配', limit: 50 })
    expect(input.value).toBe('不匹配')
    expect(container.textContent).toContain('当前详情')
    expect(container.textContent).toContain('暂无历史对话')
    expect(container.querySelector('button[aria-current="true"]')).toBeNull()
  })

  it('主页面加载期间已有员工发起查询时，较慢的初始化不得补发空关键词读取', async () => {
    let finish!: (value: unknown) => void
    mockApi.getAssistantMeApi.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    await act(async () => { root.render(<MemoryRouter><AgentWorkspace /></MemoryRouter>) })
    const input = await search('仓库')
    await act(async () => { finish({ id: 1, realName: '合成员工' }) })
    expect(input.value).toBe('仓库')
    expect(mockApi.listAssistantSessionsApi).toHaveBeenCalledTimes(1)
    expect(mockApi.listAssistantSessionsApi).toHaveBeenCalledWith({ keyword: '仓库', limit: 50 })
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

    expect(container.textContent).toContain('今天先处理什么？')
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

  it.each([false, true])('已刷新卡片仅待确认时显示再次确认，保留业务提醒和真实变化，紧凑模式 %s', compact => {
    const preview = {
      title: '合成采购',
      alerts: [
        { kind: 'preview_refresh' as const, severity: 'warning' as const, title: '确认预览已补充核对信息', detail: '请核对新版后再次确认。' },
        { kind: 'preview_change' as const, severity: 'warning' as const, title: '商品单价已变化，确认预览已更新', detail: '请核对新版后再次确认。' },
        { severity: 'warning' as const, title: '历史价提醒', detail: '本次录入 ¥20.8125' },
        { severity: 'warning' as const, title: '本批有内容相同的操作', detail: '本批两项分别办理' },
      ],
    }
    const original = JSON.stringify(preview)
    for (const status of ['pending_confirm', 'confirmed', 'executing', 'verifying', 'result_unknown', 'failed', 'rejected', 'succeeded'] as const) {
      const proposal: AgentProposal = {
        id: 'refreshed', sessionId: 'batch', toolName: 'purchase.create_draft', riskTier: 'R2', status, revision: 2,
        preview, createdAt: '', updatedAt: '', expiresAt: '',
      }
      act(() => root.render(<ApprovalCard proposal={proposal} compact={compact} onApprove={vi.fn()} onRecover={vi.fn()} />))
      const text = container.textContent!
      expect(text.includes('请核对新版后再次确认')).toBe(status === 'pending_confirm')
      expect(text.includes('确认预览已补充核对信息')).toBe(status === 'pending_confirm')
      expect(text.includes('确认执行')).toBe(status === 'pending_confirm')
      expect(text).toContain('商品单价已变化')
      expect(text).toContain('本次录入 ¥20.8125')
      expect(text).toContain('本批两项分别办理')
      if (status === 'result_unknown') expect(text).toContain('核对原执行结果')
      if (status === 'succeeded') expect(text).toContain('重新核验原单')
      expect(JSON.stringify(preview)).toBe(original)
    }
  })

  it('重开旧卡时只识别系统的完整刷新提示，保留相同标题的独立业务信息', () => {
    const changed = '提交前发现业务数据已变动'
    const oldTitle = '确认预览已过期并自动刷新'
    const legacy = [
      { title: changed, detail: '价格、可用量、余额或单据状态自上次预览后发生变化，已为您更新最新明细，请核对新版后再次确认。' },
      { title: oldTitle, detail: '原预览超过有效期，已按当前最新价格/库存/余额重新试算，请再次核对后点击确认。' },
    ]
    for (const alert of legacy) {
      const proposal: AgentProposal = {
        id: 'old', sessionId: 'original', toolName: 'purchase.create_draft', riskTier: 'R2',
        status: 'pending_confirm', revision: 2, createdAt: '', updatedAt: '', expiresAt: '',
        preview: { title: '合成采购', alerts: [
          { ...alert, severity: 'warning' }, { title: changed, detail: '本例必须保留的业务说明', severity: 'warning' },
        ] },
      }
      const snapshot = JSON.stringify(proposal.preview)
      act(() => root.render(<ApprovalCard proposal={proposal} onApprove={vi.fn()} />))
      expect(container.textContent).toContain('再次')
      expect(container.textContent).not.toContain('价格、可用量、余额或单据状态自上次预览后发生变化')
      if (alert.title === oldTitle) expect(container.textContent).toContain('过期')
      const saved = { ...proposal, status: 'succeeded' as const, verification: { verified: true } }
      act(() => root.render(<ApprovalCard proposal={saved} />))
      expect(container.textContent).toContain('已保存核验')
      expect(container.textContent).not.toMatch(/再次|请核对新版|过期并自动刷新/)
      expect(container.textContent).toContain('本例必须保留的业务说明')
      expect(JSON.stringify(proposal.preview)).toBe(snapshot)
    }
  })

  it.each([false, true])('确认卡明细横向溢出时仅为读屏提供说明，仍可键盘滚动，紧凑模式 %s', compact => {
    let width = 660
    const observers = new Set<() => void>()
    vi.stubGlobal('ResizeObserver', class {
      private readonly notify: () => void
      constructor(notify: () => void) { this.notify = notify }
      observe() { observers.add(this.notify) }
      disconnect() { observers.delete(this.notify) }
    })
    const clientWidth = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width)
    const scrollWidth = vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(() => Math.max(width, 596))
    const card: AgentProposal = {
      id: 'wide', sessionId: 'table', toolName: 'sale.create_draft', riskTier: 'R2', status: 'pending_confirm', revision: 1,
      preview: { title: '合成销售', table: {
        columns: [{ key: 'productName', label: '商品' }, { key: 'remark', label: '明细备注' }],
        rows: [{ productName: '合成商品', remark: '逐件装袋' }],
      } },
      createdAt: '', updatedAt: '', expiresAt: '',
    }
    const resize = (next: number) => act(() => { width = next; observers.forEach(notify => notify()) })
    try {
      act(() => root.render(<ApprovalCard proposal={card} compact={compact} />))
      expect(container.textContent).not.toContain('左右滚动')
      expect(container.querySelector('table')?.parentElement?.hasAttribute('tabindex')).toBe(false)
      resize(352)
      expect(container.textContent).not.toContain('左右滚动查看完整明细')
      const region = container.querySelector<HTMLElement>('[role="region"][aria-label="确认卡明细"]')!
      const description = document.getElementById(region.getAttribute('aria-describedby')!)
      expect(description?.classList.contains('sr-only')).toBe(true)
      expect(description?.textContent).toContain('左右方向键')
      expect(region.classList.contains('overflow-x-auto')).toBe(true)
      expect(region.tabIndex).toBe(0)
      expect(region.textContent).toContain('逐件装袋')
      expect(region.hasAttribute('data-scroll-right')).toBe(true)
      region.focus()
      expect(document.activeElement).toBe(region)
      region.dispatchEvent(new KeyboardEvent('keydown', { key: 'End' }))
      expect(region.scrollLeft).toBe(244)
      region.dispatchEvent(new Event('scroll'))
      expect(region.hasAttribute('data-scroll-left')).toBe(true)
      expect(region.hasAttribute('data-scroll-right')).toBe(false)
      region.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home' }))
      expect(region.scrollLeft).toBe(0)
      resize(640)
      expect(container.textContent).not.toContain('左右滚动')
      expect(region.hasAttribute('aria-describedby')).toBe(false)
      expect(region.hasAttribute('tabindex')).toBe(false)
      act(() => root.render(null))
      expect(observers.size).toBe(0)
    } finally {
      clientWidth.mockRestore()
      scrollWidth.mockRestore()
      vi.unstubAllGlobals()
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
    expect(button('分别确认').disabled).toBe(true)
    await act(async () => { container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click() })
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
