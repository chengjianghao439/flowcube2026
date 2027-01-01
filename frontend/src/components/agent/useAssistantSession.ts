import { useCallback, useEffect, useRef, useState } from 'react'
import { useAuthStore } from '@/store/authStore'
import { useCompanyStore } from '@/store/companyStore'
import { queryClient } from '@/lib/queryClient'
import { batchApprovalItems, canBatchApprove } from './proposalActions'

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
  type SessionPage,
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

  const paging = useRef<{ id: string; page?: SessionPage } | null>(null)
  const [hasEarlier, setHasEarlier] = useState(false)
  const [loadingEarlier, setLoadingEarlier] = useState(false)
  const abortRef = useRef<AbortController | null>(null)
  const contextEpochRef = useRef(0)
  const listEpochRef = useRef(0)
  const prevAuthKeyRef = useRef(`${sessionGeneration}:${activeUserId ?? ''}`)
  const prevContextKeyRef = useRef(`${sessionGeneration}:${activeUserId ?? ''}:${companyId}`)

  const cancelCurrent = useCallback(() => {
    paging.current = null
    setHasEarlier(false)
    setLoadingEarlier(false)
    contextEpochRef.current += 1
    abortRef.current?.abort()
    abortRef.current = null
  }, [])

  useEffect(() => () => {
    listEpochRef.current += 1
    cancelCurrent()
  }, [cancelCurrent])

  useEffect(() => {
    const nextAuthKey = `${sessionGeneration}:${activeUserId ?? ''}`
    const nextKey = `${nextAuthKey}:${companyId}`
    if (prevContextKeyRef.current === nextKey) return
    const authChanged = prevAuthKeyRef.current !== nextAuthKey
    prevAuthKeyRef.current = nextAuthKey
    prevContextKeyRef.current = nextKey
    cancelCurrent()
    listEpochRef.current += 1
    setLoadingSessions(false)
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
  }, [companyId, sessionGeneration, activeUserId, cancelCurrent])

  const sessionSearchRef = useRef(sessionSearch)
  sessionSearchRef.current = sessionSearch

  const refreshSessions = useCallback(async (keyword?: string) => {
    const request = ++listEpochRef.current
    setLoadingSessions(true)
    try {
      const res = await listAssistantSessionsApi({ keyword: keyword ?? sessionSearchRef.current, limit: 50 })
      if (listEpochRef.current === request) setSessions(res.sessions || [])
    } catch {
      // 忽略静默列表刷新失败
    } finally {
      if (listEpochRef.current === request) setLoadingSessions(false)
    }
  }, [])

  const loadInitial = useCallback(async () => {
    const initialListEpoch = listEpochRef.current
    const [meRes, capRes] = await Promise.allSettled([
      getAssistantMeApi(),
      getAssistantCapabilitiesApi(),
    ])
    if (meRes.status === 'fulfilled') setMe(meRes.value)
    if (capRes.status === 'fulfilled') setCapabilities(capRes.value)
    // 员工查询或桌宠交接已经发起了更新的读取，初始化不得再覆盖它。
    if (initialListEpoch === listEpochRef.current) await refreshSessions()
  }, [refreshSessions])

  useEffect(() => {
    void loadInitial()
  }, [loadInitial])

  const readSession = useCallback(async (sessionId: string, epoch: number, signal?: AbortSignal, earlier = false) => {
    const page = paging.current?.id === sessionId ? paging.current.page : undefined
    const detail = await getAssistantSessionDetailApi(sessionId, signal, page, earlier)
    if (contextEpochRef.current !== epoch || signal?.aborted || detail.session.id !== sessionId) return
    setActiveSession(detail.session)
    paging.current = { id: sessionId, page: detail.page }
    setHasEarlier(!!detail.page?.hasEarlier)
    setMessages(previous => {
      if (!detail.page || detail.page.mode === 'replace' || !page) return detail.messages || []
      const merged = previous.filter(m => !String(m.id).startsWith('opt-')).concat(detail.messages || [])
      return merged.sort((a, b) => Number(a.seq) - Number(b.seq))
    })
    setProposals(detail.proposals || [])
  }, [])

  const loadEarlier = async () => {
    if (!hasEarlier || loadingEarlier || !activeSessionId || streaming) return
    setLoadingEarlier(true)
    try { await readSession(activeSessionId, contextEpochRef.current, undefined, true) }
    catch { setError('读取更早消息失败，请重试。') }
    finally { setLoadingEarlier(false) }
  }

  const openSession = useCallback(async (sessionId: string) => {
    cancelCurrent()
    const epoch = contextEpochRef.current
    const ctrl = new AbortController()
    abortRef.current = ctrl
    setError(null)
    setActiveSessionId(sessionId)
    setActiveSession(null)
    setMessages([])
    setStreaming(false)
    setProposalBusyId(null)
    setDraft(EMPTY_DRAFT)
    setProposals([])
    try {
      await readSession(sessionId, epoch, ctrl.signal)
    } catch (err) {
      if (contextEpochRef.current !== epoch) return
      setError(err instanceof Error ? err.message : '加载对话失败')
    } finally {
      if (abortRef.current === ctrl) abortRef.current = null
    }
  }, [cancelCurrent, readSession])

  const startNewSession = useCallback(() => {
    cancelCurrent()
    setProposalBusyId(null)
    setError(null)
    setActiveSessionId(null)
    setActiveSession(null)
    setMessages([])
    setProposals([])
    setDraft(EMPTY_DRAFT)
    setStreaming(false)
  }, [cancelCurrent])

  const stopGeneration = useCallback(() => {
    cancelCurrent()
    const epoch = contextEpochRef.current
    if (proposalBusyId) {
      invalidateXiaomanErpQueries()
      setError('已停止接收回复。已提交的操作不会撤回，请核对卡片状态，不要重复提交。')
    }
    setProposalBusyId(null)
    setStreaming(false)
    setDraft(EMPTY_DRAFT)
    if (activeSessionId) {
      // 后端收到断链后会落库已流出的半截回答与工具中断占位，稍后回拉刷新保持视图一致
      setTimeout(() => {
        if (contextEpochRef.current !== epoch) return
        void readSession(activeSessionId, epoch).catch(() => {
          if (contextEpochRef.current === epoch) setError('暂时无法刷新对话，请重新打开并核对操作结果。')
        })
      }, 250)
    }
  }, [activeSessionId, cancelCurrent, proposalBusyId, readSession])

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

  const sendMessage = useCallback(async (text: string, activeContext?: Record<string, unknown> | null, revisionTarget?: { id: string; revision: number }) => {
    const trimmed = text.trim()
    if (!trimmed || streaming || proposalBusyId) return false
    const epoch = ++contextEpochRef.current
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
        { sessionId: activeSessionId, message: trimmed, activeContext, ...(revisionTarget ? { revisionTarget } : {}) },
        buildStreamCallbacks(epoch),
        ctrl.signal,
      )
      if (contextEpochRef.current !== epoch) return false
      const sid = result.session?.id || activeSessionId
      if (sid) {
        setActiveSessionId(sid)
        await readSession(sid, epoch, ctrl.signal)
        if (contextEpochRef.current !== epoch) return false
      }
      if (contextEpochRef.current === epoch) await refreshSessions()
      return true
    } catch (err) {
      if (contextEpochRef.current !== epoch) return false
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
  }, [activeSessionId, buildStreamCallbacks, proposalBusyId, readSession, refreshSessions, streaming])

  const approveProposal = useCallback(async (proposal: AgentProposal) => {
    if (proposalBusyId || streaming || proposal.redacted) return
    const epoch = ++contextEpochRef.current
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
      if (sid) await readSession(sid, epoch, ctrl.signal)
      if (contextEpochRef.current === epoch) await refreshSessions()
    } catch (err) {
      if (contextEpochRef.current === epoch && (err as Error)?.name !== 'AbortError') {
        const isInProgress = err instanceof AssistantRequestError && err.code === 'PROPOSAL_IN_PROGRESS'
        setError(isInProgress
          ? '该操作正在执行中，请勿重复提交，正在自动刷新最新结果…'
          : `${err instanceof Error ? err.message : '未收到完整回复'}。请核对原操作状态，不要重复提交。`)
        const sid = proposal.sessionId || activeSessionId
        if (sid && contextEpochRef.current === epoch) {
          const reload = () => {
            if (contextEpochRef.current !== epoch) return
            readSession(sid, epoch).then(() => {
              if (contextEpochRef.current === epoch && isInProgress) setError(null)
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
  }, [activeSessionId, buildStreamCallbacks, proposalBusyId, readSession, refreshSessions, streaming, upsertProposal])

  const batchApproveProposals = useCallback(async (targets: AgentProposal[]) => {
    const pending = targets.filter(canBatchApprove)
    if (!pending.length || proposalBusyId || streaming) return
    const epoch = ++contextEpochRef.current
    setError(null)
    setProposalBusyId('batch')
    setStreaming(true)
    setDraft({ ...EMPTY_DRAFT, stepStatus: `正在依次复核并执行 ${pending.length} 项业务操作…` })
    const ctrl = new AbortController()
    abortRef.current = ctrl
    try {
      const res = await streamBatchApproveProposals(
        batchApprovalItems(pending),
        buildStreamCallbacks(epoch),
        ctrl.signal,
      )
      if (contextEpochRef.current !== epoch) return
      for (const item of res?.results || []) {
        if (item?.proposal) upsertProposal(item.proposal)
      }
      invalidateXiaomanErpQueries()
      const sid = pending[0].sessionId || activeSessionId
      if (sid) await readSession(sid, epoch, ctrl.signal)
      if (contextEpochRef.current === epoch) await refreshSessions()
    } catch (err) {
      if (contextEpochRef.current === epoch && (err as Error)?.name !== 'AbortError') {
        setError(`${err instanceof Error ? err.message : '批量确认中断'}。请逐项核对状态，不要重复提交。`)
        invalidateXiaomanErpQueries()
        await readSession(pending[0].sessionId, epoch, ctrl.signal).catch(() => {})
      }
    } finally {
      if (contextEpochRef.current === epoch) {
        setProposalBusyId(null)
        setStreaming(false)
        setDraft(EMPTY_DRAFT)
        abortRef.current = null
      }
    }
  }, [activeSessionId, buildStreamCallbacks, proposalBusyId, readSession, refreshSessions, streaming, upsertProposal])

  const rejectProposal = useCallback(async (proposal: AgentProposal) => {
    if (proposalBusyId || streaming) return
    const epoch = ++contextEpochRef.current
    setError(null)
    setProposalBusyId(proposal.id)
    setStreaming(true)
    setDraft({ ...EMPTY_DRAFT, stepStatus: '正在取消该操作…' })
    const ctrl = new AbortController()
    abortRef.current = ctrl
    try {
      const res = await streamRejectProposal(
        proposal.id,
        { resume: true, revision: proposal.revision },
        buildStreamCallbacks(epoch),
        ctrl.signal,
      )
      if (contextEpochRef.current !== epoch) return
      if (res?.proposal) upsertProposal(res.proposal)
      invalidateXiaomanErpQueries()
      const sid = proposal.sessionId || activeSessionId
      if (sid) await readSession(sid, epoch, ctrl.signal)
      if (contextEpochRef.current === epoch) await refreshSessions()
    } catch (err) {
      if (contextEpochRef.current === epoch && (err as Error)?.name !== 'AbortError') {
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
  }, [activeSessionId, buildStreamCallbacks, proposalBusyId, readSession, refreshSessions, streaming, upsertProposal])

  const recoverProposal = useCallback(async (proposal: AgentProposal) => {
    if (proposalBusyId || streaming || proposal.redacted) return
    const epoch = ++contextEpochRef.current
    const ctrl = new AbortController()
    abortRef.current = ctrl
    setError(null)
    setProposalBusyId(proposal.id)
    try {
      const res = await recoverProposalApi(proposal.id, ctrl.signal)
      if (contextEpochRef.current !== epoch) return
      if (res?.proposal) upsertProposal(res.proposal)
      invalidateXiaomanErpQueries()
      const sid = proposal.sessionId || activeSessionId
      if (sid) await readSession(sid, epoch, ctrl.signal)
      if (contextEpochRef.current === epoch) await refreshSessions()
    } catch (err) {
      if (contextEpochRef.current === epoch) setError(err instanceof Error ? err.message : '核对原结果失败')
    } finally {
      if (contextEpochRef.current === epoch) setProposalBusyId(null)
      if (abortRef.current === ctrl) abortRef.current = null
    }
  }, [activeSessionId, proposalBusyId, readSession, refreshSessions, streaming, upsertProposal])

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
    openSession, loadEarlier, hasEarlier, loadingEarlier,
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
