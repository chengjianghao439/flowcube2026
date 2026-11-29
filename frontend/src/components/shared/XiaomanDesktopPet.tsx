import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useLocation, useNavigate } from 'react-router-dom'
import {
  AlertTriangle,
  ArrowUp,
  ExternalLink,
  Info,
  Loader2,
  RotateCcw,
  Square,
  X,
} from 'lucide-react'
import { streamAssistantChat } from '@/api/assistant'
import MessageText from '@/components/agent/MessageText'
import type { AssistantResponse, AssistantTask } from '@/components/agent/types'
import xiaomanLogo from '@/assets/brand/xiaoman-logo.svg'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { useWorkspaceStore } from '@/store/workspaceStore'
import { buildWorkspaceTabRegistrationFromPath } from '@/router/workspaceRouteMeta'
import { petAlertKey, useXiaomanPetStore } from '@/store/xiaomanPetStore'

interface PetChatMessage {
  id: number
  role: 'user' | 'assistant'
  text: string
  task?: AssistantTask | null
  preview?: AssistantTask['preview'] | null
  candidateKey?: string
  candidates?: { id: number | string; title: string; subtitle?: string }[]
}

type DockedSide = 'left' | 'right' | null

interface PetPosition {
  x: number
  y: number
  docked: DockedSide
}

const ORB_SIZE = 46
const EDGE_SNAP_PX = 40
const VERTICAL_MARGIN = 12
const DRAG_THRESHOLD_PX = 5
const STORAGE_KEY = 'xiaoman_pet_pos_v1'

const QUICK_PROMPTS: { label: string; text: string; autoSend: boolean }[] = [
  { label: '看看今天有哪些待办', text: '看看今天有哪些待办', autoSend: true },
  { label: '哪些商品需要补货', text: '哪些商品需要补货', autoSend: true },
  { label: '查商品库存', text: '查库存：', autoSend: false },
  { label: '查客户常买与习惯', text: '查客户习惯：', autoSend: false },
]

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
  return {
    x: Math.min(maxX, Math.max(0, Math.round(pos.x))),
    y,
    docked: null,
  }
}

function loadInitialPosition(): PetPosition {
  const { w, h } = getViewportSize()
  const fallback: PetPosition = {
    x: Math.max(0, w - ORB_SIZE),
    y: Math.max(VERTICAL_MARGIN, h - ORB_SIZE - 28),
    docked: 'right',
  }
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

function persistPosition(pos: PetPosition) {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(pos))
  } catch {
    // 忽略本地存储受限场景
  }
}

/**
 * 全局小满桌面伴侣（可拖动桌宠式悬浮圆球）：
 * 1. 收起时以纯小满圆形标志存在（无文字），拖到屏幕左/右边缘时自动半隐吸附，悬停自动滑出；
 * 2. 任意位置点击即可原地唤出小满快捷对话浮窗，点击浮窗外或按 Esc 自动收起；
 * 3. 在人工做销售单/采购单时，如有习惯或异常发现，自动弹出浮窗展示提醒。
 */
export function XiaomanDesktopPet() {
  const { can } = usePermission()
  const location = useLocation()
  const navigate = useNavigate()
  const hasAssistantPerm = can(PERMISSIONS.ASSISTANT_USE)
  const isAssistantPage = location.pathname === '/assistant' || location.pathname.startsWith('/assistant/')

  const activeSourceKey = useXiaomanPetStore(s => s.activeSourceKey)
  const alerts = useXiaomanPetStore(s => s.alerts)
  const dismissedBySource = useXiaomanPetStore(s => s.dismissedBySource)
  const panelOpen = useXiaomanPetStore(s => s.panelOpen)
  const setPanelOpen = useXiaomanPetStore(s => s.setPanelOpen)
  const togglePanel = useXiaomanPetStore(s => s.togglePanel)
  const dismissAlert = useXiaomanPetStore(s => s.dismissAlert)
  const dismissAllAlerts = useXiaomanPetStore(s => s.dismissAllAlerts)

  const [messages, setMessages] = useState<PetChatMessage[]>([])
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [progressLabel, setProgressLabel] = useState('')
  const [conversationId, setConversationId] = useState<string | undefined>(undefined)
  const [activeTaskId, setActiveTaskId] = useState<string | undefined>(undefined)

  const [viewport, setViewport] = useState(getViewportSize)
  const [pos, setPos] = useState<PetPosition>(loadInitialPosition)
  const [isDragging, setIsDragging] = useState(false)

  const msgIdRef = useRef(1)
  const rootRef = useRef<HTMLDivElement>(null)
  const listEndRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const abortRef = useRef<AbortController | null>(null)
  const posRef = useRef(pos)
  posRef.current = pos

  const dragRef = useRef<{
    pointerId: number
    startClientX: number
    startClientY: number
    originX: number
    originY: number
    moved: boolean
  } | null>(null)
  const suppressClickRef = useRef(false)

  const visibleAlerts = useMemo(() => {
    if (!activeSourceKey || !alerts.length) return []
    const dismissed = new Set(dismissedBySource[activeSourceKey] || [])
    return alerts.filter(a => !dismissed.has(petAlertKey(a)))
  }, [activeSourceKey, alerts, dismissedBySource])

  const warningCount = visibleAlerts.filter(a => a.severity === 'warning').length
  const infoCount = visibleAlerts.length - warningCount
  const hasWarning = warningCount > 0

  useEffect(() => {
    function handleResize() {
      const nextVp = getViewportSize()
      setViewport(nextVp)
      setPos(prev => clampPosition(prev, nextVp.w, nextVp.h))
    }
    window.addEventListener('resize', handleResize)
    return () => window.removeEventListener('resize', handleResize)
  }, [])

  useEffect(() => {
    if (panelOpen) {
      listEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
    }
  }, [messages, progressLabel, panelOpen])

  useEffect(() => {
    if (!panelOpen) return
    function handleOutsidePointerDown(e: PointerEvent) {
      const target = e.target as Node | null
      if (rootRef.current && target && rootRef.current.contains(target)) return
      setPanelOpen(false)
    }
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') setPanelOpen(false)
    }
    document.addEventListener('pointerdown', handleOutsidePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('pointerdown', handleOutsidePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [panelOpen, setPanelOpen])

  useEffect(() => () => {
    abortRef.current?.abort()
  }, [])

  const handleOrbPointerDown = useCallback((e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return
    const rect = e.currentTarget.getBoundingClientRect()
    dragRef.current = {
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      originX: rect.left,
      originY: rect.top,
      moved: false,
    }
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      // 某些自动化或模拟事件不支持 pointerCapture
    }
  }, [])

  const handleOrbPointerMove = useCallback((e: React.PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== e.pointerId) return
    const dx = e.clientX - drag.startClientX
    const dy = e.clientY - drag.startClientY
    if (!drag.moved) {
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return
      drag.moved = true
      setIsDragging(true)
    }
    const { w, h } = getViewportSize()
    const next = clampPosition(
      { x: drag.originX + dx, y: drag.originY + dy, docked: null },
      w,
      h,
    )
    posRef.current = next
    setPos(next)
  }, [])

  const finishDrag = useCallback((e: React.PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== e.pointerId) return
    dragRef.current = null
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId)
      }
    } catch {
      // 忽略
    }
    if (!drag.moved) return
    suppressClickRef.current = true
    setIsDragging(false)

    const { w, h } = getViewportSize()
    const cur = posRef.current
    let snapped: PetPosition
    if (cur.x <= EDGE_SNAP_PX) {
      snapped = clampPosition({ x: 0, y: cur.y, docked: 'left' }, w, h)
    } else if (cur.x + ORB_SIZE >= w - EDGE_SNAP_PX) {
      snapped = clampPosition({ x: w - ORB_SIZE, y: cur.y, docked: 'right' }, w, h)
    } else {
      snapped = clampPosition({ x: cur.x, y: cur.y, docked: null }, w, h)
    }
    posRef.current = snapped
    setPos(snapped)
    persistPosition(snapped)
  }, [])

  const handleOrbClick = useCallback(() => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false
      return
    }
    togglePanel()
  }, [togglePanel])

  if (!hasAssistantPerm || isAssistantPage || typeof document === 'undefined') {
    return null
  }

  function openFullAssistantPage(targetTaskId?: string) {
    setPanelOpen(false)
    const idToOpen = (typeof targetTaskId === 'string' && targetTaskId) ? targetTaskId : (activeTaskId ?? null)
    if (idToOpen) useXiaomanPetStore.getState().setPendingTaskId(idToOpen)
    const reg = buildWorkspaceTabRegistrationFromPath('/assistant')
    useWorkspaceStore.getState().addTab({ ...reg, title: '小满' })
    navigate('/assistant')
  }

  function stopCurrentRequest() {
    abortRef.current?.abort()
    abortRef.current = null
    setBusy(false)
    setProgressLabel('')
  }

  function resetConversation() {
    abortRef.current?.abort()
    abortRef.current = null
    setMessages([])
    setConversationId(undefined)
    setActiveTaskId(undefined)
    setProgressLabel('')
    setBusy(false)
  }

  async function sendText(rawText: string, choiceId?: number | string, candidateKey?: string) {
    const trimmed = rawText.trim()
    if ((!trimmed && choiceId == null) || busy) return

    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller

    const userText = trimmed || '选择候选项'
    const historyPayload = messages.slice(-6).map(m => ({ role: m.role, text: m.text }))
    setMessages(prev => [...prev, { id: msgIdRef.current++, role: 'user', text: userText }])
    if (choiceId == null) setInput('')
    setBusy(true)
    setProgressLabel('小满思考中…')

    try {
      const data = await streamAssistantChat<AssistantResponse>(
        {
          message: userText,
          ...(conversationId ? { conversationId } : {}),
          ...(activeTaskId ? { taskId: activeTaskId } : {}),
          ...(choiceId != null ? { choiceId } : {}),
          ...(candidateKey ? { candidateKey } : {}),
          history: historyPayload,
        },
        label => setProgressLabel(label),
        controller.signal,
      )
      if (controller.signal.aborted) return
      if (data.conversationId) setConversationId(data.conversationId)
      if (data.task?.id) setActiveTaskId(data.task.id)
      else if (data.detachTask) setActiveTaskId(undefined)
      const replyText = data.reply || data.task?.reply || '已处理完成。'
      setMessages(prev => [
        ...prev,
        {
          id: msgIdRef.current++,
          role: 'assistant',
          text: replyText,
          task: data.task ?? null,
          preview: data.preview ?? data.task?.preview ?? null,
          candidateKey: data.task?.candidateKey,
          candidates: data.candidates ?? data.task?.candidates,
        },
      ])
    } catch (err) {
      if (controller.signal.aborted) return
      if (choiceId == null && trimmed) setInput(trimmed)
      const errMsg = err instanceof Error ? err.message : '暂时无法联系小满，请稍后再试。'
      setMessages(prev => [
        ...prev,
        { id: msgIdRef.current++, role: 'assistant', text: errMsg },
      ])
    } finally {
      if (!controller.signal.aborted) {
        setBusy(false)
        setProgressLabel('')
      }
    }
  }

  // 根据圆球当前坐标智能计算浮窗位置，确保贴左右边缘或任意位置都不裁切
  const popoverWidth = Math.min(376, Math.max(280, viewport.w - 24))
  const isOrbOnRightHalf = pos.x + ORB_SIZE / 2 >= viewport.w / 2
  const popoverLeft = isOrbOnRightHalf
    ? Math.max(12, Math.min(viewport.w - popoverWidth - 12, pos.x + ORB_SIZE - popoverWidth - (pos.docked === 'right' ? 12 : 0)))
    : Math.max(12, Math.min(viewport.w - popoverWidth - 12, pos.x + (pos.docked === 'left' ? 12 : 0)))
  const openAbove = pos.y + ORB_SIZE / 2 >= viewport.h * 0.45
  const popoverStyle: React.CSSProperties = openAbove
    ? {
        left: popoverLeft,
        bottom: Math.max(12, viewport.h - pos.y + 10),
        width: popoverWidth,
        maxHeight: Math.max(220, Math.min(540, pos.y - 22)),
      }
    : {
        left: popoverLeft,
        top: Math.max(12, pos.y + ORB_SIZE + 10),
        width: popoverWidth,
        maxHeight: Math.max(220, Math.min(540, viewport.h - pos.y - ORB_SIZE - 22)),
      }

  // 贴边自动半隐样式：仅当停靠在左右边缘且未展开、未拖动时生效；
  // 留出内侧唤醒热区并在悬停时向内滑出 14px，避免与浏览器/桌面窗口边缘拉伸鼠标区冲突。
  const edgeHideClass = isDragging
    ? 'translate-x-0 opacity-100 scale-105 cursor-grabbing shadow-[0_12px_28px_-6px_rgba(42,103,195,0.42)]'
    : panelOpen
      ? pos.docked === 'right'
        ? '-translate-x-3.5 opacity-100 border-blue-300 shadow-[0_8px_22px_-4px_rgba(42,103,195,0.36)]'
        : pos.docked === 'left'
          ? 'translate-x-3.5 opacity-100 border-blue-300 shadow-[0_8px_22px_-4px_rgba(42,103,195,0.36)]'
          : 'translate-x-0 opacity-100 border-blue-300 shadow-[0_8px_22px_-4px_rgba(42,103,195,0.36)]'
      : pos.docked === 'right'
        ? `translate-x-[30%] before:content-[''] before:absolute before:-inset-y-1.5 before:-left-3 before:-right-4 ${visibleAlerts.length > 0 ? 'opacity-95 border-blue-200/90' : 'opacity-75 border-slate-200/90'} hover:-translate-x-3.5 hover:opacity-100 hover:border-blue-300 focus-visible:-translate-x-3.5 focus-visible:opacity-100 shadow-[0_6px_18px_-4px_rgba(15,23,42,0.20)] hover:shadow-[0_10px_24px_-4px_rgba(42,103,195,0.36)]`
        : pos.docked === 'left'
          ? `-translate-x-[30%] before:content-[''] before:absolute before:-inset-y-1.5 before:-left-4 before:-right-3 ${visibleAlerts.length > 0 ? 'opacity-95 border-blue-200/90' : 'opacity-75 border-slate-200/90'} hover:translate-x-3.5 hover:opacity-100 hover:border-blue-300 focus-visible:translate-x-3.5 focus-visible:opacity-100 shadow-[0_6px_18px_-4px_rgba(15,23,42,0.20)] hover:shadow-[0_10px_24px_-4px_rgba(42,103,195,0.36)]`
          : `translate-x-0 opacity-95 ${visibleAlerts.length > 0 ? 'border-blue-200/90' : 'border-slate-200/90'} hover:opacity-100 hover:border-blue-300 shadow-[0_6px_20px_-4px_rgba(42,103,195,0.26)] hover:shadow-[0_10px_24px_-4px_rgba(42,103,195,0.36)]`

  return createPortal(
    <div
      ref={rootRef}
      className="pointer-events-none fixed inset-0 z-40 overflow-hidden"
      data-testid="xiaoman-desktop-pet-root"
    >
      {/* 弹出浮窗：做单提醒 + 快捷对话 */}
      {panelOpen && (
        <section
          style={popoverStyle}
          className="pointer-events-auto fixed flex flex-col overflow-hidden rounded-[14px] border border-slate-200/95 bg-white shadow-[0_18px_46px_-12px_rgba(15,23,42,0.24),0_4px_14px_-2px_rgba(42,103,195,0.14)]"
          role="dialog"
          aria-label="小满快捷助手"
          data-testid="order-xiaoman-bubble"
        >
          {/* 顶栏 */}
          <div className={`flex shrink-0 items-center justify-between gap-2 border-b px-3.5 py-2.5 ${
            hasWarning
              ? 'border-amber-200/70 bg-gradient-to-r from-amber-50/90 via-amber-50/40 to-white'
              : 'border-slate-200/80 bg-gradient-to-r from-blue-50/80 via-slate-50/40 to-white'
          }`}>
            <div className="flex min-w-0 items-center gap-2">
              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[7px] border border-blue-200/80 bg-white p-0.5 shadow-sm">
                <img src={xiaomanLogo} alt="" aria-hidden="true" className="h-4 w-4 object-contain" />
              </span>
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="text-[13px] font-semibold text-slate-900">小满</span>
                {warningCount > 0 && (
                  <span className="inline-flex items-center rounded-[5px] bg-amber-100 px-1.5 py-0.5 text-[10.5px] font-medium leading-3 text-amber-900">
                    {warningCount} 项需核对
                  </span>
                )}
                {infoCount > 0 && (
                  <span className="inline-flex items-center rounded-[5px] bg-blue-100/90 px-1.5 py-0.5 text-[10.5px] font-medium leading-3 text-blue-800">
                    {infoCount} 条习惯
                  </span>
                )}
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-0.5">
              {messages.length > 0 && (
                <button
                  type="button"
                  className="rounded-[6px] p-1 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700"
                  title="清空快捷对话"
                  aria-label="清空快捷对话"
                  onClick={resetConversation}
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                </button>
              )}
              <button
                type="button"
                className="inline-flex items-center gap-1 rounded-[6px] px-1.5 py-1 text-[11px] font-medium text-slate-500 transition-colors hover:bg-slate-100 hover:text-blue-600"
                title="进入小满完整工作台"
                onClick={() => openFullAssistantPage()}
              >
                <span>完整页</span>
                <ExternalLink className="h-3 w-3" />
              </button>
            </div>
          </div>

          {/* 区域 1：当前做单实时提醒（仅有发现时展示） */}
          {visibleAlerts.length > 0 && (
            <div
              className="shrink-0 border-b border-slate-200/80 bg-slate-50/70 px-3 py-2"
              data-testid="order-xiaoman-guard"
            >
              <div className="mb-1.5 flex items-center justify-between text-[11px]">
                <span className="font-medium text-slate-600">当前做单提醒（仅供参考，不阻断保存）</span>
                <button
                  type="button"
                  className="rounded-[5px] px-1 py-0.5 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700"
                  onClick={dismissAllAlerts}
                >
                  全部忽略
                </button>
              </div>
              <ul className="max-h-40 space-y-1.5 overflow-y-auto text-xs">
                {visibleAlerts.map(alert => {
                  const key = petAlertKey(alert)
                  const isWarn = alert.severity === 'warning'
                  return (
                    <li
                      key={key}
                      className={`group flex items-start justify-between gap-2 rounded-[8px] border px-2.5 py-1.5 ${
                        isWarn
                          ? 'border-amber-200/90 bg-amber-50/70 text-slate-800'
                          : 'border-blue-100 bg-white text-slate-700'
                      }`}
                    >
                      <div className="flex min-w-0 items-start gap-1.5 leading-[1.45]">
                        {isWarn
                          ? <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600" aria-hidden="true" />
                          : <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-blue-600" aria-hidden="true" />}
                        <div className="min-w-0">
                          <span className="font-semibold text-slate-900">{alert.title}</span>
                          <span className="text-slate-600">：{alert.detail}</span>
                        </div>
                      </div>
                      <button
                        type="button"
                        className="shrink-0 rounded-[6px] p-0.5 text-slate-400 hover:bg-white hover:text-slate-700"
                        title="忽略此条"
                        aria-label={`忽略提醒：${alert.title}`}
                        onClick={() => dismissAlert(alert)}
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </li>
                  )
                })}
              </ul>
            </div>
          )}

          {/* 区域 2：快捷对话消息流 */}
          <div className="min-h-[140px] flex-1 space-y-2.5 overflow-y-auto px-3 py-3 text-xs">
            {messages.length === 0 ? (
              <div className="space-y-2.5 py-1">
                <p className="text-[12px] leading-5 text-slate-500">
                  做单或看报表时，不用切页面，直接在这里问小满查库存、看客户/供应商习惯或记住新习惯：
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {QUICK_PROMPTS.map(prompt => (
                    <button
                      key={prompt.label}
                      type="button"
                      className="rounded-[8px] border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11.5px] text-slate-600 transition-colors hover:border-blue-300 hover:bg-blue-50/70 hover:text-blue-700"
                      onClick={() => {
                        if (prompt.autoSend) {
                          void sendText(prompt.text)
                        } else {
                          setInput(prompt.text)
                          inputRef.current?.focus()
                        }
                      }}
                    >
                      {prompt.label}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              messages.map(msg => (
                <div key={msg.id} className={`flex flex-col ${msg.role === 'user' ? 'items-end' : 'items-start'}`}>
                  <div
                    className={`max-w-[90%] whitespace-pre-wrap break-words rounded-[10px] px-3 py-2 text-[12.5px] leading-[1.55] ${
                      msg.role === 'user'
                        ? 'rounded-br-[4px] bg-blue-600 text-white'
                        : 'rounded-bl-[4px] border border-slate-200/80 bg-slate-50/90 text-slate-800'
                    }`}
                  >
                    {msg.role === 'assistant' ? (
                      <div className="[&_button.xiaoman-guide]:mx-0.5 [&_button.xiaoman-guide]:inline-flex [&_button.xiaoman-guide]:items-center [&_button.xiaoman-guide]:rounded [&_button.xiaoman-guide]:border [&_button.xiaoman-guide]:border-blue-200 [&_button.xiaoman-guide]:bg-blue-50/80 [&_button.xiaoman-guide]:px-1.5 [&_button.xiaoman-guide]:py-0.5 [&_button.xiaoman-guide]:text-[11px] [&_button.xiaoman-guide]:font-medium [&_button.xiaoman-guide]:text-blue-700 [&_button.xiaoman-guide]:hover:bg-blue-100 [&_p+p]:mt-1.5 [&_strong]:font-semibold [&_strong]:text-slate-900">
                        <MessageText text={msg.text} />
                      </div>
                    ) : msg.text}
                  </div>
                  {msg.role === 'assistant' && msg.candidates && msg.candidates.length > 0 && (
                    <div className="mt-1.5 flex max-w-[92%] flex-wrap gap-1.5">
                      {msg.candidates.slice(0, 5).map(c => (
                        <button
                          key={String(c.id)}
                          type="button"
                          disabled={busy}
                          className="rounded-[7px] border border-blue-200 bg-blue-50/70 px-2 py-1 text-[11px] font-medium text-blue-700 transition-colors hover:bg-blue-100"
                          onClick={() => void sendText(c.title, c.id, msg.candidateKey)}
                        >
                          {c.title}
                        </button>
                      ))}
                    </div>
                  )}
                  {msg.role === 'assistant' && Boolean(msg.preview || msg.task?.preview) && msg.task?.state === 'AWAITING_CONFIRM' && (
                    <button
                      type="button"
                      className="mt-1.5 inline-flex items-center gap-1 rounded-[7px] border border-blue-200 bg-blue-50 px-2.5 py-1 text-[11.5px] font-medium text-blue-700 hover:bg-blue-100"
                      onClick={() => openFullAssistantPage(msg.task?.id)}
                    >
                      <span>前往小满完整页核对并确认草稿</span>
                      <ExternalLink className="h-3 w-3" />
                    </button>
                  )}
                </div>
              ))
            )}
            {busy && (
              <div className="flex items-center gap-1.5 text-[11.5px] text-slate-500">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-600" />
                <span>{progressLabel || '小满处理中…'}</span>
              </div>
            )}
            <div ref={listEndRef} />
          </div>

          {/* 区域 3：快捷输入框 */}
          <div className="shrink-0 border-t border-slate-200/80 bg-white px-2.5 py-2">
            <div className="flex items-end gap-1.5 rounded-[10px] border border-slate-200 bg-slate-50/60 px-2.5 py-1.5 transition-colors focus-within:border-blue-400 focus-within:bg-white focus-within:ring-2 focus-within:ring-blue-500/15">
              <textarea
                ref={inputRef}
                rows={1}
                value={input}
                disabled={busy}
                placeholder="问小满查库存、查客户习惯或「记住：…」"
                aria-label="向小满发消息"
                className="max-h-24 min-h-[26px] flex-1 resize-none bg-transparent py-0.5 text-[12.5px] leading-5 text-slate-800 placeholder:text-slate-400 focus:outline-none"
                onChange={e => setInput(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault()
                    void sendText(input)
                  }
                }}
              />
              {busy ? (
                <button
                  type="button"
                  aria-label="停止本次查询"
                  title="停止本次查询"
                  onClick={stopCurrentRequest}
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[8px] bg-slate-700 text-white transition-colors hover:bg-slate-900"
                >
                  <Square className="h-3 w-3 fill-current" />
                </button>
              ) : (
                <button
                  type="button"
                  disabled={!input.trim()}
                  aria-label="发送给小满"
                  onClick={() => void sendText(input)}
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[8px] bg-blue-600 text-white transition-colors hover:bg-blue-700 disabled:bg-slate-200 disabled:text-slate-400"
                >
                  <ArrowUp className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>
        </section>
      )}

      {/* 桌宠可拖动圆形标志：无文字、纯小满 Logo 圆球；拖至左右边缘自动半隐，悬停滑出，点击唤出对话 */}
      <button
        type="button"
        onClick={handleOrbClick}
        onPointerDown={handleOrbPointerDown}
        onPointerMove={handleOrbPointerMove}
        onPointerUp={finishDrag}
        onPointerCancel={finishDrag}
        data-testid="order-xiaoman-pet"
        data-docked={pos.docked ?? 'floating'}
        style={{
          left: pos.x,
          top: pos.y,
          width: ORB_SIZE,
          height: ORB_SIZE,
          touchAction: 'none',
        }}
        title={panelOpen
          ? '拖动可移动位置，点击可收起小满'
          : visibleAlerts.length > 0
            ? `小满有 ${visibleAlerts.length} 条做单提醒（点击展开，拖动至边缘自动隐藏）`
            : '点击唤出小满快捷对话（可拖动，拖至边缘自动隐藏）'}
        aria-label={panelOpen
          ? '收起小满快捷助手'
          : visibleAlerts.length > 0
            ? `唤出小满（${visibleAlerts.length} 条提醒）`
            : '唤出小满快捷对话'}
        className={`pointer-events-auto fixed flex select-none items-center justify-center rounded-full border bg-white/95 backdrop-blur focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${
          isDragging ? 'transition-none' : 'cursor-grab transition-[transform,opacity,box-shadow,border-color] duration-200'
        } ${edgeHideClass}`}
      >
        <img
          src={xiaomanLogo}
          alt="小满"
          draggable={false}
          className="pointer-events-none h-[38px] w-[38px] select-none object-contain"
        />
        {visibleAlerts.length > 0 && (
          <span
            className={`pointer-events-none absolute -top-1 flex h-[18px] min-w-[18px] items-center justify-center rounded-[6px] px-1 text-[10px] font-bold text-white shadow-sm ring-2 ring-white ${
              pos.docked === 'right' && !panelOpen ? '-left-1' : '-right-1'
            } ${hasWarning ? 'bg-amber-500' : 'bg-blue-600'}`}
          >
            {visibleAlerts.length}
          </span>
        )}
      </button>
    </div>,
    document.body,
  )
}
