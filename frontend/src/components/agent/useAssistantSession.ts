import { useCallback, useEffect, useRef, useState } from 'react'
import {
  AssistantRequestError,
  deleteAssistantSessionApi,
  getAssistantCapabilitiesApi,
  getAssistantMeApi,
  getAssistantSessionDetailApi,
  listAssistantSessionsApi,
  recoverProposalApi,
  renameAssistantSessionApi,
  streamAgentTurn,
  streamApproveProposal,
  streamBatchApproveProposals,
  streamRejectProposal,
} from '@/api/assistant'
import type {
  AgentCapabilitiesResponse,
  AgentMeResponse,
  AgentMessage,
  AgentProposal,
  AgentSession,
  AgentToolTrace,
  AgentUiBlock,
} from './types'

export interface StreamingDraftState {
  stepStatus: string | null
  reasoning: string
  text: string
  traces: AgentToolTrace[]
  uiBlocks: AgentUiBlock[]
}

const EMPTY_DRAFT: StreamingDraftState = {
  stepStatus: null,
  reasoning: '',
  text: '',
  traces: [],
  uiBlocks: [],
}

export function useAssistantSession() {
  const [me, setMe] = useState<AgentMeResponse | null>(null)
  const [capabilities, setCapabilities] = useState<AgentCapabilitiesResponse | null>(null)
  const [sessions, setSessions] = useState<AgentSession[]>([])
  const [sessionSearch, setSessionSearch] = useState('')
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null)
  const [activeSession, setActiveSession] = useState<AgentSession | null>(null)
  const [messages, setMessages] = useState<AgentMessage[]>([])
  const [proposals, setProposals] = useState<AgentProposal[]>([])
  const [streaming, setStreaming] = useState(false)
  const [proposalBusyId, setProposalBusyId] = useState<string | null>(null)
  const [draft, setDraft] = useState<StreamingDraftState>(EMPTY_DRAFT)
  const [error, setError] = useState<string | null>(null)
  const [loadingSessions, setLoadingSessions] = useState(false)

  const abortRef = useRef<AbortController | null>(null)

  const refreshSessions = useCallback(async (keyword?: string) => {
    setLoadingSessions(true)
    try {
      const res = await listAssistantSessionsApi({ keyword: keyword ?? sessionSearch, limit: 50 })
      setSessions(res.sessions || [])
    } catch {
      // 忽略静默列表刷新失败
    } finally {
      setLoadingSessions(false)
    }
  }, [sessionSearch])

  const loadInitial = useCallback(async () => {
    const [meRes, capRes] = await Promise.allSettled([
      getAssistantMeApi(),
      getAssistantCapabilitiesApi(),
    ])
    if (meRes.status === 'fulfilled') setMe(meRes.value)
    if (capRes.status === 'fulfilled') setCapabilities(capRes.value)
    await refreshSessions('')
  }, [refreshSessions])

  useEffect(() => {
    void loadInitial()
  }, [loadInitial])

  const openSession = useCallback(async (sessionId: string) => {
    abortRef.current?.abort()
    setError(null)
    setActiveSessionId(sessionId)
    setDraft(EMPTY_DRAFT)
    try {
      const detail = await getAssistantSessionDetailApi(sessionId)
      setActiveSession(detail.session)
      setMessages(detail.messages || [])
      setProposals(detail.proposals || [])
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载会话失败')
    }
  }, [])

  const startNewSession = useCallback(() => {
    abortRef.current?.abort()
    setError(null)
    setActiveSessionId(null)
    setActiveSession(null)
    setMessages([])
    setProposals([])
    setDraft(EMPTY_DRAFT)
    setStreaming(false)
  }, [])

  const stopGeneration = useCallback(() => {
    abortRef.current?.abort()
    setStreaming(false)
    setDraft(EMPTY_DRAFT)
    if (activeSessionId) {
      // 后端收到断链后会落库已流出的半截回答与工具中断占位，稍后回拉刷新保持视图一致
      setTimeout(() => {
        getAssistantSessionDetailApi(activeSessionId).then(detail => {
          setActiveSession(detail.session)
          setMessages(detail.messages || [])
          setProposals(detail.proposals || [])
        }).catch(() => {})
      }, 250)
    }
  }, [activeSessionId])

  const upsertProposal = useCallback((next: AgentProposal) => {
    setProposals(prev => {
      const idx = prev.findIndex(p => p.id === next.id)
      if (idx === -1) return [...prev, next]
      const copy = [...prev]
      copy[idx] = next
      return copy
    })
  }, [])

  const buildStreamCallbacks = useCallback(() => ({
    onStepStatus: (label: string) => setDraft(d => ({ ...d, stepStatus: label })),
    onReasoningDelta: (delta: string) => setDraft(d => ({ ...d, reasoning: d.reasoning + delta })),
    onTextDelta: (delta: string) => setDraft(d => ({ ...d, text: d.text + delta, stepStatus: null })),
    onToolStart: (trace: AgentToolTrace) => setDraft(d => ({
      ...d,
      traces: [...d.traces, trace],
    })),
    onToolResult: (trace: AgentToolTrace) => setDraft(d => ({
      ...d,
      traces: d.traces.map(t => (t.toolCallId === trace.toolCallId ? { ...t, ...trace } : t)),
    })),
    onUiBlock: (block: AgentUiBlock) => setDraft(d => ({
      ...d,
      uiBlocks: [...d.uiBlocks, block],
    })),
    onProposalCreated: (proposal: AgentProposal) => {
      upsertProposal(proposal)
    },
    onProposalUpdated: (proposal: AgentProposal) => {
      upsertProposal(proposal)
    },
  }), [upsertProposal])

  const sendMessage = useCallback(async (text: string, activeContext?: Record<string, unknown> | null) => {
    const trimmed = text.trim()
    if (!trimmed || streaming) return false
    setError(null)
    setStreaming(true)
    setDraft({ ...EMPTY_DRAFT, stepStatus: '正在连接小满…' })

    const optimisticUser: AgentMessage = {
      id: `opt-${Date.now()}`,
      role: 'user',
      content: trimmed,
      createdAt: new Date().toISOString(),
    }
    setMessages(prev => [...prev, optimisticUser])

    const ctrl = new AbortController()
    abortRef.current = ctrl
    try {
      const result = await streamAgentTurn(
        { sessionId: activeSessionId, message: trimmed, activeContext },
        buildStreamCallbacks(),
        ctrl.signal,
      )
      const sid = result.session?.id || activeSessionId
      if (sid) {
        setActiveSessionId(sid)
        const detail = await getAssistantSessionDetailApi(sid)
        setActiveSession(detail.session)
        setMessages(detail.messages || [])
        setProposals(detail.proposals || [])
      }
      await refreshSessions()
      return true
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') return false
      setMessages(prev => prev.filter(m => m.id !== optimisticUser.id))
      setError(err instanceof AssistantRequestError || err instanceof Error ? err.message : '发送失败，请重试')
      return false
    } finally {
      setStreaming(false)
      setDraft(EMPTY_DRAFT)
      abortRef.current = null
    }
  }, [activeSessionId, buildStreamCallbacks, refreshSessions, streaming])

  const approveProposal = useCallback(async (proposal: AgentProposal) => {
    if (proposalBusyId || streaming) return
    setError(null)
    setProposalBusyId(proposal.id)
    setStreaming(true)
    setDraft({ ...EMPTY_DRAFT, stepStatus: '正在复核最新业务数据并提交…' })
    const ctrl = new AbortController()
    abortRef.current = ctrl
    try {
      const res = await streamApproveProposal(
        proposal.id,
        { revision: proposal.revision, resume: true },
        buildStreamCallbacks(),
        ctrl.signal,
      )
      if (res?.proposal) upsertProposal(res.proposal)
      const sid = proposal.sessionId || activeSessionId
      if (sid) {
        const detail = await getAssistantSessionDetailApi(sid)
        setActiveSession(detail.session)
        setMessages(detail.messages || [])
        setProposals(detail.proposals || [])
      }
      await refreshSessions()
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError') {
        const isInProgress = err instanceof AssistantRequestError && err.code === 'PROPOSAL_IN_PROGRESS'
        setError(isInProgress
          ? '该操作正在执行中，请勿重复提交，正在自动刷新最新结果…'
          : (err instanceof Error ? err.message : '确认执行失败，请核对原状态'))
        const sid = proposal.sessionId || activeSessionId
        if (sid) {
          const reload = () => {
            getAssistantSessionDetailApi(sid).then(d => {
              setActiveSession(d.session)
              setMessages(d.messages || [])
              setProposals(d.proposals || [])
              if (isInProgress) setError(null)
            }).catch(() => {})
          }
          if (isInProgress) setTimeout(reload, 1500)
          else reload()
        }
      }
    } finally {
      setProposalBusyId(null)
      setStreaming(false)
      setDraft(EMPTY_DRAFT)
      abortRef.current = null
    }
  }, [activeSessionId, buildStreamCallbacks, proposalBusyId, refreshSessions, streaming, upsertProposal])

  const batchApproveProposals = useCallback(async (targets: AgentProposal[]) => {
    const pending = targets.filter(p => p.status === 'pending_confirm')
    if (!pending.length || proposalBusyId || streaming) return
    setError(null)
    setProposalBusyId('batch')
    setStreaming(true)
    setDraft({ ...EMPTY_DRAFT, stepStatus: `正在依次复核并执行 ${pending.length} 项业务操作…` })
    const ctrl = new AbortController()
    abortRef.current = ctrl
    try {
      const res = await streamBatchApproveProposals(
        pending.map(p => ({ proposalId: p.id, revision: p.revision })),
        buildStreamCallbacks(),
        ctrl.signal,
      )
      for (const item of res?.results || []) {
        if (item?.proposal) upsertProposal(item.proposal)
      }
      const sid = pending[0].sessionId || activeSessionId
      if (sid) {
        const detail = await getAssistantSessionDetailApi(sid)
        setActiveSession(detail.session)
        setMessages(detail.messages || [])
        setProposals(detail.proposals || [])
      }
      await refreshSessions()
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError') {
        setError(err instanceof Error ? err.message : '批量确认失败，请逐项核对状态')
      }
    } finally {
      setProposalBusyId(null)
      setStreaming(false)
      setDraft(EMPTY_DRAFT)
      abortRef.current = null
    }
  }, [activeSessionId, buildStreamCallbacks, proposalBusyId, refreshSessions, streaming, upsertProposal])

  const rejectProposal = useCallback(async (proposal: AgentProposal) => {
    if (proposalBusyId || streaming) return
    setError(null)
    setProposalBusyId(proposal.id)
    setStreaming(true)
    setDraft({ ...EMPTY_DRAFT, stepStatus: '正在取消该操作…' })
    const ctrl = new AbortController()
    abortRef.current = ctrl
    try {
      const res = await streamRejectProposal(
        proposal.id,
        { resume: true },
        buildStreamCallbacks(),
        ctrl.signal,
      )
      if (res?.proposal) upsertProposal(res.proposal)
      const sid = proposal.sessionId || activeSessionId
      if (sid) {
        const detail = await getAssistantSessionDetailApi(sid)
        setActiveSession(detail.session)
        setMessages(detail.messages || [])
        setProposals(detail.proposals || [])
      }
      await refreshSessions()
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError') {
        setError(err instanceof Error ? err.message : '取消操作失败')
      }
    } finally {
      setProposalBusyId(null)
      setStreaming(false)
      setDraft(EMPTY_DRAFT)
      abortRef.current = null
    }
  }, [activeSessionId, buildStreamCallbacks, proposalBusyId, refreshSessions, streaming, upsertProposal])

  const recoverProposal = useCallback(async (proposal: AgentProposal) => {
    if (proposalBusyId) return
    setError(null)
    setProposalBusyId(proposal.id)
    try {
      const res = await recoverProposalApi(proposal.id)
      if (res?.proposal) upsertProposal(res.proposal)
      const sid = proposal.sessionId || activeSessionId
      if (sid) {
        const detail = await getAssistantSessionDetailApi(sid)
        setActiveSession(detail.session)
        setMessages(detail.messages || [])
        setProposals(detail.proposals || [])
      }
      await refreshSessions()
    } catch (err) {
      setError(err instanceof Error ? err.message : '核对原结果失败')
    } finally {
      setProposalBusyId(null)
    }
  }, [activeSessionId, proposalBusyId, refreshSessions, upsertProposal])

  const renameSession = useCallback(async (sessionId: string, title: string) => {
    const clean = title.trim()
    if (!clean) return false
    setError(null)
    try {
      const res = await renameAssistantSessionApi(sessionId, clean)
      if (res?.session) {
        setSessions(prev => prev.map(s => (s.id === sessionId ? { ...s, title: res.session.title } : s)))
        if (sessionId === activeSessionId) setActiveSession(res.session)
      }
      return true
    } catch (err) {
      setError(err instanceof Error ? err.message : '重命名会话失败')
      return false
    }
  }, [activeSessionId])

  const deleteSession = useCallback(async (sessionId: string) => {
    setError(null)
    try {
      await deleteAssistantSessionApi(sessionId)
      if (sessionId === activeSessionId) startNewSession()
      await refreshSessions()
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除会话失败')
    }
  }, [activeSessionId, refreshSessions, startNewSession])

  return {
    me,
    capabilities,
    sessions,
    loadingSessions,
    sessionSearch,
    setSessionSearch,
    refreshSessions,
    activeSessionId,
    activeSession,
    messages,
    proposals,
    streaming,
    proposalBusyId,
    draft,
    error,
    setError,
    openSession,
    startNewSession,
    sendMessage,
    stopGeneration,
    approveProposal,
    batchApproveProposals,
    rejectProposal,
    recoverProposal,
    renameSession,
    deleteSession,
  }
}
