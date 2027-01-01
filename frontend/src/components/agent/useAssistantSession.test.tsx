// @vitest-environment jsdom
// d8ee3a8 复核 P2：真实 React 会话钩子在切账套时隔离并清理已显示的旧待确认卡，重新打开原对话时按服务端正式状态恢复
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useCompanyStore } from '@/store/companyStore'
import { useAuthStore } from '@/store/authStore'
import type { AgentProposal, AgentTurnResult } from './types'
import type { AgentStreamCallbacks } from '@/api/assistant'

const {
  streamAgentTurnMock,
  getAssistantSessionDetailApiMock,
  listAssistantSessionsApiMock,
  getAssistantMeApiMock,
  getAssistantCapabilitiesApiMock,
  recoverProposalApiMock,
  streamApproveProposalMock,
  streamBatchApproveProposalsMock,
} = vi.hoisted(() => ({
  streamAgentTurnMock: vi.fn(),
  getAssistantSessionDetailApiMock: vi.fn(),
  listAssistantSessionsApiMock: vi.fn(),
  getAssistantMeApiMock: vi.fn(),
  getAssistantCapabilitiesApiMock: vi.fn(),
  recoverProposalApiMock: vi.fn(),
  streamApproveProposalMock: vi.fn(),
  streamBatchApproveProposalsMock: vi.fn(),
}))

vi.mock('@/api/assistant', async () => {
  const actual = await vi.importActual<typeof import('@/api/assistant')>('@/api/assistant')
  return {
    ...actual,
    streamAgentTurn: streamAgentTurnMock,
    getAssistantSessionDetailApi: getAssistantSessionDetailApiMock,
    listAssistantSessionsApi: listAssistantSessionsApiMock,
    getAssistantMeApi: getAssistantMeApiMock,
    getAssistantCapabilitiesApi: getAssistantCapabilitiesApiMock,
    recoverProposalApi: recoverProposalApiMock,
    streamApproveProposal: streamApproveProposalMock,
    streamBatchApproveProposals: streamBatchApproveProposalsMock,
  }
})

import { useAssistantSession } from './useAssistantSession'

function makeProposal(overrides: Partial<AgentProposal> = {}): AgentProposal {
  return {
    id: 'prop-company-2',
    sessionId: 'sess-1',
    toolName: 'finance.backfill_action',
    riskTier: 'R2',
    status: 'pending_confirm',
    revision: 1,
    preview: {
      title: '账套2跨期补录审批',
      actionLabel: '确认审批补录',
      summaryFields: [{ label: '账套', value: '账套2' }],
      alerts: [],
    },
    exportable: false,
    expiresAt: '2099-01-01T00:00:00.000Z',
    createdAt: '2026-12-02T00:00:00.000Z',
    updatedAt: '2026-12-02T00:00:00.000Z',
    ...overrides,
  }
}

describe('useAssistantSession 切账套隔离旧确认卡（d8ee3a8 P2）', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    vi.clearAllMocks()
    getAssistantSessionDetailApiMock.mockReset()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    useAuthStore.setState({
      sessionGeneration: 1,
      token: 'jwt-test',
      refreshToken: null,
      user: { id: 10, username: 'fin', realName: '财务', roleId: 2, roleName: '财务', permissions: ['assistant.use'] } as never,
      isAuthenticated: true,
    })
    useCompanyStore.setState({ companyId: 2 })
    getAssistantMeApiMock.mockResolvedValue({ userId: 10, username: 'fin', realName: '财务', roleName: '财务', warehouseScope: '全部仓库' })
    getAssistantCapabilitiesApiMock.mockResolvedValue({ tools: [], restrictedTools: [] })
    listAssistantSessionsApiMock.mockResolvedValue({ sessions: [] })
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    vi.clearAllMocks()
  })

  async function mountSession() {
    let hook!: ReturnType<typeof useAssistantSession>
    function Harness() {
      hook = useAssistantSession()
      return null
    }
    await act(async () => { root.render(<Harness />) })
    return () => hook
  }

  const detail = (id: string) => ({
    session: { id }, messages: [{ id, role: 'assistant', content: id }],
    proposals: [makeProposal({ id: 'card-' + id, sessionId: id })],
  })

  it('17 前翻按消息序号合并历史，保留未决卡', async () => {
    const state = await mountSession()
    const page = {mode:'replace', prefix:'abc', afterSeq:3, firstSeq:2, hasEarlier:true}
    const data = detail('A')
    const row = (seq: number) => ({id:seq, seq, role:'user',content:String(seq)})
    getAssistantSessionDetailApiMock.mockResolvedValueOnce({...data, messages:[row(2),row(3)], page})
    await act(async () => { await state().openSession('A') })
    getAssistantSessionDetailApiMock.mockResolvedValueOnce({...data,messages:[row(1)],page:{...page,mode:'prepend',firstSeq:1,hasEarlier:false}})
    await act(async () => { await state().loadEarlier() })
    expect(state().messages.map(m => m.seq)).toEqual([1,2,3])
    expect(state().proposals[0].id).toBe('card-A')
    expect(state().hasEarlier).toBe(false)
  })

  it('慢返回的旧会话详情不能覆盖新会话或新建对话', async () => {
    const state = await mountSession()
    for (const reset of [false, true]) {
      let release!: (value: unknown) => void
      getAssistantSessionDetailApiMock.mockReturnValueOnce(new Promise(resolve => { release = resolve }))
      let old!: Promise<void>
      await act(async () => { old = state().openSession('A') })
      getAssistantSessionDetailApiMock.mockResolvedValueOnce(detail('B'))
      await act(async () => { await state().openSession('B') })
      if (reset) act(() => state().startNewSession())
      await act(async () => { release(detail('A')); await old })
      expect(state().activeSession?.id).toBe(reset ? undefined : 'B')
      expect(state().messages.map(m => m.id)).toEqual(reset ? [] : ['B'])
      expect(state().proposals.map(p => p.id)).toEqual(reset ? [] : ['card-B'])
    }
  })

  it('切换会话会取消原单回查，晚到结果不能插入新会话', async () => {
    const state = await mountSession()
    getAssistantSessionDetailApiMock.mockImplementation(async (id: string) => detail(id))
    await act(async () => { await state().openSession('A') })
    let release!: (value: unknown) => void
    recoverProposalApiMock.mockReturnValueOnce(new Promise(resolve => { release = resolve }))
    let old!: Promise<void>
    await act(async () => { old = state().recoverProposal(state().proposals[0]) })
    const signal = recoverProposalApiMock.mock.calls[0][1] as AbortSignal | undefined
    await act(async () => { await state().openSession('B') })
    await act(async () => { release({ proposal: makeProposal({ sessionId: 'A', status: 'succeeded' }) }); await old })
    expect(signal?.aborted).toBe(true)
    expect(state().activeSession?.id).toBe('B')
    expect(state().proposals.map(p => p.id)).toEqual(['card-B'])
    expect(state().proposalBusyId).toBeNull()
  })

  it('批量排除已撤权卡，提交中断后回读已发项结果，不能把停止生成当成撤回', async () => {
    const state = await mountSession()
    getAssistantSessionDetailApiMock.mockResolvedValueOnce(detail('A'))
    await act(async () => { await state().openSession('A') })
    const first = makeProposal({ id: '1', sessionId: 'A' })
    const hidden = { ...first, id: '2', redacted: true }
    const second = { ...first, id: '3' }
    streamBatchApproveProposalsMock.mockRejectedValueOnce(new Error('模拟断线'))
    getAssistantSessionDetailApiMock.mockResolvedValueOnce({ ...detail('A'), proposals: [{ ...first, status: 'result_unknown' }, second] })
    await act(async () => { await state().batchApproveProposals([first, hidden, second]) })
    expect(streamBatchApproveProposalsMock.mock.calls[0][0]).toEqual([{ proposalId: '1', revision: 1 }, { proposalId: '3', revision: 1 }])
    expect(state().proposals[0].status).toBe('result_unknown')
    expect(state().error).toContain('核对')
    expect(streamApproveProposalMock).not.toHaveBeenCalled()
  })

  it('账套 2 提案已渲染后切到账套 3，旧流中止且旧确认卡立即从界面移除，新提问正常完成；重开原对话按正式状态恢复', async () => {
    let capturedHook!: ReturnType<typeof useAssistantSession>
    function Harness() {
      const state = useAssistantSession()
      capturedHook = state
      return (
        <div>
          <div data-testid="streaming">{String(state.streaming)}</div>
          <div data-testid="draft-text">{state.draft.text}</div>
          <div data-testid="proposal-count">{state.proposals.length}</div>
          {state.proposals.map(p => (
            <div key={p.id} data-testid={`proposal-${p.id}`}>
              {p.preview?.title}:{p.status}
            </div>
          ))}
        </div>
      )
    }

    getAssistantSessionDetailApiMock.mockResolvedValueOnce({
      session: { id: 'sess-1', userId: 10, title: '多账套对话', status: 'idle', lastMessageAt: '', createdAt: '', updatedAt: '' },
      messages: [],
      proposals: [],
    })

    await act(async () => {
      root.render(<Harness />)
    })
    await act(async () => {
      await capturedHook.openSession('sess-1')
    })

    let firstStreamSignal: AbortSignal | undefined
    let rejectFirstStream!: (err: unknown) => void
    const firstStreamPromise = new Promise<AgentTurnResult>((_resolve, reject) => {
      rejectFirstStream = reject
    })
    streamAgentTurnMock.mockImplementationOnce(
      (_payload: unknown, callbacks: AgentStreamCallbacks, signal?: AbortSignal) => {
        firstStreamSignal = signal
        callbacks.onTextDelta?.('账套2草稿正文')
        callbacks.onProposalCreated?.(makeProposal())
        signal?.addEventListener('abort', () => {
          rejectFirstStream(new DOMException('连接或登录状态已变化', 'AbortError'))
        })
        return firstStreamPromise
      },
    )

    let sendCompany2Promise!: Promise<boolean>
    await act(async () => {
      sendCompany2Promise = capturedHook.sendMessage('在账套2审批补录')
    })

    // 切换前：账套 2 的待确认卡已渲染在界面上
    const byTestId = (id: string) => container.querySelector(`[data-testid="${id}"]`)
    expect(byTestId('proposal-count')?.textContent).toBe('1')
    expect(byTestId('proposal-prop-company-2')?.textContent).toContain('账套2跨期补录审批:pending_confirm')

    // 切换账套 2 -> 3
    await act(async () => {
      useCompanyStore.setState({ companyId: 3 })
    })
    await act(async () => {
      await sendCompany2Promise
    })

    // 断言：旧流已中止、草稿清空、账套 2 待确认卡不再留在账套 3 界面
    expect(firstStreamSignal?.aborted).toBe(true)
    expect(byTestId('streaming')?.textContent).toBe('false')
    expect(byTestId('draft-text')?.textContent).toBe('')
    expect(byTestId('proposal-count')?.textContent).toBe('0')
    expect(byTestId('proposal-prop-company-2')).toBeNull()

    // 在账套 3 发起新提问：正常完成且不带回已失效的待确认卡
    streamAgentTurnMock.mockResolvedValueOnce({
      session: { id: 'sess-1', userId: 10, title: '多账套对话', status: 'idle', lastMessageAt: '', createdAt: '', updatedAt: '' },
      message: { id: 2, role: 'assistant', content: '账套3回答完成', createdAt: '' },
      proposal: null,
      proposals: [],
      uiBlocks: [],
      traces: [],
    })
    getAssistantSessionDetailApiMock.mockResolvedValueOnce({
      session: { id: 'sess-1', userId: 10, title: '多账套对话', status: 'idle', lastMessageAt: '', createdAt: '', updatedAt: '' },
      messages: [{ id: 2, role: 'assistant', content: '账套3回答完成', createdAt: '' }],
      proposals: [],
    })
    await act(async () => {
      const ok = await capturedHook.sendMessage('查账套3科目余额')
      expect(ok).toBe(true)
    })
    expect(byTestId('proposal-count')?.textContent).toBe('0')

    // 重新打开原对话时，按服务端正式状态恢复提案（例如已取消或待确认）
    getAssistantSessionDetailApiMock.mockResolvedValueOnce({
      session: { id: 'sess-1', userId: 10, title: '多账套对话', status: 'idle', lastMessageAt: '', createdAt: '', updatedAt: '' },
      messages: [{ id: 2, role: 'assistant', content: '账套3回答完成', createdAt: '' }],
      proposals: [makeProposal({ status: 'rejected' })],
    })
    await act(async () => {
      await capturedHook.openSession('sess-1')
    })
    expect(byTestId('proposal-count')?.textContent).toBe('1')
    expect(byTestId('proposal-prop-company-2')?.textContent).toContain('账套2跨期补录审批:rejected')
  })
})
