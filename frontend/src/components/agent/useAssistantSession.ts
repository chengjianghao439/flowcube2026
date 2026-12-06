import { useCallback, useEffect, useRef, useState } from 'react'
import { useAuthStore } from '@/store/authStore'
import { useCompanyStore } from '@/store/companyStore'
import { queryClient } from '@/lib/queryClient'

const XIAOMAN_ERP_QUERY_KEYS = [
  ['sale'],
  ['purchase'],
  ['inventory-overview'],
  ['inventory-containers'],
  ['sale-returns'],
  ['purchase-returns'],
  ['transfer'],
  ['stockcheck'],
  ['expense-claims'],
] as const

function invalidateXiaomanErpQueries() {
  for (const key of XIAOMAN_ERP_QUERY_KEYS) {
    void queryClient.invalidateQueries({ queryKey: [...key] })
  }
}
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

  const companyId = useCompanyStore(s => s.companyId)
  const sessionGeneration = useAuthStore(s => s.sessionGeneration)
  const activeUserId = useAuthStore(s => s.user?.id ?? null)

  const abortRef = useRef<AbortController | null>(null)
  const contextEpochRef = useRef(0)
  const prevAuthKeyRef = useRef(`${sessionGeneration}:${activeUserId ?? ''}`)
  const prevContextKeyRef = useRef(`${sessionGeneration}:${activeUserId ?? ''}:${companyId}`)

  useEffect(() => {
    const nextAuthKey = `${sessionGeneration}:${activeUserId ?? ''}`
    const nextKey = `${nextAuthKey}:${companyId}`
    if (prevContextKeyRef.current === nextKey) return
    const authChanged = prevAuthKeyRef.current !== nextAuthKey
    prevAuthKeyRef.current = nextAuthKey
    prevContextKeyRef.current = nextKey
    contextEpochRef.current += 1
    abortRef.current?.abort()
    abortRef.current = null
    setStreaming(false)
    setProposalBusyId(null)
    setDraft(EMPTY_DRAFT)
    setError(null)
    // 切换账套/登录态时立即清理当前界面已展示的待确认卡与未落定乐观消息，
    // 防止旧账套确认卡残留在新账套工作区；重新打开原对话时按服务端正式状态恢复。
    setProposals([])
    setMessages(prev => prev.filter(m => !String(m.id).startsWith('opt-')))
    if (authChanged) {
      setActiveSessionId(null)
      setActiveSession(null)
      setMessages([])
      setSessions([])
    }
  }, [companyId, sessionGeneration, activeUserId])

  const sessionSearchRef = useRef(sessionSearch)
  sessionSearchRef.current = sessionSearch

  const refreshSessions = useCallback(async (keyword?: string) => {
    setLoadingSessions(true)
    try {
      const res = await listAssistantSessionsApi({ keyword: keyword ?? sessionSearchRef.current, limit: 50 })
      setSessions(res.sessions || [])
    } catch {
      // 忽略静默列表刷新失败
    } finally {
      setLoadingSessions(false)
    }
  }, [])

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
    const epoch = contextEpochRef.current
    setError(null)
    setActiveSessionId(sessionId)
    setDraft(EMPTY_DRAFT)
    setProposals([])
    try {
      const detail = await getAssistantSessionDetailApi(sessionId)
      if (contextEpochRef.current !== epoch) return
      setActiveSession(detail.session)
      setMessages(detail.messages || [])
      setProposals(detail.proposals || [])
    } catch (err) {
      if (contextEpochRef.current !== epoch) return
      setError(err instanceof Error ? err.message : '加载对话失败')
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
    const epoch = contextEpochRef.current
    setStreaming(false)
    setDraft(EMPTY_DRAFT)
    if (activeSessionId) {
      // 后端收到断链后会落库已流出的半截回答与工具中断占位，稍后回拉刷新保持视图一致
      setTimeout(() => {
        if (contextEpochRef.current !== epoch) return
        getAssistantSessionDetailApi(activeSessionId).then(detail => {
          if (contextEpochRef.current !== epoch) return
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

  const buildStreamCallbacks = useCallback((expectedEpoch: number) => ({
    onStepStatus: (label: string) => {
      if (contextEpochRef.current !== expectedEpoch) return
      setDraft(d => ({ ...d, stepStatus: label }))
    },
    onReasoningDelta: (delta: string) => {
      if (contextEpochRef.current !== expectedEpoch) return
      setDraft(d => ({ ...d, reasoning: d.reasoning + delta }))
    },
    onTextDelta: (delta: string) => {
      if (contextEpochRef.current !== expectedEpoch) return
      setDraft(d => ({ ...d, text: d.text + delta, stepStatus: null }))
    },
    onToolStart: (trace: AgentToolTrace) => {
      if (contextEpochRef.current !== expectedEpoch) return
      setDraft(d => ({
        ...d,
        traces: [...d.traces, trace],
      }))
    },
    onToolResult: (trace: AgentToolTrace) => {
      if (contextEpochRef.current !== expectedEpoch) return
      setDraft(d => ({
        ...d,
        traces: d.traces.map(t => (t.toolCallId === trace.toolCallId ? { ...t, ...trace } : t)),
      }))
    },
    onUiBlock: (block: AgentUiBlock) => {
      if (contextEpochRef.current !== expectedEpoch) return
      setDraft(d => ({
        ...d,
        uiBlocks: [...d.uiBlocks, block],
      }))
    },
    onProposalCreated: (proposal: AgentProposal) => {
      if (contextEpochRef.current !== expectedEpoch) return
      upsertProposal(proposal)
    },
    onProposalUpdated: (proposal: AgentProposal) => {
      if (contextEpochRef.current !== expectedEpoch) return
      upsertProposal(proposal)
    },
  }), [upsertProposal])

  const sendMessage = useCallback(async (text: string, activeContext?: Record<string, unknown> | null) => {
    const trimmed = text.trim()
    if (!trimmed || streaming) return false
    const epoch = contextEpochRef.current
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
        buildStreamCallbacks(epoch),
        ctrl.signal,
      )
      if (contextEpochRef.current !== epoch) return false
      const sid = result.session?.id || activeSessionId
      if (sid) {
        setActiveSessionId(sid)
        const detail = await getAssistantSessionDetailApi(sid)
        if (contextEpochRef.current !== epoch) return false
        setActiveSession(detail.session)
        setMessages(detail.messages || [])
        setProposals(detail.proposals || [])
      }
      if (contextEpochRef.current === epoch) await refreshSessions()
      return true
    } catch (err) {
      if (contextEpochRef.current !== epoch) {
        setMessages(prev => prev.filter(m => m.id !== optimisticUser.id))
        return false
      }
      if ((err as Error)?.name === 'AbortError') {
        return false
      }
      setMessages(prev => prev.filter(m => m.id !== optimisticUser.id))
      setError(err instanceof AssistantRequestError || err instanceof Error ? err.message : '发送失败，请重试')
      return false
    } finally {
      if (contextEpochRef.current === epoch) {
        setStreaming(false)
        setDraft(EMPTY_DRAFT)
        abortRef.current = null
      }
    }
  }, [activeSessionId, buildStreamCallbacks, refreshSessions, streaming])

  const approveProposal = useCallback(async (proposal: AgentProposal) => {
    if (proposalBusyId || streaming) return
    const epoch = contextEpochRef.current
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
        buildStreamCallbacks(epoch),
        ctrl.signal,
      )
      if (contextEpochRef.current !== epoch) return
      if (res?.proposal) upsertProposal(res.proposal)
      invalidateXiaomanErpQueries()
      const sid = proposal.sessionId || activeSessionId
      if (sid) {
        const detail = await getAssistantSessionDetailApi(sid)
        if (contextEpochRef.current !== epoch) return
        setActiveSession(detail.session)
        setMessages(detail.messages || [])
        setProposals(detail.proposals || [])
      }
      if (contextEpochRef.current === epoch) await refreshSessions()
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError') {
        const isInProgress = err instanceof AssistantRequestError && err.code === 'PROPOSAL_IN_PROGRESS'
        setError(isInProgress
          ? '该操作正在执行中，请勿重复提交，正在自动刷新最新结果…'
          : (err instanceof Error ? err.message : '确认执行失败，请核对原状态'))
        const sid = proposal.sessionId || activeSessionId
        if (sid && contextEpochRef.current === epoch) {
          const reload = () => {
            if (contextEpochRef.current !== epoch) return
            getAssistantSessionDetailApi(sid).then(d => {
              if (contextEpochRef.current !== epoch) return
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
      if (contextEpochRef.current === epoch) {
        setProposalBusyId(null)
        setStreaming(false)
        setDraft(EMPTY_DRAFT)
        abortRef.current = null
      }
    }
  }, [activeSessionId, buildStreamCallbacks, proposalBusyId, refreshSessions, streaming, upsertProposal])

  const batchApproveProposals = useCallback(async (targets: AgentProposal[]) => {
    const pending = targets.filter(p => p.status === 'pending_confirm')
    if (!pending.length || proposalBusyId || streaming) return
    const epoch = contextEpochRef.current
    setError(null)
    setProposalBusyId('batch')
    setStreaming(true)
    setDraft({ ...EMPTY_DRAFT, stepStatus: `正在依次复核并执行 ${pending.length} 项业务操作…` })
    const ctrl = new AbortController()
    abortRef.current = ctrl
    try {
      const res = await streamBatchApproveProposals(
        pending.map(p => ({ proposalId: p.id, revision: p.revision })),
        buildStreamCallbacks(epoch),
        ctrl.signal,
      )
      if (contextEpochRef.current !== epoch) return
      for (const item of res?.results || []) {
        if (item?.proposal) upsertProposal(item.proposal)
      }
      invalidateXiaomanErpQueries()
      const sid = pending[0].sessionId || activeSessionId
      if (sid) {
        const detail = await getAssistantSessionDetailApi(sid)
        if (contextEpochRef.current !== epoch) return
        setActiveSession(detail.session)
        setMessages(detail.messages || [])
        setProposals(detail.proposals || [])
      }
      if (contextEpochRef.current === epoch) await refreshSessions()
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError') {
        setError(err instanceof Error ? err.message : '批量确认失败，请逐项核对状态')
      }
    } finally {
      if (contextEpochRef.current === epoch) {
        setProposalBusyId(null)
        setStreaming(false)
        setDraft(EMPTY_DRAFT)
        abortRef.current = null
      }
    }
  }, [activeSessionId, buildStreamCallbacks, proposalBusyId, refreshSessions, streaming, upsertProposal])

  const rejectProposal = useCallback(async (proposal: AgentProposal) => {
    if (proposalBusyId || streaming) return
    const epoch = contextEpochRef.current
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
        buildStreamCallbacks(epoch),
        ctrl.signal,
      )
      if (contextEpochRef.current !== epoch) return
      if (res?.proposal) upsertProposal(res.proposal)
      invalidateXiaomanErpQueries()
      const sid = proposal.sessionId || activeSessionId
      if (sid) {
        const detail = await getAssistantSessionDetailApi(sid)
        if (contextEpochRef.current !== epoch) return
        setActiveSession(detail.session)
        setMessages(detail.messages || [])
        setProposals(detail.proposals || [])
      }
      if (contextEpochRef.current === epoch) await refreshSessions()
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError') {
        setError(err instanceof Error ? err.message : '取消操作失败')
      }
    } finally {
      if (contextEpochRef.current === epoch) {
        setProposalBusyId(null)
        setStreaming(false)
        setDraft(EMPTY_DRAFT)
        abortRef.current = null
      }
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
      setError(err instanceof Error ? err.message : '重命名对话失败')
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
      setError(err instanceof Error ? err.message : '删除对话失败')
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
