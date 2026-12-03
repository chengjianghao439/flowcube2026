import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useLocation, useNavigate } from 'react-router-dom'
import {
  AlertTriangle,
  ArrowUp,
  ExternalLink,
  Info,
  RotateCcw,
  Square,
  X,
} from 'lucide-react'
import {
  recoverProposalApi,
  streamAgentTurn,
  streamApproveProposal,
  streamBatchApproveProposals,
  streamRejectProposal,
} from '@/api/assistant'
import MessageText from '@/components/agent/MessageText'
import ToolTracePanel from '@/components/agent/ToolTracePanel'
import ApprovalCard from '@/components/agent/ApprovalCard'
import AgentBlocks from '@/components/agent/AgentBlocks'
import type { AgentProposal, AgentToolTrace, AgentUiBlock } from '@/components/agent/types'
import xiaomanLogo from '@/assets/brand/xiaoman-logo.svg'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { useWorkspaceStore } from '@/store/workspaceStore'
import { useCompanyStore } from '@/store/companyStore'
import { useAuthStore } from '@/store/authStore'
import { buildWorkspaceTabRegistrationFromPath } from '@/router/workspaceRouteMeta'
import { resolveRouteTitle } from '@/router/routeDefinitions'
import { petAlertKey, useXiaomanPetStore } from '@/store/xiaomanPetStore'

interface PetMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  reasoning?: string
  traces?: AgentToolTrace[]
  uiBlocks?: AgentUiBlock[]
}

type DockedSide = 'left' | 'right' | null
interface PetPosition { x: number; y: number; docked: DockedSide }

const ORB_SIZE = 46
const EDGE_SNAP_PX = 40
const VERTICAL_MARGIN = 12
const DRAG_THRESHOLD_PX = 5
const STORAGE_KEY = 'xiaoman_pet_pos_v1'

function getViewportSize() {
  if (typeof window === 'undefined') return { w: 1280, h: 800 }
  return { w: window.innerWidth, h: window.innerHeight }
}

function clampPosition(pos: PetPosition, vw: number, vh: number): PetPosition {
  const maxX = Math.max(0, vw - ORB_SIZE)
  const maxY = Math.max(VERTICAL_MARGIN, vh - ORB_SIZE - VERTICAL_MARGIN)
  const y = Math.min(maxY, Math.max(VERTICAL_MARGIN, Math.round(pos.y)))
  if (pos.docked === 'left') return { x: 0, y, docked: 'left' }
  if (pos.docked === 'right') return { x: maxX, y, docked: 'right' }
  return { x: Math.min(maxX, Math.max(0, Math.round(pos.x))), y, docked: null }
}

function loadInitialPosition(): PetPosition {
  const { w, h } = getViewportSize()
  const fallback: PetPosition = { x: Math.max(0, w - ORB_SIZE), y: Math.max(VERTICAL_MARGIN, h - ORB_SIZE - 28), docked: 'right' }
  if (typeof window === 'undefined') return fallback
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return fallback
    const parsed = JSON.parse(raw) as Partial<PetPosition>
    if (typeof parsed.x !== 'number' || typeof parsed.y !== 'number') return fallback
    const docked: DockedSide = parsed.docked === 'left' || parsed.docked === 'right' ? parsed.docked : null
    return clampPosition({ x: parsed.x, y: parsed.y, docked }, w, h)
  } catch {
    return fallback
  }
}

export function XiaomanDesktopPet() {
  const { can } = usePermission()
  const location = useLocation()
  const navigate = useNavigate()
  const openWorkspaceTab = useWorkspaceStore(s => s.addTab)
  const companyId = useCompanyStore(s => s.companyId)
  const sessionGeneration = useAuthStore(s => s.sessionGeneration)
  const activeUserId = useAuthStore(s => s.user?.id ?? null)

  const hasAssistantPerm = can(PERMISSIONS.ASSISTANT_USE)
  const isAssistantPage = location.pathname === '/assistant' || location.pathname.startsWith('/assistant/')

  const activeSourceKey = useXiaomanPetStore(s => s.activeSourceKey)
  const orderType = useXiaomanPetStore(s => s.orderType)
  const partyId = useXiaomanPetStore(s => s.partyId)
  const alerts = useXiaomanPetStore(s => s.alerts)
  const dismissedBySource = useXiaomanPetStore(s => s.dismissedBySource)
  const panelOpen = useXiaomanPetStore(s => s.panelOpen)
  const setPanelOpen = useXiaomanPetStore(s => s.setPanelOpen)
  const togglePanel = useXiaomanPetStore(s => s.togglePanel)
  const dismissAlert = useXiaomanPetStore(s => s.dismissAlert)
  const dismissAllAlerts = useXiaomanPetStore(s => s.dismissAllAlerts)
  const setPendingSessionId = useXiaomanPetStore(s => s.setPendingSessionId)

  const [pos, setPos] = useState<PetPosition>(loadInitialPosition)
  const [hovering, setHovering] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [messages, setMessages] = useState<PetMessage[]>([])
  const [proposals, setProposals] = useState<AgentProposal[]>([])
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [stepStatus, setStepStatus] = useState<string | null>(null)
  const [streamText, setStreamText] = useState('')
  const [streamTraces, setStreamTraces] = useState<AgentToolTrace[]>([])
  const [error, setError] = useState<string | null>(null)

  const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number; moved: boolean } | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const orbRef = useRef<HTMLButtonElement | null>(null)
  const bottomRef = useRef<HTMLDivElement | null>(null)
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
    setBusy(false)
    setStepStatus(null)
    setStreamText('')
    setStreamTraces([])
    setError(null)
    setProposals([])
    if (authChanged) {
      setSessionId(null)
      setMessages([])
    }
  }, [companyId, sessionGeneration, activeUserId])

  const upsertProposal = useCallback((next: AgentProposal) => {
    setProposals(prev => {
      const idx = prev.findIndex(p => p.id === next.id)
      if (idx === -1) return [...prev, next]
      const copy = [...prev]
      copy[idx] = next
      return copy
    })
  }, [])

  useEffect(() => {
    if (panelOpen) {
      bottomRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'end' })
    }
  }, [panelOpen, messages.length, streamText, streamTraces.length, proposals.length])

  const visibleAlerts = useMemo(() => {
    const dismissed = new Set(activeSourceKey ? (dismissedBySource[activeSourceKey] || []) : [])
    return alerts.filter(a => !dismissed.has(petAlertKey(a)))
  }, [alerts, activeSourceKey, dismissedBySource])

  useEffect(() => {
    const onResize = () => {
      const { w, h } = getViewportSize()
      setPos(prev => clampPosition(prev, w, h))
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  useEffect(() => {
    if (!panelOpen) return
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === 'Escape') setPanelOpen(false) }
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node
      if (panelRef.current?.contains(target) || orbRef.current?.contains(target)) return
      setPanelOpen(false)
    }
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('mousedown', onMouseDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('mousedown', onMouseDown)
    }
  }, [panelOpen, setPanelOpen])

  const openRoute = useCallback((route: string) => {
    const clean = route.startsWith('/') ? route : `/${route}`
    const title = resolveRouteTitle(clean.split(/[?#]/)[0] || '/') || clean
    openWorkspaceTab({ ...buildWorkspaceTabRegistrationFromPath(clean), title })
    navigate(clean)
    setPanelOpen(false)
  }, [navigate, openWorkspaceTab, setPanelOpen])

  const openFullWorkspace = useCallback(() => {
    if (sessionId) setPendingSessionId(sessionId)
    openRoute('/assistant')
  }, [openRoute, sessionId, setPendingSessionId])

  const buildPageContext = useCallback(() => ({
    route: location.pathname,
    ...(orderType ? { orderType } : {}),
    ...(partyId ? { partyId } : {}),
  }), [location.pathname, orderType, partyId])

  const sendMessage = useCallback(async (rawText?: string) => {
    const text = (rawText ?? input).trim()
    if (!text || busy) return
    if (rawText === undefined) setInput('')
    setError(null)
    setBusy(true)
    setStepStatus('正在理解目标…')
    setStreamText('')
    setStreamTraces([])

    const userMsg: PetMessage = { id: `u-${Date.now()}`, role: 'user', content: text }
    setMessages(prev => [...prev, userMsg])
    const ctrl = new AbortController()
    abortRef.current = ctrl

    let finalTraces: AgentToolTrace[] = []
    let finalBlocks: AgentUiBlock[] = []
    try {
      const res = await streamAgentTurn(
        { sessionId, message: text, activeContext: buildPageContext() },
        {
          onStepStatus: label => setStepStatus(label),
          onTextDelta: delta => { setStepStatus(null); setStreamText(prev => prev + delta) },
          onToolStart: t => {
            finalTraces = [...finalTraces, t]
            setStreamTraces(finalTraces)
          },
          onToolResult: t => {
            finalTraces = finalTraces.map(x => (x.toolCallId === t.toolCallId ? { ...x, ...t } : x))
            setStreamTraces(finalTraces)
          },
          onUiBlock: b => { finalBlocks = [...finalBlocks, b] },
          onProposalCreated: p => upsertProposal(p),
          onProposalUpdated: p => upsertProposal(p),
        },
        ctrl.signal,
      )
      if (res.session?.id) setSessionId(res.session.id)
      const returnedProposals = res.proposals?.length ? res.proposals : (res.proposal ? [res.proposal] : [])
      for (const p of returnedProposals) upsertProposal(p)
      if (res.message?.content) {
        setMessages(prev => [...prev, {
          id: String(res.message!.id || `a-${Date.now()}`),
          role: 'assistant',
          content: res.message!.content,
          traces: finalTraces,
          uiBlocks: res.uiBlocks?.length ? res.uiBlocks : finalBlocks,
        }])
      }
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError') {
        setError(err instanceof Error ? err.message : '发送失败，请重试')
      }
    } finally {
      setBusy(false)
      setStepStatus(null)
      setStreamText('')
      setStreamTraces([])
      abortRef.current = null
    }
  }, [buildPageContext, busy, input, sessionId, upsertProposal])

  const handleProposalAction = useCallback(async (action: 'approve' | 'reject' | 'recover', prop: AgentProposal) => {
    if (busy) return
    const epoch = contextEpochRef.current
    const ctrl = new AbortController()
    abortRef.current = ctrl
    setError(null)
    setBusy(true)
    setStepStatus(action === 'approve' ? '正在执行并核验…' : (action === 'recover' ? '正在核对原结果…' : '正在取消…'))
    setStreamText('')
    try {
      if (action === 'recover') {
        const res = await recoverProposalApi(prop.id, ctrl.signal)
        if (contextEpochRef.current !== epoch) return
        if (res.proposal) upsertProposal(res.proposal)
      } else if (action === 'approve') {
        const res = await streamApproveProposal(prop.id, { revision: prop.revision, resume: true }, {
          onProposalUpdated: p => { if (contextEpochRef.current === epoch) upsertProposal(p) },
          onTextDelta: delta => { if (contextEpochRef.current === epoch) setStreamText(prev => prev + delta) },
        }, ctrl.signal)
        if (contextEpochRef.current !== epoch) return
        if (res.proposal) upsertProposal(res.proposal)
        if (res.continued?.message?.content) {
          setMessages(prev => [...prev, {
            id: `a-${Date.now()}`,
            role: 'assistant',
            content: res.continued!.message!.content,
            uiBlocks: res.continued!.uiBlocks,
          }])
        }
      } else {
        const res = await streamRejectProposal(prop.id, { resume: true }, {
          onProposalUpdated: p => { if (contextEpochRef.current === epoch) upsertProposal(p) },
          onTextDelta: delta => { if (contextEpochRef.current === epoch) setStreamText(prev => prev + delta) },
        }, ctrl.signal)
        if (contextEpochRef.current !== epoch) return
        if (res.proposal) upsertProposal(res.proposal)
        if (res.continued?.message?.content) {
          setMessages(prev => [...prev, {
            id: `a-${Date.now()}`,
            role: 'assistant',
            content: res.continued!.message!.content,
          }])
        }
      }
    } catch (err) {
      if (contextEpochRef.current === epoch && (err as Error)?.name !== 'AbortError') {
        setError(err instanceof Error ? err.message : '操作失败')
      }
    } finally {
      if (contextEpochRef.current === epoch) {
        setBusy(false)
        setStepStatus(null)
        setStreamText('')
      }
      if (abortRef.current === ctrl) abortRef.current = null
    }
  }, [busy, upsertProposal])

  const handleBatchApprove = useCallback(async () => {
    const pending = proposals.filter(p => p.status === 'pending_confirm')
    if (pending.length < 2 || busy) return
    const epoch = contextEpochRef.current
    const ctrl = new AbortController()
    abortRef.current = ctrl
    setError(null)
    setBusy(true)
    setStepStatus(`正在依次确认 ${pending.length} 项操作…`)
    setStreamText('')
    try {
      const res = await streamBatchApproveProposals(
        pending.map(p => ({ proposalId: p.id, revision: p.revision })),
        {
          onProposalUpdated: p => { if (contextEpochRef.current === epoch) upsertProposal(p) },
          onTextDelta: delta => { if (contextEpochRef.current === epoch) setStreamText(prev => prev + delta) },
        },
        ctrl.signal,
      )
      if (contextEpochRef.current !== epoch) return
      for (const item of res?.results || []) {
        if (item?.proposal) upsertProposal(item.proposal)
      }
      if (res?.continued?.message?.content) {
        setMessages(prev => [...prev, {
          id: `a-${Date.now()}`,
          role: 'assistant',
          content: res.continued!.message!.content,
          uiBlocks: res.continued!.uiBlocks,
        }])
      }
    } catch (err) {
      if (contextEpochRef.current === epoch && (err as Error)?.name !== 'AbortError') {
        setError(err instanceof Error ? err.message : '批量确认失败')
      }
    } finally {
      if (contextEpochRef.current === epoch) {
        setBusy(false)
        setStepStatus(null)
        setStreamText('')
      }
      if (abortRef.current === ctrl) abortRef.current = null
    }
  }, [busy, proposals, upsertProposal])

  const handlePointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId)
    dragRef.current = { startX: e.clientX, startY: e.clientY, origX: pos.x, origY: pos.y, moved: false }
  }

  const handlePointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (!dragRef.current) return
    const dx = e.clientX - dragRef.current.startX
    const dy = e.clientY - dragRef.current.startY
    if (!dragRef.current.moved && Math.hypot(dx, dy) > DRAG_THRESHOLD_PX) {
      dragRef.current.moved = true
      setDragging(true)
    }
    if (dragRef.current.moved) {
      const { w, h } = getViewportSize()
      setPos(clampPosition({ x: dragRef.current.origX + dx, y: dragRef.current.origY + dy, docked: null }, w, h))
    }
  }

  const handlePointerUp = () => {
    const state = dragRef.current
    dragRef.current = null
    setDragging(false)
    if (!state) return
    if (!state.moved) {
      togglePanel()
      return
    }
    const { w, h } = getViewportSize()
    let docked: DockedSide = null
    if (pos.x <= EDGE_SNAP_PX) docked = 'left'
    else if (pos.x >= w - ORB_SIZE - EDGE_SNAP_PX) docked = 'right'
    const snapped = clampPosition({ x: pos.x, y: pos.y, docked }, w, h)
    setPos(snapped)
    try { window.localStorage.setItem(STORAGE_KEY, JSON.stringify(snapped)) } catch { /* ignore */ }
  }

  if (!hasAssistantPerm || isAssistantPage) return null

  const { w: vw, h: vh } = getViewportSize()
  const halfHidden = !panelOpen && !hovering && !dragging && visibleAlerts.length === 0
  const orbTranslateX = halfHidden
    ? (pos.docked === 'right' ? 22 : pos.docked === 'left' ? -22 : 0)
    : 0

  const panelWidth = Math.min(410, vw - 24)
  const panelHeight = Math.min(540, vh - 32)
  const panelLeft = pos.x + ORB_SIZE / 2 > vw / 2
    ? Math.max(12, pos.x - panelWidth - 10)
    : Math.min(vw - panelWidth - 12, pos.x + ORB_SIZE + 10)
  const panelTop = Math.min(vh - panelHeight - 16, Math.max(16, pos.y - panelHeight + ORB_SIZE))

  return createPortal(
    <>
      <button
        ref={orbRef}
        type="button"
        title="唤出小满"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onMouseEnter={() => setHovering(true)}
        onMouseLeave={() => setHovering(false)}
        style={{
          position: 'fixed',
          left: pos.x,
          top: pos.y,
          width: ORB_SIZE,
          height: ORB_SIZE,
          transform: `translateX(${orbTranslateX}px)`,
          zIndex: 60,
        }}
        className="rounded-full shadow-lg bg-white border border-slate-200 flex items-center justify-center transition-transform duration-200 cursor-grab active:cursor-grabbing"
      >
        <img src={xiaomanLogo} alt="小满" className="w-9 h-9 rounded-full pointer-events-none select-none" />
        {visibleAlerts.length > 0 && (
          <span className="absolute -top-1 -right-1 min-w-[18px] h-[18px] px-1 rounded-full bg-amber-500 text-white text-[10px] font-bold flex items-center justify-center shadow">
            {visibleAlerts.length}
          </span>
        )}
      </button>

      {panelOpen && (
        <div
          ref={panelRef}
          style={{ position: 'fixed', left: panelLeft, top: panelTop, width: panelWidth, height: panelHeight, zIndex: 61 }}
          className="rounded-2xl bg-white border border-slate-200 shadow-2xl flex flex-col overflow-hidden"
        >
          <div className="px-3.5 py-2.5 bg-slate-900 text-white flex items-center justify-between gap-2 shrink-0">
            <div className="flex items-center gap-2 min-w-0">
              <img src={xiaomanLogo} alt="小满" className="w-6 h-6 rounded-full" />
              <div className="min-w-0">
                <div className="text-xs font-semibold leading-tight">小满 · 随行伙伴</div>
                <div className="text-[10px] text-slate-300 break-words">当前页：{location.pathname}</div>
              </div>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                title="清空当前对话"
                onClick={() => { setSessionId(null); setMessages([]); setProposals([]); setError(null) }}
                className="p-1 rounded hover:bg-slate-700 text-slate-300"
              >
                <RotateCcw className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                title="在完整工作区继续此对话"
                onClick={openFullWorkspace}
                className="inline-flex items-center gap-1 px-2 py-1 rounded bg-slate-700 hover:bg-slate-600 text-[11px]"
              >
                <span>完整页</span>
                <ExternalLink className="w-3 h-3" />
              </button>
              <button type="button" onClick={() => setPanelOpen(false)} className="p-1 rounded hover:bg-slate-700 text-slate-300">
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          {visibleAlerts.length > 0 && (
            <div className="p-2.5 bg-amber-50/90 border-b border-amber-200 space-y-1.5 max-h-40 overflow-y-auto shrink-0">
              <div className="flex items-center justify-between text-[11px] font-semibold text-amber-900">
                <span>做单习惯巡检提醒（{visibleAlerts.length}）</span>
                <button type="button" onClick={dismissAllAlerts} className="text-amber-700 hover:underline font-normal">全部忽略</button>
              </div>
              {visibleAlerts.map(a => (
                <div key={petAlertKey(a)} className="flex items-start justify-between gap-2 bg-white/80 rounded-lg px-2 py-1.5 text-[11px] border border-amber-200/80">
                  <div className="flex items-start gap-1.5 min-w-0">
                    {a.severity === 'warning'
                      ? <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0 mt-0.5" />
                      : <Info className="w-3.5 h-3.5 text-blue-600 shrink-0 mt-0.5" />}
                    <div className="min-w-0">
                      <div className="font-medium text-slate-900">{a.title}</div>
                      <div className="text-slate-600">{a.detail}</div>
                    </div>
                  </div>
                  <button type="button" onClick={() => dismissAlert(a)} className="text-slate-400 hover:text-slate-600 shrink-0">
                    <X className="w-3 h-3" />
                  </button>
                </div>
              ))}
            </div>
          )}

          <div className="flex-1 overflow-y-auto p-3 space-y-2.5 bg-slate-50/50">
            {messages.length === 0 && !busy && (
              <div className="text-center py-6 space-y-2">
                <p className="text-xs text-slate-500">我会结合你当前打开的页面帮你查证或准备业务单据。</p>
                <div className="flex flex-wrap justify-center gap-1.5 pt-1">
                  {['看看今天有哪些待办和异常', '查哪些商品急需补货'].map(q => (
                    <button
                      key={q}
                      type="button"
                      onClick={() => void sendMessage(q)}
                      className="px-2.5 py-1 rounded-full border border-slate-200 bg-white hover:bg-slate-100 text-[11px] text-slate-700"
                    >
                      {q}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {messages.map(m => (
              <div key={m.id} className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}>
                {m.role === 'user' ? (
                  <div className="max-w-[85%] rounded-2xl rounded-tr-sm bg-slate-900 text-white px-3 py-1.5 text-xs leading-relaxed">
                    {m.content}
                  </div>
                ) : (
                  <div className="w-full rounded-xl bg-white border border-slate-200 px-3 py-2 text-xs">
                    <ToolTracePanel traces={m.traces} />
                    <MessageText text={m.content} onNavigate={openRoute} />
                    <AgentBlocks blocks={m.uiBlocks} onNavigate={openRoute} />
                  </div>
                )}
              </div>
            ))}

            {proposals.map(p => (
              <ApprovalCard
                key={p.id}
                proposal={p}
                busy={busy}
                compact
                onApprove={prop => void handleProposalAction('approve', prop)}
                onReject={prop => void handleProposalAction('reject', prop)}
                onRecover={prop => void handleProposalAction('recover', prop)}
                onNavigate={openRoute}
              />
            ))}

            {proposals.filter(p => p.status === 'pending_confirm').length >= 2 && (
              <div className="rounded-lg border border-amber-200 bg-amber-50/90 px-2.5 py-2 flex items-center justify-between gap-2 text-[11px]">
                <span className="text-amber-900 font-medium">
                  共 {proposals.filter(p => p.status === 'pending_confirm').length} 项待确认
                </span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleBatchApprove()}
                  className="px-2.5 py-1 rounded bg-slate-900 hover:bg-slate-800 text-white font-medium disabled:opacity-50"
                >
                  一键全部确认
                </button>
              </div>
            )}

            {busy && (
              <div className="rounded-xl bg-white border border-blue-200 px-3 py-2">
                <ToolTracePanel traces={streamTraces} stepStatus={stepStatus} defaultOpen />
                {streamText && <MessageText text={streamText} onNavigate={openRoute} />}
              </div>
            )}

            {error && (
              <div className="rounded-lg bg-rose-50 border border-rose-200 px-2.5 py-1.5 text-[11px] text-rose-700">{error}</div>
            )}
            <div ref={bottomRef} />
          </div>

          <div className="p-2.5 border-t border-slate-200 bg-white flex items-center gap-1.5 shrink-0">
            <input
              type="text"
              value={input}
              onChange={e => setInput(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); void sendMessage() } }}
              placeholder="直接说你想查或办的事…"
              className="flex-1 px-2.5 py-1.5 rounded-lg border border-slate-200 text-xs focus:outline-none focus:border-slate-400"
            />
            {busy ? (
              <button
                type="button"
                onClick={() => abortRef.current?.abort()}
                className="p-2 rounded-lg bg-rose-600 text-white"
              >
                <Square className="w-3.5 h-3.5 fill-current" />
              </button>
            ) : (
              <button
                type="button"
                disabled={!input.trim()}
                onClick={() => void sendMessage()}
                className="p-2 rounded-lg bg-slate-900 disabled:bg-slate-200 text-white"
              >
                <ArrowUp className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>
      )}
    </>,
    document.body,
  )
}

export default XiaomanDesktopPet
