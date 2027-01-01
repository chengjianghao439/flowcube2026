import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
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
  getAssistantCapabilitiesApi,
  getAssistantSessionDetailApi,
  recoverProposalApi,
  streamAgentTurn,
  streamApproveProposal,
  streamBatchApproveProposals,
  streamRejectProposal,
} from '@/api/assistant'
import MessageText from '@/components/agent/MessageText'
import ToolTracePanel from '@/components/agent/ToolTracePanel'
import ApprovalCard from '@/components/agent/ApprovalCard'
import { starterGoals } from '@/components/agent/capabilities'
import BatchApproval from '@/components/agent/BatchApproval'
import { batchApprovalItems, canBatchApprove } from '@/components/agent/proposalActions'
import AgentBlocks from '@/components/agent/AgentBlocks'
import TaskProgress from '@/components/agent/TaskProgress'
import type { AgentProposal, AgentToolTrace, AgentTurnResult, AgentUiBlock } from '@/components/agent/types'
import xiaomanLogo from '@/assets/brand/xiaoman-logo.svg'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { useWorkspaceStore } from '@/store/workspaceStore'
import { useCompanyStore } from '@/store/companyStore'
import { useAuthStore } from '@/store/authStore'
import { buildWorkspaceTabRegistrationFromPath } from '@/router/workspaceRouteMeta'
import { resolveRouteTitle } from '@/router/routeDefinitions'
import { petAlertKey, useXiaomanPetStore, XIAOMAN_PET_POS_STORAGE_KEY } from '@/store/xiaomanPetStore'
import { UserAvatar } from '@/components/shared/UserAvatar'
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

interface PetMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  reasoning?: string
  traces?: AgentToolTrace[]
  taskState?: unknown
  uiBlocks?: AgentUiBlock[]
}

type DockedSide = 'left' | 'right' | null
interface PetPosition { x: number; y: number; docked: DockedSide }

const ORB_SIZE = 46
const EDGE_SNAP_PX = 40
const VERTICAL_MARGIN = 12
const DRAG_THRESHOLD_PX = 5
const STORAGE_KEY = XIAOMAN_PET_POS_STORAGE_KEY

function getWorkAreaInsets() {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return { top: 0, right: 0, bottom: 0, left: 0 }
  }
  const style = window.getComputedStyle(document.documentElement)
  const read = (name: string) => {
    const parsed = Number.parseFloat(style.getPropertyValue(name))
    return Number.isFinite(parsed) && parsed > 0 ? Math.ceil(parsed) : 0
  }
  return {
    top: read('--desktop-workarea-inset-top'),
    right: read('--desktop-workarea-inset-right'),
    bottom: read('--desktop-workarea-inset-bottom'),
    left: read('--desktop-workarea-inset-left'),
  }
}

function getViewportSize() {
  if (typeof window === 'undefined') return { w: 1280, h: 800 }
  return { w: window.innerWidth, h: window.innerHeight }
}

function clampPosition(pos: PetPosition, vw: number, vh: number): PetPosition {
  const inset = getWorkAreaInsets()
  const minX = inset.left
  const maxX = Math.max(minX, vw - inset.right - ORB_SIZE)
  const minY = VERTICAL_MARGIN + inset.top
  const maxY = Math.max(minY, vh - inset.bottom - ORB_SIZE - VERTICAL_MARGIN)
  const y = Math.min(maxY, Math.max(minY, Math.round(pos.y)))
  if (pos.docked === 'left') return { x: minX, y, docked: 'left' }
  if (pos.docked === 'right') return { x: maxX, y, docked: 'right' }
  return { x: Math.min(maxX, Math.max(minX, Math.round(pos.x))), y, docked: null }
}

function getDefaultPosition(): PetPosition {
  const { w, h } = getViewportSize()
  return clampPosition(
    { x: Math.max(0, w - ORB_SIZE), y: Math.max(VERTICAL_MARGIN, h - ORB_SIZE - 28), docked: 'right' },
    w,
    h,
  )
}

function loadInitialPosition(): PetPosition {
  const { w, h } = getViewportSize()
  const fallback = getDefaultPosition()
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
  const sessionGeneration = useAuthStore(s => JSON.stringify([s.sessionGeneration, s.user?.roleId, s.user?.permissions]))
  const activeUserId = useAuthStore(s => s.user?.id ?? null)

  const hasAssistantPerm = can(PERMISSIONS.ASSISTANT_USE)
  const isAssistantPage = location.pathname === '/assistant' || location.pathname.startsWith('/assistant/')

  const activeSourceKey = useXiaomanPetStore(s => s.activeSourceKey)
  const alertCountId = useId()
  const orderType = useXiaomanPetStore(s => s.orderType)
  const partyId = useXiaomanPetStore(s => s.partyId)
  const inspection = useXiaomanPetStore(s => s.inspection)
  const [selection, setSelection] = useState<{ lines: typeof inspection; indexes: number[] }>()
  const selected = inspection && inspection === selection?.lines ? selection.indexes : []
  const alerts = useXiaomanPetStore(s => s.alerts)
  const dismissedBySource = useXiaomanPetStore(s => s.dismissedBySource)
  const panelOpen = useXiaomanPetStore(s => s.panelOpen)
  const [tasks, setTasks] = useState<ReturnType<typeof starterGoals>>([])
  useEffect(() => {
    if (!panelOpen || !hasAssistantPerm) return
    const controller = new AbortController()
    setTasks([])
    void getAssistantCapabilitiesApi(controller.signal).then(caps => {
      if (!controller.signal.aborted) setTasks(starterGoals(caps))
    }).catch(() => {})
    return () => controller.abort()
  }, [hasAssistantPerm, panelOpen, activeUserId, sessionGeneration, companyId])
  const petEnabled = useXiaomanPetStore(s => s.petEnabled)
  const positionResetSeq = useXiaomanPetStore(s => s.positionResetSeq)
  const setPanelOpen = useXiaomanPetStore(s => s.setPanelOpen)
  const togglePanel = useXiaomanPetStore(s => s.togglePanel)
  const dismissAlert = useXiaomanPetStore(s => s.dismissAlert)
  const dismissAllAlerts = useXiaomanPetStore(s => s.dismissAllAlerts)
  const setPendingSessionId = useXiaomanPetStore(s => s.setPendingSessionId)

  const [pos, setPos] = useState<PetPosition>(loadInitialPosition)
  const [hovering, setHovering] = useState(false)
  const [orbFocused, setOrbFocused] = useState(false)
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
  const suppressNextClickRef = useRef(false)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const orbRef = useRef<HTMLButtonElement | null>(null)
  const inputElRef = useRef<HTMLInputElement | null>(null)
  const scrollAreaRef = useRef<HTMLDivElement | null>(null)
  const pinnedToBottomRef = useRef(true)
  const bottomRef = useRef<HTMLDivElement | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const contextEpochRef = useRef(0)
  const prevAuthKeyRef = useRef(`${sessionGeneration}:${activeUserId ?? ''}`)
  const prevContextKeyRef = useRef(`${sessionGeneration}:${activeUserId ?? ''}:${companyId}`)

  const cancelCurrent = useCallback(() => {
    contextEpochRef.current += 1
    abortRef.current?.abort()
    abortRef.current = null
  }, [])

  useEffect(() => cancelCurrent, [cancelCurrent])

  const clearConversation = useCallback(() => {
    cancelCurrent()
    setBusy(false)
    setSessionId(null)
    setMessages([])
    setProposals([])
    setError(null)
    setInput('')
    setStepStatus(null)
    setStreamText('')
    setStreamTraces([])
  }, [cancelCurrent])

  useEffect(() => {
    const nextAuthKey = `${sessionGeneration}:${activeUserId ?? ''}`
    const nextKey = `${nextAuthKey}:${companyId}`
    if (prevContextKeyRef.current === nextKey) return
    const authChanged = prevAuthKeyRef.current !== nextAuthKey
    prevAuthKeyRef.current = nextAuthKey
    prevContextKeyRef.current = nextKey
    cancelCurrent()
    setBusy(false)
    setStepStatus(null)
    setStreamText('')
    setStreamTraces([])
    setError(null)
    setProposals([])
    setSelection(undefined)
    if (authChanged) {
      setInput('')
      setSessionId(null)
      setMessages([])
    }
  }, [companyId, sessionGeneration, activeUserId, cancelCurrent])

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
    if (!panelOpen || !pinnedToBottomRef.current) return
    const reduceMotion = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    bottomRef.current?.scrollIntoView?.({ behavior: streamText || reduceMotion ? 'instant' : 'smooth', block: 'end' })
  }, [panelOpen, messages.length, streamText, streamTraces.length, proposals.length])

  useEffect(() => {
    if (positionResetSeq <= 0) return
    try {
      window.localStorage.removeItem(STORAGE_KEY)
    } catch {
      // 忽略本地存储写入异常
    }
    setPos(getDefaultPosition())
  }, [positionResetSeq])

  useEffect(() => {
    if (!petEnabled || !hasAssistantPerm || isAssistantPage) return
    const onGlobalKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'j') {
        e.preventDefault()
        togglePanel()
      }
    }
    window.addEventListener('keydown', onGlobalKey)
    return () => window.removeEventListener('keydown', onGlobalKey)
  }, [petEnabled, hasAssistantPerm, isAssistantPage, togglePanel])

  useEffect(() => {
    if (!panelOpen) return
    pinnedToBottomRef.current = true
    requestAnimationFrame(() => inputElRef.current?.focus())
  }, [panelOpen])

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
    window.addEventListener('flowcube-workarea-inset-change', onResize)
    return () => {
      window.removeEventListener('resize', onResize)
      window.removeEventListener('flowcube-workarea-inset-change', onResize)
    }
  }, [])

  useEffect(() => {
    if (!panelOpen) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPanelOpen(false)
        orbRef.current?.focus()
      }
    }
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

  const buildPageContext = () => ({
    route: location.pathname,
    ...(orderType ? { orderType } : {}),
    ...(partyId ? { partyId } : {}),
    ...(inspection && {
      warehouseId: inspection.warehouseId,
      ...(selected.length && { unsavedLines: inspection.lines.filter(row => selected.includes(row.line)) }),
    }),
  })

  const sendMessage = async (rawText?: string) => {
    const text = (rawText ?? input).trim()
    if (!text || busy) return
    const epoch = contextEpochRef.current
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
          onStepStatus: label => { if (contextEpochRef.current === epoch) setStepStatus(label) },
          onTextDelta: delta => {
            if (contextEpochRef.current !== epoch) return
            setStepStatus(null)
            setStreamText(prev => prev + delta)
          },
          onToolStart: t => {
            if (contextEpochRef.current !== epoch) return
            finalTraces = [...finalTraces, t]
            setStreamTraces(finalTraces)
          },
          onToolResult: t => {
            if (contextEpochRef.current !== epoch) return
            finalTraces = finalTraces.map(x => (x.toolCallId === t.toolCallId ? { ...x, ...t } : x))
            setStreamTraces(finalTraces)
          },
          onUiBlock: b => { if (contextEpochRef.current === epoch) finalBlocks = [...finalBlocks, b] },
          onProposalCreated: p => {
            if (contextEpochRef.current !== epoch) return
            setSessionId(p.sessionId)
            upsertProposal(p)
          },
          onProposalUpdated: p => { if (contextEpochRef.current === epoch) upsertProposal(p) },
        },
        ctrl.signal,
      )
      if (contextEpochRef.current !== epoch) return
      if (res.session?.id) setSessionId(res.session.id)
      const returnedProposals = res.proposals?.length ? res.proposals : (res.proposal ? [res.proposal] : [])
      for (const p of returnedProposals) upsertProposal(p)
      if (res.message?.content) {
        setMessages(prev => [...prev, {
          id: String(res.message!.id || `a-${Date.now()}`),
          role: 'assistant',
          content: res.message!.content,
          traces: finalTraces,
          taskState: res.message?.metadata?.taskState,
          uiBlocks: res.uiBlocks?.length ? res.uiBlocks : finalBlocks,
        }])
      }
    } catch (err) {
      if (contextEpochRef.current === epoch && (err as Error)?.name !== 'AbortError') {
        // 只有明确未受理才撤回临时气泡。断线时可能已入库，不替员工重发。
        if (err instanceof Error && 'code' in err &&
            ['SESSION_BUSY', 'MODEL_UNAVAILABLE', 'MODEL_CATALOG_UNAVAILABLE', 'MODEL_NOT_CONFIGURED'].includes(String(err.code))) {
          setMessages(prev => prev.filter(item => item !== userMsg))
          if (rawText === undefined) setInput(current => current || input)
        }
        setError(err instanceof Error ? err.message : '发送失败，请重试')
      }
    } finally {
      if (contextEpochRef.current === epoch) {
        setBusy(false)
        setStepStatus(null)
        setStreamText('')
        setStreamTraces([])
      }
      if (abortRef.current === ctrl) abortRef.current = null
    }
  }

  const applyContinuation = useCallback((continued?: AgentTurnResult | null) => {
    if (!continued) return
    for (const p of continued.proposals ?? (continued.proposal ? [continued.proposal] : [])) upsertProposal(p)
    const message = continued.message
    if (message?.content) {
      setMessages(prev => [...prev, {
        id: String(message.id || `a-${Date.now()}`), role: 'assistant', content: message.content, uiBlocks: continued.uiBlocks,
        taskState: message.metadata?.taskState,
      }])
    }
  }, [upsertProposal])

  const refreshAfterInterruption = useCallback(async (sid: string, epoch: number, err: unknown) => {
    if (contextEpochRef.current !== epoch) return
    const reason = (err as Error)?.name === 'AbortError' ? '已停止接收回复' : (err instanceof Error ? err.message : '连接中断')
    setError(`${reason}。请核对卡片状态，已提交的操作不会撤回，不要重复提交。`)
    invalidateXiaomanErpQueries()
    try {
      const detail = await getAssistantSessionDetailApi(sid)
      if (contextEpochRef.current === epoch && detail.session.id === sid) setProposals(detail.proposals || [])
    } catch {
      if (contextEpochRef.current === epoch) setError('暂时无法刷新状态。请在完整工作区核对原单，不要重复提交。')
    }
  }, [])

  const callbacksForAction = useCallback((epoch: number) => ({
    onProposalCreated: (p: AgentProposal) => { if (contextEpochRef.current === epoch) upsertProposal(p) },
    onProposalUpdated: (p: AgentProposal) => { if (contextEpochRef.current === epoch) upsertProposal(p) },
    onTextDelta: (delta: string) => { if (contextEpochRef.current === epoch) setStreamText(prev => prev + delta) },
  }), [upsertProposal])

  const handleProposalAction = useCallback(async (action: 'approve' | 'reject' | 'recover', prop: AgentProposal) => {
    if (busy || (prop.redacted && action !== 'reject')) return
    const epoch = ++contextEpochRef.current
    const ctrl = new AbortController()
    abortRef.current = ctrl
    setError(null)
    setBusy(true)
    setStepStatus(action === 'approve' ? '正在执行并核验…' : (action === 'recover' ? '正在核对原结果…' : '正在取消…'))
    setStreamText('')
    try {
      const callbacks = callbacksForAction(epoch)
      const res = action === 'recover'
        ? await recoverProposalApi(prop.id, ctrl.signal)
        : action === 'approve'
          ? await streamApproveProposal(prop.id, { revision: prop.revision, resume: true }, callbacks, ctrl.signal)
          : await streamRejectProposal(prop.id, { resume: true, revision: prop.revision }, callbacks, ctrl.signal)
      if (contextEpochRef.current !== epoch) return
      if (res.proposal) upsertProposal(res.proposal)
      invalidateXiaomanErpQueries()
      applyContinuation(res.continued)
    } catch (err) {
      await refreshAfterInterruption(prop.sessionId, epoch, err)
    } finally {
      if (contextEpochRef.current === epoch) {
        setBusy(false)
        setStepStatus(null)
        setStreamText('')
      }
      if (abortRef.current === ctrl) abortRef.current = null
    }
  }, [busy, upsertProposal, applyContinuation, callbacksForAction, refreshAfterInterruption])

  const pending = useMemo(() => proposals.filter(canBatchApprove), [proposals])
  const handleBatchApprove = useCallback(async () => {
    if (pending.length < 2 || busy) return
    const epoch = ++contextEpochRef.current
    const ctrl = new AbortController()
    abortRef.current = ctrl
    setError(null)
    setBusy(true)
    setStepStatus(`正在依次确认 ${pending.length} 项操作…`)
    setStreamText('')
    try {
      const res = await streamBatchApproveProposals(
        batchApprovalItems(pending),
        callbacksForAction(epoch),
        ctrl.signal,
      )
      if (contextEpochRef.current !== epoch) return
      for (const item of res?.results || []) {
        if (item?.proposal) upsertProposal(item.proposal)
      }
      invalidateXiaomanErpQueries()
      applyContinuation(res?.continued)
    } catch (err) {
      await refreshAfterInterruption(pending[0].sessionId, epoch, err)
    } finally {
      if (contextEpochRef.current === epoch) {
        setBusy(false)
        setStepStatus(null)
        setStreamText('')
      }
      if (abortRef.current === ctrl) abortRef.current = null
    }
  }, [busy, pending, upsertProposal, applyContinuation, callbacksForAction, refreshAfterInterruption])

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
    if (!state.moved) return
    suppressNextClickRef.current = true
    const { w, h } = getViewportSize()
    let docked: DockedSide = null
    if (pos.x <= EDGE_SNAP_PX) docked = 'left'
    else if (pos.x >= w - ORB_SIZE - EDGE_SNAP_PX) docked = 'right'
    const snapped = clampPosition({ x: pos.x, y: pos.y, docked }, w, h)
    setPos(snapped)
    try { window.localStorage.setItem(STORAGE_KEY, JSON.stringify(snapped)) } catch { /* ignore */ }
  }

  const handleOrbClick = () => {
    if (suppressNextClickRef.current) {
      suppressNextClickRef.current = false
      return
    }
    togglePanel()
  }

  if (!petEnabled || !hasAssistantPerm || isAssistantPage) return null

  const { w: vw, h: vh } = getViewportSize()
  const halfHidden = !panelOpen && !hovering && !orbFocused && !dragging && visibleAlerts.length === 0
  const orbTranslateX = halfHidden
    ? (pos.docked === 'right' ? 22 : pos.docked === 'left' ? -22 : 0)
    : 0

  const inset = getWorkAreaInsets()
  const usableW = Math.max(320, vw - inset.left - inset.right)
  const usableH = Math.max(320, vh - inset.top - inset.bottom)
  const panelWidth = Math.min(410, usableW - 24)
  const panelHeight = Math.min(540, usableH - 32)
  const panelLeft = pos.x + ORB_SIZE / 2 > inset.left + usableW / 2
    ? Math.max(inset.left + 12, pos.x - panelWidth - 10)
    : Math.min(vw - inset.right - panelWidth - 12, pos.x + ORB_SIZE + 10)
  const panelTop = Math.min(vh - inset.bottom - panelHeight - 16, Math.max(inset.top + 16, pos.y - panelHeight + ORB_SIZE))

  const currentPageLabel = resolveRouteTitle(location.pathname) || location.pathname

  return createPortal(
    <>
      <span id={alertCountId} role="status" className="sr-only">
        {visibleAlerts.length > 0 ? `有 ${visibleAlerts.length} 条做单提醒` : ''}
      </span>
      <button
        ref={orbRef}
        type="button"
        title="唤出小满（Ctrl/⌘+J）"
        aria-label={panelOpen ? '收起小满随行助手' : '唤出小满随行助手'}
        aria-describedby={visibleAlerts.length > 0 ? alertCountId : undefined}
        aria-expanded={panelOpen}
        onClick={handleOrbClick}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onMouseEnter={() => setHovering(true)}
        onMouseLeave={() => setHovering(false)}
        onFocus={() => setOrbFocused(true)}
        onBlur={() => setOrbFocused(false)}
        style={{
          position: 'fixed',
          left: pos.x,
          top: pos.y,
          width: ORB_SIZE,
          height: ORB_SIZE,
          transform: `translateX(${orbTranslateX}px)`,
          zIndex: 45,
        }}
        className="rounded-full shadow-lg bg-card border border-border flex items-center justify-center transition-transform duration-200 motion-reduce:transition-none cursor-grab active:cursor-grabbing focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
      >
        <img src={xiaomanLogo} alt="" aria-hidden="true" className="w-9 h-9 rounded-full pointer-events-none select-none" />
        {visibleAlerts.length > 0 && (
          <span className="absolute -top-1 -right-1 min-w-[18px] h-[18px] px-1 rounded-full bg-warning text-warning-foreground text-xs font-bold tabular-nums flex items-center justify-center shadow">
            {visibleAlerts.length}
          </span>
        )}
      </button>

      {panelOpen && (
        <div
          ref={panelRef}
          role="dialog"
          aria-label="小满随行伙伴"
          style={{ position: 'fixed', left: panelLeft, top: panelTop, width: panelWidth, height: panelHeight, zIndex: 46 }}
          className="rounded-2xl bg-popover text-popover-foreground border border-border shadow-2xl flex flex-col overflow-hidden"
        >
          <div className="px-3.5 py-2.5 bg-primary text-primary-foreground flex items-center justify-between gap-2 shrink-0">
            <div className="flex items-center gap-2 min-w-0">
              <img src={xiaomanLogo} alt="" aria-hidden="true" className="w-6 h-6 rounded-full ring-1 ring-primary-foreground/25" />
              <div className="min-w-0">
                <div className="text-xs font-semibold leading-tight">小满 · 随行伙伴</div>
                <div className="text-xs opacity-90 break-words">当前页：{currentPageLabel}</div>
              </div>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                title="清空当前对话"
                aria-label="清空当前对话"
                onClick={clearConversation}
                className="p-1.5 rounded-md hover:bg-primary-foreground/15 text-primary-foreground/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-foreground"
              >
                <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
              <button
                type="button"
                title="在完整工作区继续此对话"
                aria-label="在完整工作区继续此对话"
                onClick={openFullWorkspace}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-primary-foreground/15 hover:bg-primary-foreground/25 text-xs font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-foreground"
              >
                <span>完整页</span>
                <ExternalLink className="w-3 h-3" aria-hidden="true" />
              </button>
              <button
                type="button"
                aria-label="关闭小满随行窗口"
                onClick={() => { setPanelOpen(false); orbRef.current?.focus() }}
                className="p-1.5 rounded-md hover:bg-primary-foreground/15 text-primary-foreground/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-foreground"
              >
                <X className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            </div>
          </div>

          {visibleAlerts.length > 0 && (
            <div className="p-2.5 bg-warning/10 border-b border-warning/25 space-y-1.5 max-h-40 overflow-y-auto shrink-0">
              <div className="flex items-center justify-between text-xs font-semibold text-warning-ink">
                <span>做单习惯巡检提醒（{visibleAlerts.length}）</span>
                <button type="button" onClick={dismissAllAlerts} className="text-warning-ink hover:underline font-normal focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded px-1">全部忽略</button>
              </div>
              {visibleAlerts.map(a => (
                <div key={petAlertKey(a)} className="flex items-start justify-between gap-2 bg-card/90 rounded-lg px-2 py-1.5 text-xs border border-warning/25">
                  <div className="flex items-start gap-1.5 min-w-0">
                    {a.severity === 'warning'
                      ? <AlertTriangle className="w-3.5 h-3.5 text-warning-ink shrink-0 mt-0.5" aria-hidden="true" />
                      : <Info className="w-3.5 h-3.5 text-info-ink shrink-0 mt-0.5" aria-hidden="true" />}
                    <div className="min-w-0">
                      <div className="font-medium text-foreground">{a.title}</div>
                      <div className="text-muted-foreground">{a.detail}</div>
                    </div>
                  </div>
                  <button type="button" aria-label={`忽略提醒：${a.title}`} onClick={() => dismissAlert(a)} className="flex h-6 w-6 items-center justify-center text-muted-foreground hover:text-foreground shrink-0 rounded hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                    <X className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                </div>
              ))}
            </div>
          )}

          <div
            ref={scrollAreaRef}
            onScroll={() => {
              const el = scrollAreaRef.current
              if (!el) return
              pinnedToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48
            }}
            className="flex-1 overflow-y-auto p-3 space-y-2.5 bg-background/60"
          >
            {messages.length === 0 && !busy && (
              <div className="text-center py-6 space-y-2">
                <p className="text-xs text-muted-foreground">我会结合你当前打开的页面帮你查证或准备业务单据。</p>
                <div className="flex flex-wrap justify-center gap-1.5 pt-1">
                  {['看看今天有哪些待办和异常', ...tasks.slice(0, 2).map(t => t.prompt)].map(q => (
                    <button
                      key={q}
                      type="button"
                      onClick={() => void sendMessage(q)}
                      className="px-2.5 py-1 rounded-lg border border-border bg-card hover:bg-accent text-xs text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {q}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {messages.map(m => (
              <div key={m.id} className={`flex items-start gap-1.5 ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}>
                {m.role === 'user' ? (
                  <>
                    <div className="max-w-[80%] rounded-2xl rounded-tr-sm bg-primary px-3 py-1.5 text-[13px] leading-relaxed text-primary-foreground whitespace-pre-wrap break-words shadow-xs">
                      {m.content}
                    </div>
                    <UserAvatar size="xs" rounded="full" className="mt-0.5 ring-1 ring-border" />
                  </>
                ) : (
                  <>
                    <img
                      src={xiaomanLogo}
                      alt=""
                      aria-hidden="true"
                      className="mt-0.5 size-6 shrink-0 rounded-full bg-card ring-1 ring-border"
                    />
                    <div className="min-w-0 max-w-[86%] rounded-2xl rounded-tl-sm bg-card border border-border px-3 py-2 text-[13px] shadow-xs [&_.xiaoman-markdown_p]:text-[13px] [&_.xiaoman-markdown_li]:text-[13px]">
                      <TaskProgress state={m.taskState} proposals={proposals} traces={m.traces} />
                      <MessageText text={m.content} onNavigate={openRoute} />
                      <AgentBlocks blocks={m.uiBlocks} onNavigate={openRoute}
                        onDraft={busy || input || selected.length ? undefined : text => {
                          setInput(text)
                          inputElRef.current?.focus()
                        }} />
                    </div>
                  </>
                )}
              </div>
            ))}

            {proposals.map(p => (
              <ApprovalCard
                key={p.id}
                proposal={p}
                original={proposals.find(o => o.id === p.preview?.replacementFor?.id)}
                busy={busy}
                compact
                onApprove={prop => void handleProposalAction('approve', prop)}
                onReject={prop => void handleProposalAction('reject', prop)}
                onRecover={prop => void handleProposalAction('recover', prop)}
                onNavigate={openRoute}
              />
            ))}

            {pending.length >= 2 && <BatchApproval cards={pending} busy={busy} submit={() => void handleBatchApprove()} />}

            {busy && (
              <div className="flex items-start justify-start gap-1.5">
                <img
                  src={xiaomanLogo}
                  alt=""
                  aria-hidden="true"
                  className="mt-0.5 size-6 shrink-0 rounded-full bg-card ring-1 ring-border"
                />
                <div className="min-w-0 flex-1 max-w-[86%] rounded-2xl rounded-tl-sm bg-card border border-primary/35 px-3 py-2 text-[13px] shadow-xs [&_.xiaoman-markdown_p]:text-[13px] [&_.xiaoman-markdown_li]:text-[13px]">
                  <ToolTracePanel traces={streamTraces} stepStatus={stepStatus} defaultOpen />
                  {streamText && <MessageText text={streamText} onNavigate={openRoute} />}
                </div>
              </div>
            )}

            {error && (
              <div role="alert" className="rounded-lg bg-destructive/10 border border-destructive/25 px-2.5 py-1.5 text-xs text-destructive-ink">{error}</div>
            )}
            <div ref={bottomRef} />
          </div>

          {inspection && <div className="px-3 pt-2 pb-1 text-xs text-muted-foreground space-y-1 border-t border-border max-h-40 overflow-auto shrink-0">
            <div role="status" className="flex flex-wrap gap-1">
              <span>{orderType === 'sale' ? '销售单' : '采购单'} · {inspection.warehouseId ? '仓库 #' + inspection.warehouseId : '未指定仓库'} · </span>
              {inspection.status === 'failed' ? <button type="button" className="text-warning-ink underline" onClick={inspection.retry}>巡检未完成，重试</button>
                : inspection.status === 'limited' ? '仅部分检查 · 无法读取往来档案' : inspection.status === 'checking' ? '正在巡检…' : alerts.length ? '已检查 · ' + alerts.length + ' 条提醒' : '已检查 · 暂无提醒'}
            </div>
            {!!inspection.lines.length && <details>
              <summary className="cursor-pointer text-foreground">引用未保存明细 · 已选 {selected.length}/{inspection.lines.length} 行</summary>
              <p className="my-1">仅引用勾选行的商品、数量、单位和仓库，最多 30 行。编辑后需重选。</p>
              {inspection.lines.map(row => <label className="flex gap-2 py-1" key={row.line}>
                <input type="checkbox" disabled={busy || (!selected.includes(row.line) && selected.length >= 30)}
                  checked={selected.includes(row.line)} onChange={e => setSelection({ lines: inspection, indexes: e.target.checked
                    ? [...selected, row.line] : selected.filter(id => id !== row.line) })}/>
                {row.line}. {row.productName || '#' + row.productId} · {row.quantity ?? '—'} {row.unit} {row.warehouseId && '仓库 #' + row.warehouseId}
              </label>)}
            </details>}
          </div>}
          <div className="p-2.5 border-t border-border bg-card flex items-center gap-1.5 shrink-0">
            <input
              ref={inputElRef}
              type="text"
              value={input}
              onChange={e => setInput(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                  e.preventDefault()
                  pinnedToBottomRef.current = true
                  void sendMessage()
                }
              }}
              placeholder="直接说你想查或办的事…"
              aria-label="向小满输入消息"
              className="flex-1 px-2.5 py-1.5 rounded-lg border border-input bg-background text-foreground placeholder:text-muted-foreground text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
            {busy ? (
              <button
                type="button"
                aria-label="停止生成"
                onClick={() => abortRef.current?.abort()}
                className="p-2 rounded-lg bg-destructive text-destructive-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Square className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
              </button>
            ) : (
              <button
                type="button"
                aria-label="发送消息"
                disabled={!input.trim()}
                onClick={() => { pinnedToBottomRef.current = true; void sendMessage() }}
                className="p-2 rounded-lg bg-primary text-primary-foreground disabled:bg-muted disabled:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <ArrowUp className="w-3.5 h-3.5" aria-hidden="true" />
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
